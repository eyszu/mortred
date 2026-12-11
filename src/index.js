import { Application } from './application.js'
import { json, raw, text, urlencoded } from './body.js'
import { HttpError, MortredError } from './errors.js'
import { logger } from './logger.js'
import { multipart } from './multipart.js'
import { clientKey, memoryStore, rateLimit } from './ratelimit.js'
import { Router as RouterClass } from './router.js'
import { serveStatic } from './static.js'

export function mortred(options) {
  return new Application(options)
}

/** Works with or without `new`, like express.Router(). */
export function Router(options) {
  return new RouterClass(options)
}

Object.assign(mortred, { Router, json, urlencoded, text, raw, multipart, logger, rateLimit, static: serveStatic, HttpError, MortredError })

export default mortred
export { clientKey, memoryStore, rateLimit }
export { Application, HttpError, json, logger, MortredError, multipart, raw, serveStatic, text, urlencoded }
export { sanitizeFilename, UploadedFile } from './multipart.js'
