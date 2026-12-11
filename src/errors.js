const SRC_DIR = import.meta.dir

export class MortredError extends Error {
  constructor(message, { status = 500, code = 'ERR_MORTRED', hint, details, expose, cause, headers } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'MortredError'
    this.status = status
    this.code = code
    this.hint = hint
    this.details = details
    this.headers = headers
    this.expose = expose ?? status < 500
  }
}

/** Throw this from your own handlers: `throw new HttpError(404, 'No such user')`. */
export class HttpError extends MortredError {
  constructor(status, message, options = {}) {
    super(message ?? `HTTP ${status}`, { code: `ERR_HTTP_${status}`, ...options, status })
    this.name = 'HttpError'
  }
}

export const configError = (message, hint) =>
  new MortredError(message, { code: 'ERR_INVALID_CONFIG', hint })

/** "file:line:column" of the first stack frame outside the framework. */
export function callSite() {
  const lines = new Error().stack?.split('\n') ?? []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.includes(SRC_DIR) || line.includes('native:') || line.includes('node:')) continue
    const match = /\(?((?:file:\/\/)?[^()\s]+:\d+:\d+)\)?$/.exec(line.trim())
    if (match) return match[1]
  }
  return 'unknown location'
}

export function toError(value) {
  if (value instanceof Error) return value
  const error = new MortredError(`A non-Error value was thrown: ${Bun.inspect(value)}`, {
    code: 'ERR_NON_ERROR_THROWN',
    hint: 'Throw (or pass to next) an Error or HttpError so you get a stack trace.',
  })
  if (value && typeof value === 'object') {
    const status = value.status ?? value.statusCode
    if (status) error.status = status
  }
  return error
}

export function statusOf(error) {
  const status = Number(error.status ?? error.statusCode)
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
}

const STATUS_TEXT = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 408: 'Request Timeout', 409: 'Conflict', 413: 'Payload Too Large',
  415: 'Unsupported Media Type', 422: 'Unprocessable Content', 429: 'Too Many Requests',
  500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway',
  503: 'Service Unavailable', 504: 'Gateway Timeout',
}
export const statusText = (status) => STATUS_TEXT[status] ?? `HTTP ${status}`

export function describeLayer(layer) {
  if (!layer) return undefined
  return { route: `${layer.method ?? 'USE'} ${layer.label}`, registeredAt: layer.site }
}

export function formatForLog(error, req, status) {
  let out = `[mortred] ${status} ${error.code ?? error.name} ${req.method} ${req.originalUrl}`
    + `  (request ${req.id}, pid ${process.pid})`
  const layer = describeLayer(req._errorLayer)
  if (layer) out += `\n  handler: ${layer.route}  at ${layer.registeredAt}`
  if (error.hint) out += `\n  hint: ${error.hint}`
  out += `\n  ${String(error.stack ?? error).replaceAll('\n', '\n  ')}`
  let cause = error.cause
  for (let depth = 0; cause && depth < 5; depth++, cause = cause.cause) {
    out += `\n  caused by: ${String(cause.stack ?? cause).replaceAll('\n', '\n    ')}`
  }
  return out
}

export function errorResponse(error, req, debug) {
  const status = statusOf(error)
  const visible = debug || (error.expose ?? status < 500)
  const body = {
    status,
    code: visible ? error.code ?? `ERR_HTTP_${status}` : `ERR_HTTP_${status}`,
    message: visible ? error.message : statusText(status),
    requestId: req.id,
  }
  if (visible && error.details !== undefined) body.details = error.details
  if (debug) {
    if (error.hint) body.hint = error.hint
    const layer = describeLayer(req._errorLayer)
    if (layer) body.handler = layer
    if (error.stack) body.stack = String(error.stack).split('\n').map((l) => l.trim())
    if (error.cause) body.cause = String(error.cause.stack ?? error.cause)
  }
  const headers = new Headers(error.headers)
  headers.set('x-request-id', req.id)
  try {
    return Response.json({ error: body }, { status, headers })
  } catch {
    delete body.details // details was not JSON serialisable
    return Response.json({ error: body }, { status, headers })
  }
}
