import { mkdir, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { bytes, readBody } from './body.js'
import { configError, MortredError } from './errors.js'
import { addField } from './request.js'

export function sanitizeFilename(name) {
  const clean = String(name ?? '')
    .split(/[/\\]/).pop()
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '')
  if (!clean) return 'file'
  if (Buffer.byteLength(clean) <= 200) return clean
  const extension = extname(clean).slice(0, 20)
  let stem = clean.slice(0, 200)
  while (Buffer.byteLength(stem + extension) > 200) stem = stem.slice(0, -1)
  return stem + extension
}

export class UploadedFile {
  constructor(fieldName, blob) {
    this.fieldName = fieldName
    this.originalName = blob.name ?? ''
    this.filename = sanitizeFilename(blob.name)
    this.type = blob.type.split(';', 1)[0] || 'application/octet-stream' // client supplied, not verified
    this.size = blob.size
    this.blob = blob
  }

  arrayBuffer() { return this.blob.arrayBuffer() }
  bytes() { return this.blob.bytes() }
  text() { return this.blob.text() }
  stream() { return this.blob.stream() }

  /**
   * Write into `directory` and return the full path. The default name is random,
   * so concurrent requests and cluster workers never collide. Never overwrites
   * unless `overwrite: true`.
   */
  async save(directory, { filename, overwrite = false } = {}) {
    const extension = /\.[A-Za-z0-9]{1,10}$/.exec(this.filename)?.[0].toLowerCase() ?? ''
    const target = join(directory, filename ? sanitizeFilename(filename) : Bun.randomUUIDv7() + extension)
    await mkdir(directory, { recursive: true })
    try {
      await writeFile(target, await this.blob.bytes(), { flag: overwrite ? 'w' : 'wx' })
    } catch (cause) {
      throw new MortredError(`Could not save upload "${this.fieldName}": ${cause.code ?? cause.message}`, {
        code: 'ERR_UPLOAD_SAVE', cause, hint: `Target path: ${target}`,
      })
    }
    return target
  }
}

const limitError = (message, details, status = 413) =>
  new MortredError(message, { status, code: 'ERR_MULTIPART_LIMIT', details })

/**
 * Multipart parser built on Bun's native FormData decoder. The body is held in
 * memory, bounded by `limit`.
 *
 *   const upload = multipart({ limit: '20mb' })
 *   upload                    -> req.body, req.files (array)
 *   upload.single('avatar')   -> req.file
 *   upload.array('photos', 5) -> req.files (array)
 *   upload.fields([{ name: 'a', maxCount: 1 }]) -> req.files.a
 */
export function multipart(options = {}) {
  const config = {
    limit: bytes(options.limit ?? '10mb'),
    maxFileSize: bytes(options.maxFileSize ?? options.limit ?? '10mb', 'maxFileSize'),
    maxFieldSize: bytes(options.maxFieldSize ?? '100kb', 'maxFieldSize'),
    maxFiles: options.maxFiles ?? 20,
    maxFields: options.maxFields ?? 200,
    allowedTypes: options.allowedTypes,
  }

  const build = (rule) => async function multipartParser(req, res, next) {
    if (req._bodyRead || !req.is('multipart/form-data')) return next()
    const { body, files } = await parse(req, config)
    req.body = body
    rule(req, files)
    return next()
  }

  const any = build((req, files) => { req.files = files })

  any.any = () => any
  any.single = (name) => build((req, files) => {
    expectOnly(files, [{ name, maxCount: 1 }])
    req.file = files[0]
  })
  any.array = (name, maxCount = config.maxFiles) => build((req, files) => {
    expectOnly(files, [{ name, maxCount }])
    req.files = files
  })
  any.fields = (specs) => build((req, files) => {
    expectOnly(files, specs)
    const grouped = Object.create(null)
    for (const file of files) (grouped[file.fieldName] ??= []).push(file)
    req.files = grouped
  })
  any.none = () => build((req, files) => expectOnly(files, []))
  return any
}
multipart.isMortredFactory = true
multipart.factoryName = 'multipart'

function expectOnly(files, specs) {
  const allowed = new Map(specs.map((s) => [s.name, s.maxCount ?? Infinity]))
  const counts = new Map()
  for (const { fieldName } of files) {
    const count = (counts.get(fieldName) ?? 0) + 1
    counts.set(fieldName, count)
    if (!allowed.has(fieldName)) {
      throw limitError(`Unexpected file field "${fieldName}"`, { field: fieldName, expected: [...allowed.keys()] }, 400)
    }
    if (count > allowed.get(fieldName)) {
      throw limitError(`Too many files in field "${fieldName}" (max ${allowed.get(fieldName)})`, { field: fieldName })
    }
  }
}

async function parse(req, config) {
  const contentType = req.raw.headers.get('content-type')
  const data = await readBody(req, config.limit)
  let form
  try {
    form = await new Response(data, { headers: { 'content-type': contentType } }).formData()
  } catch (cause) {
    throw new MortredError(`Malformed multipart body: ${cause.message}`, {
      status: 400, code: 'ERR_MULTIPART_PARSE', cause,
      details: { contentType, receivedBytes: data.byteLength },
      hint: 'When using fetch() with FormData, do not set Content-Type yourself; the boundary is added for you.',
    })
  }

  const body = Object.create(null)
  const files = []
  let fields = 0
  for (const [name, value] of form) {
    if (typeof value === 'string') {
      if (++fields > config.maxFields) throw limitError(`Too many fields (max ${config.maxFields})`)
      const size = Buffer.byteLength(value)
      if (size > config.maxFieldSize) {
        throw limitError(`Field "${name}" is too large`, { field: name, size, limit: config.maxFieldSize })
      }
      addField(body, name, value)
      continue
    }
    if (!value.name && value.size === 0) continue // an <input type=file> left empty
    const file = new UploadedFile(name, value)
    if (files.push(file) > config.maxFiles) throw limitError(`Too many files (max ${config.maxFiles})`)
    if (file.size > config.maxFileSize) {
      throw limitError(`File "${file.filename}" is too large`, { field: name, size: file.size, limit: config.maxFileSize })
    }
    if (config.allowedTypes && !allowed(config.allowedTypes, file.type)) {
      throw limitError(`File type "${file.type}" is not allowed`, { field: name, allowed: config.allowedTypes }, 415)
    }
  }
  return { body, files }
}

function allowed(list, type) {
  if (!Array.isArray(list)) throw configError('allowedTypes must be an array such as ["image/*", "application/pdf"]')
  return list.some((entry) => (entry.endsWith('/*') ? type.startsWith(entry.slice(0, -1)) : entry === type))
}
