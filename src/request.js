import { resolveProxy } from './proxy.js'

const UNRESERVED = /^[A-Za-z0-9._~-]$/

/** Path + query from Bun's request URL (absolute, or bare path when the Host header is unusable). */
function pathAndQuery(url) {
  let start = 0
  if (url.charCodeAt(0) !== 47) start = url.indexOf('/', url.indexOf('//') + 2)
  const hash = url.indexOf('#', start)
  let out = url.slice(start, hash === -1 ? url.length : hash)
  if (out.includes('%')) {
    // RFC 3986: %61 and "a" are the same path. Normalise so a guard on /admin also sees /%61dmin.
    const query = out.indexOf('?')
    const path = query === -1 ? out : out.slice(0, query)
    out = path.replace(/%([2-7][0-9A-Fa-f])/g, (whole, hex) => {
      const char = String.fromCharCode(parseInt(hex, 16))
      return UNRESERVED.test(char) ? char : whole
    }) + (query === -1 ? '' : out.slice(query))
  }
  return out
}

export function parseQuery(search) {
  const query = Object.create(null)
  if (!search) return query
  for (const [key, value] of new URLSearchParams(search)) addField(query, key, value)
  return query
}

export function addField(target, key, value) {
  const existing = target[key]
  if (existing === undefined) target[key] = value
  else if (Array.isArray(existing)) existing.push(value)
  else target[key] = [existing, value]
}

export class MortredRequest {
  constructor(raw, server, app, res) {
    this.raw = raw
    this.server = server
    this.app = app
    this.res = res
    this.method = raw.method
    this.url = this.originalUrl = pathAndQuery(raw.url)
    this.baseUrl = ''
    this.params = Object.create(null)
    this.body = undefined
    this.next = undefined
    this._query = this._headers = this._cookies = this._proxy = this._id = undefined
    this._layer = this._errorLayer = this._allowed = undefined
    this._bodyRead = false
    this._pending = 0 // async handlers still running
  }

  get path() {
    const query = this.url.indexOf('?')
    return query === -1 ? this.url : this.url.slice(0, query)
  }

  get query() {
    if (this._query === undefined) {
      const mark = this.originalUrl.indexOf('?')
      this._query = parseQuery(mark === -1 ? '' : this.originalUrl.slice(mark + 1))
    }
    return this._query
  }
  set query(value) { this._query = value }

  get headers() { return (this._headers ??= this.raw.headers.toJSON()) }

  get(name) {
    const key = name.toLowerCase()
    if (key === 'referrer' || key === 'referer') {
      return this.raw.headers.get('referer') ?? this.raw.headers.get('referrer') ?? undefined
    }
    return this.raw.headers.get(key) ?? undefined
  }
  header(name) { return this.get(name) }

  get cookies() {
    if (this._cookies === undefined) {
      const header = this.raw.headers.get('cookie')
      this._cookies = Object.assign(Object.create(null), header ? new Bun.CookieMap(header).toJSON() : null)
    }
    return this._cookies
  }

  get signal() { return this.raw.signal }

  get _forwarded() { return (this._proxy ??= resolveProxy(this.raw, this.server, this.app._trust)) }
  get ip() { return this._forwarded.ip }
  get ips() { return this._forwarded.ips }
  get protocol() { return this._forwarded.protocol }
  get secure() { return this._forwarded.protocol === 'https' }
  get host() { return this._forwarded.host }
  get hostname() {
    const host = this._forwarded.host
    const colon = host.lastIndexOf(':')
    return colon > host.indexOf(']') ? host.slice(0, colon) : host
  }
  get port() { return this._forwarded.port }
  get forwardedPrefix() { return this._forwarded.prefix }

  get id() {
    if (this._id === undefined) {
      const given = this.raw.headers.get('x-request-id')
      this._id = given && this._forwarded.trusted && /^[\w.:-]{1,128}$/.test(given) ? given : Bun.randomUUIDv7()
    }
    return this._id
  }

  /** req.is('json'), req.is('multipart'), req.is('text/*') -> matching type or false */
  is(...types) {
    const header = this.raw.headers.get('content-type')
    if (!header) return false
    const actual = header.split(';', 1)[0].trim().toLowerCase()
    for (const type of types.flat()) {
      if (matchType(actual, type)) return type
    }
    return false
  }

  /** Best of the offered types according to Accept, or false. */
  accepts(...types) {
    const offered = types.flat()
    const header = this.raw.headers.get('accept')
    if (!header) return offered[0] ?? false
    const ranges = header.split(',').map((part) => {
      const [range, ...params] = part.trim().toLowerCase().split(';')
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='))
      return { range: range.trim(), q: q ? Number(q.slice(2)) : 1 }
    })
    let best = false
    let bestQ = 0
    for (const type of offered) {
      const full = expandType(type)
      let q = 0
      let specificity = -1
      for (const entry of ranges) {
        const level = entry.range === full ? 2 : entry.range === full.split('/')[0] + '/*' ? 1 : entry.range === '*/*' ? 0 : -1
        if (level > specificity) { specificity = level; q = entry.q }
      }
      if (q > bestQ) { best = type; bestQ = q }
    }
    return best
  }
}

export function expandType(type) {
  if (type.includes('/')) return type
  if (type === 'urlencoded') return 'application/x-www-form-urlencoded'
  if (type === 'multipart') return 'multipart/*'
  return Bun.file('x.' + type).type.split(';', 1)[0]
}

export function matchType(actual, type) {
  if (type === 'json') return actual === 'application/json' || actual.endsWith('+json')
  const wanted = expandType(type)
  if (wanted === '*/*') return true
  return wanted.endsWith('/*') ? actual.startsWith(wanted.slice(0, -1)) : actual === wanted
}
