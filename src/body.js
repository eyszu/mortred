import { configError, MortredError } from './errors.js'
import { addField, matchType } from './request.js'

const UNITS = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }

export function bytes(value, name = 'limit') {
  if (typeof value === 'number' && value >= 0) return value
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(String(value))
  if (!match) throw configError(`Invalid ${name}: ${Bun.inspect(value)}`, 'Use a number of bytes or a string such as "100kb" or "10mb".')
  return Math.floor(Number(match[1]) * UNITS[(match[2] ?? 'b').toLowerCase()])
}

const tooLarge = (limit, received) => new MortredError(`Request body exceeds the ${limit} byte limit`, {
  status: 413, code: 'ERR_BODY_TOO_LARGE', details: { limit, received },
  hint: 'Raise the "limit" option of this body parser (and maxRequestBodySize on the app if it is larger).',
})

const warned = new WeakSet()

/** Read the whole body, never buffering more than `limit` bytes. */
export async function readBody(req, limit) {
  const { raw, app } = req
  if (limit > app.maxRequestBodySize && !warned.has(app)) {
    warned.add(app)
    app._log('warn', `[mortred] a body parser allows ${limit} bytes but maxRequestBodySize is ${app.maxRequestBodySize}; Bun rejects larger bodies first`)
  }
  if (req._bodyRead || raw.bodyUsed) {
    throw new MortredError('The request body was already read', {
      code: 'ERR_BODY_USED',
      hint: 'Only one body parser may consume a request. Do not call req.raw.json()/text()/formData() before a Mortred parser.',
    })
  }
  req._bodyRead = true

  const header = raw.headers.get('content-length')
  const declared = header === null ? NaN : Number(header)
  if (declared > limit) throw tooLarge(limit, declared)

  try {
    if (!Number.isNaN(declared)) return new Uint8Array(await raw.arrayBuffer())
    if (raw.body === null) return new Uint8Array(0)

    const chunks = []
    let total = 0
    for await (const chunk of raw.body) {
      total += chunk.byteLength
      if (total > limit) throw tooLarge(limit, total)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, total)
  } catch (cause) {
    if (cause instanceof MortredError) throw cause
    throw new MortredError('The request body could not be read (the client may have disconnected)', {
      status: 400, code: 'ERR_BODY_ABORTED', cause,
    })
  }
}

function makeParser(defaultType, defaultLimit, options, parse) {
  const limit = bytes(options.limit ?? defaultLimit)
  const types = [options.type ?? defaultType].flat()
  return async function bodyParser(req, res, next) {
    if (req._bodyRead || req.raw.body === null) return next()
    const header = req.raw.headers.get('content-type')
    if (header === null) return next()
    const actual = header.split(';', 1)[0].trim().toLowerCase()
    if (!types.some((type) => matchType(actual, type))) return next()

    const encoding = req.raw.headers.get('content-encoding')
    if (encoding && encoding.toLowerCase() !== 'identity') {
      throw new MortredError(`Compressed request bodies are not supported (content-encoding: ${encoding})`, {
        status: 415, code: 'ERR_UNSUPPORTED_ENCODING',
      })
    }
    req.body = parse(await readBody(req, limit), header)
    return next()
  }
}

const decoder = new TextDecoder()

export function json(options = {}) {
  const { strict = true, reviver } = options
  return makeParser('json', '1mb', options, (data) => {
    const text = decoder.decode(data)
    if (text.length === 0) return {}
    let value
    try {
      value = JSON.parse(text, reviver)
    } catch (cause) {
      throw new MortredError(`Invalid JSON body: ${cause.message}`, {
        status: 400, code: 'ERR_INVALID_JSON', cause,
        details: { length: data.byteLength, startsWith: text.slice(0, 80) },
      })
    }
    if (strict && (value === null || typeof value !== 'object')) {
      throw new MortredError('JSON body must be an object or an array', {
        status: 400, code: 'ERR_INVALID_JSON', hint: 'Pass { strict: false } to accept primitive values.',
      })
    }
    return value
  })
}

export function urlencoded(options = {}) {
  const { parameterLimit = 1000 } = options
  return makeParser('urlencoded', '100kb', options, (data) => {
    const body = Object.create(null)
    let count = 0
    for (const [key, value] of new URLSearchParams(decoder.decode(data))) {
      if (++count > parameterLimit) {
        throw new MortredError(`Too many form parameters (limit ${parameterLimit})`, { status: 413, code: 'ERR_TOO_MANY_PARAMETERS' })
      }
      addField(body, key, value)
    }
    return body
  })
}

export function text(options = {}) {
  return makeParser('text/plain', '100kb', options, (data) => decoder.decode(data))
}

export function raw(options = {}) {
  return makeParser('application/octet-stream', '1mb', options,
    (data) => Buffer.from(data.buffer, data.byteOffset, data.byteLength))
}

for (const [factory, name] of [[json, 'json'], [urlencoded, 'urlencoded'], [text, 'text'], [raw, 'raw']]) {
  factory.isMortredFactory = true
  factory.factoryName = name
}
