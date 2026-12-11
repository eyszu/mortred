import { stat } from 'node:fs/promises'
import { basename, resolve, sep } from 'node:path'
import { callSite, configError, MortredError, statusText } from './errors.js'

const NO_BODY = new Set([101, 204, 205, 304])
const HTML = 'text/html;charset=utf-8'

export class MortredResponse {
  constructor(app) {
    this.app = app
    this.req = null
    this.statusCode = 200
    this._headers = null
    this._response = null
    this._resolve = null
    this._hooks = null
    this._locals = null
    this._sentAt = null
    this._timedOut = false
  }

  get locals() { return (this._locals ??= Object.create(null)) }
  get headersSent() { return this._response !== null }
  get headers() { return (this._headers ??= new Headers()) }

  status(code) {
    if (!Number.isInteger(code) || code < 200 || code > 599) {
      throw new MortredError(`res.status(${Bun.inspect(code)}) is not a valid status`, {
        code: 'ERR_INVALID_STATUS', hint: 'Use an integer from 200 to 599.',
      })
    }
    this.statusCode = code
    return this
  }

  set(name, value) {
    if (typeof name === 'object') {
      for (const key in name) this.set(key, name[key])
      return this
    }
    return this._header('set', name, value)
  }
  header(name, value) { return this.set(name, value) }

  append(name, value) {
    for (const item of [value].flat()) this._header('append', name, item)
    return this
  }

  _header(operation, name, value) {
    try {
      this.headers[operation](name, String(value))
    } catch (cause) {
      throw new MortredError(`Invalid response header ${JSON.stringify(name)}: ${JSON.stringify(String(value))}`, {
        code: 'ERR_INVALID_HEADER', cause,
        hint: 'Header values cannot contain CR, LF or NUL. Encode user input before putting it in a header.',
      })
    }
    return this
  }

  get(name) { return this._headers?.get(name) ?? undefined }
  remove(name) { this._headers?.delete(name); return this }

  type(value) {
    return this.set('content-type', value.includes('/') ? value : Bun.file('x.' + value.replace(/^\./, '')).type)
  }

  vary(field) {
    const current = this.get('vary')
    if (!current) return this.set('vary', field)
    const known = current.toLowerCase().split(',').map((s) => s.trim())
    return known.includes(field.toLowerCase()) ? this : this.set('vary', `${current}, ${field}`)
  }

  /** Express semantics: maxAge is in milliseconds. */
  cookie(name, value, options = {}) {
    const { maxAge, ...rest } = options
    const init = { path: '/', ...rest }
    if (maxAge !== undefined) init.maxAge = Math.floor(maxAge / 1000)
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
    return this.append('set-cookie', new Bun.Cookie(name, text, init).toString())
  }

  clearCookie(name, options = {}) {
    const { maxAge: _ignored, ...rest } = options
    return this.cookie(name, '', { ...rest, expires: new Date(0) })
  }

  /** Called with (response) once the response is decided. */
  onFinish(hook) {
    ;(this._hooks ??= []).push(hook)
    return this
  }

  json(data) {
    if (data === undefined) return this._body(null, 'application/json;charset=utf-8')
    let response
    try {
      response = Response.json(data, this._headers === null
        ? { status: this.statusCode }
        : { status: this.statusCode, headers: this._headers })
    } catch (cause) {
      throw new MortredError(`res.json() could not serialise the value: ${cause.message}`, {
        code: 'ERR_JSON_SERIALIZE', cause,
        hint: 'BigInt values and circular references are not JSON serialisable.',
      })
    }
    if (NO_BODY.has(this.statusCode)) return this._body(null)
    return this._finish(response)
  }

  send(body) {
    if (typeof body === 'string') return this._body(body, HTML)
    if (body === undefined || body === null) return this._body(null)
    if (body instanceof Response) return this._finish(this._merge(body))
    if (body instanceof Blob || body instanceof ReadableStream) return this._body(body)
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return this._body(body, 'application/octet-stream')
    return this.json(body)
  }

  end(body) { return this.send(body) }

  /** Render a view with the app's engine. Context is app.locals, then res.locals, then `locals`. */
  render(view, locals) {
    const next = this.req.next
    const fail = (cause) => {
      const error = cause?.code?.startsWith?.('ERR_') ? cause : new MortredError(`Could not render view "${view}": ${cause?.message ?? cause}`, {
        code: 'ERR_RENDER', cause,
      })
      return next ? next(error) : this._fail(error)
    }
    const engine = this.app._engine
    if (!engine) {
      return fail(new MortredError('res.render() was called but no view engine is registered', {
        code: 'ERR_NO_ENGINE', hint: 'Call app.engine((view, context) => html) first.',
      }))
    }
    let output
    try {
      output = engine(view, { ...this.app.locals, ...this._locals, ...locals }, this.req)
    } catch (error) {
      return fail(error)
    }
    if (typeof output?.then === 'function') return output.then((html) => { this.html(html) }, fail)
    return this.html(output)
  }
  text(body) { return this._body(String(body), 'text/plain;charset=utf-8') }
  html(body) { return this._body(String(body), HTML) }

  sendStatus(code) {
    this.status(code)
    return NO_BODY.has(code) ? this._body(null) : this.text(statusText(code))
  }

  location(url) {
    return this.set('location', url.replace(/[^\x21-\x7e]+/g, (c) => encodeURI(c)))
  }

  redirect(status, url) {
    if (typeof status === 'string') { url = status; status = 302 }
    this.status(status).location(url)
    return this._body(null)
  }

  _body(body, type) {
    const status = this.statusCode
    if (NO_BODY.has(status)) body = null
    let headers = this._headers
    if (type !== undefined && body !== null) {
      if (headers === null) return this._finish(new Response(body, { status, headers: { 'content-type': type } }))
      if (!headers.has('content-type')) headers.set('content-type', type)
    }
    return this._finish(new Response(body, headers === null ? { status } : { status, headers }))
  }

  _merge(response) {
    if (this._headers === null) return response
    const headers = new Headers(response.headers)
    for (const [key, value] of this._headers) {
      if (key === 'set-cookie') continue
      headers.set(key, value)
    }
    for (const cookie of this._headers.getSetCookie()) headers.append('set-cookie', cookie)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }

  _finish(response) {
    if (this._response !== null) {
      if (this._timedOut) {
        this.app._log('warn', `[mortred] ${this.req.method} ${this.req.originalUrl} responded after its timeout; the late response was dropped`)
        return this
      }
      throw new MortredError(`A response was already sent for ${this.req.method} ${this.req.originalUrl}`, {
        code: 'ERR_RESPONSE_SENT',
        hint: this._sentAt
          ? `First sent at ${this._sentAt}. Add "return" after the first res.send/json/redirect.`
          : 'Add "return" after the first res.send/json/redirect. Run with NODE_ENV=development to see where it was sent.',
      })
    }
    if (this.app.debug) this._sentAt = callSite()
    this._response = response
    if (this._hooks !== null) {
      for (const hook of this._hooks) {
        try { hook(response) } catch (error) { this._report(error) }
      }
    }
    if (this._resolve !== null) this._resolve(response)
    return this
  }

  /** An error that cannot go through next(): answer with it if still possible, and always log it. */
  _fail(error) {
    if (this._response === null) this.app._handleError(error, this.req, this)
    else this._report(error)
  }

  _report(error) {
    this.app._report(error, this.req)
  }

  /** Stream an (async) iterable or ReadableStream. */
  stream(source) {
    this.req.server?.timeout(this.req.raw, 0)
    if (typeof source === 'function') source = source()
    if (source instanceof ReadableStream) return this._body(source, 'application/octet-stream')
    const iterator = source?.[Symbol.asyncIterator]?.() ?? source?.[Symbol.iterator]?.()
    if (!iterator) throw configError('res.stream() needs a ReadableStream, an iterable or a generator function')
    const encoder = new TextEncoder()
    const report = (error) => this._report(error)
    let cancelled = false
    return this._body(new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await iterator.next()
          if (cancelled) return // the client left while we were waiting
          if (done) controller.close()
          else controller.enqueue(typeof value === 'string' ? encoder.encode(value) : value)
        } catch (error) {
          report(error)
          if (!cancelled) controller.error(error)
        }
      },
      async cancel() {
        cancelled = true
        await iterator.return?.()
      },
    }), 'application/octet-stream')
  }

  /**
   * Server-Sent Events.
   *   res.sse(async function* () { yield { event: 'tick', data: { n: 1 } } })
   */
  sse(source) {
    const events = typeof source === 'function' ? source(this.req.signal) : source
    this.set('content-type', 'text/event-stream')
    this.set('cache-control', 'no-cache')
    this.set('x-accel-buffering', 'no') // tells nginx not to buffer this response
    return this.stream((async function* () {
      for await (const event of events) yield formatEvent(event)
    })())
  }

  attachment(filename) {
    if (!filename) return this.set('content-disposition', 'attachment')
    const name = basename(filename)
    this.type(name.includes('.') ? name.slice(name.lastIndexOf('.')) : 'bin')
    const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
    const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    return this.set('content-disposition', ascii === name
      ? `attachment; filename="${ascii}"`
      : `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`)
  }

  download(path, filename, options) {
    this.attachment(filename ?? path)
    return this.sendFile(path, options)
  }

  /** Send a file using Bun.file (sendfile + Range support). Pass `root` for user-influenced paths. */
  sendFile(path, { root, maxAge, immutable = false, headers } = {}) {
    const next = this.req.next
    const task = (async () => {
      let full = resolve(path)
      if (root !== undefined) {
        const base = resolve(root)
        full = resolve(base, './' + path)
        if (!full.startsWith(base.endsWith(sep) ? base : base + sep)) {
          throw new MortredError('Refused to send a file outside of root', {
            status: 403, code: 'ERR_PATH_TRAVERSAL', details: { path },
          })
        }
      }
      let info
      try {
        info = await stat(full)
      } catch (cause) {
        const missing = cause.code === 'ENOENT' || cause.code === 'ENOTDIR' || cause.code === 'ENAMETOOLONG'
        throw new MortredError(missing ? 'File not found' : `Cannot read file: ${cause.code}`, {
          status: missing ? 404 : 500, code: missing ? 'ERR_FILE_NOT_FOUND' : 'ERR_FILE_READ', cause,
          hint: `Resolved path: ${full}`,
        })
      }
      if (!info.isFile()) {
        throw new MortredError('File not found', { status: 404, code: 'ERR_FILE_NOT_FOUND', hint: `${full} is not a regular file` })
      }
      if (headers) this.set(headers)
      this.sendStat(full, info, { maxAge, immutable })
    })()
    return task.catch((error) => (next ? next(error) : this._fail(error)))
  }

  /** @internal Shared by sendFile and the static middleware. */
  sendStat(full, info, { maxAge, immutable }) {
    const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`
    this.set('etag', etag)
    this.set('last-modified', info.mtime.toUTCString())
    if (!this._headers.has('cache-control')) {
      this.set('cache-control', `public, max-age=${Math.floor((maxAge ?? 0) / 1000)}${immutable ? ', immutable' : ''}`)
    }
    if (this.statusCode === 200 && isFresh(this.req, etag, info.mtimeMs)) return this.status(304)._body(null)
    const file = Bun.file(full)
    if (!this._headers.has('content-type')) this.set('content-type', file.type)
    return this._body(file)
  }
}

function isFresh(req, etag, mtime) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  const none = req.raw.headers.get('if-none-match')
  if (none !== null) return none === '*' || none.split(',').some((v) => v.trim() === etag)
  const since = Date.parse(req.raw.headers.get('if-modified-since'))
  return !Number.isNaN(since) && Math.floor(mtime / 1000) * 1000 <= since
}

function formatEvent(event) {
  if (typeof event === 'string') event = { data: event }
  const clean = (v) => String(v).replace(/[\r\n]/g, ' ')
  let out = ''
  if (event.comment !== undefined) out += `: ${clean(event.comment)}\n`
  if (event.event !== undefined) out += `event: ${clean(event.event)}\n`
  if (event.id !== undefined) out += `id: ${clean(event.id)}\n`
  if (event.retry !== undefined) out += `retry: ${Number(event.retry)}\n`
  if (event.data !== undefined) {
    const data = typeof event.data === 'string' ? event.data : JSON.stringify(event.data)
    for (const line of data.split(/\r\n|\r|\n/)) out += `data: ${line}\n`
  }
  return out + '\n'
}
