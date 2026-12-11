import cluster from 'node:cluster'
import { bytes } from './body.js'
import { configError, describeLayer, errorResponse, formatForLog, MortredError, statusOf, toError } from './errors.js'
import { notifyParent, register, unregister } from './lifecycle.js'
import { compileTrust } from './proxy.js'
import { MortredRequest } from './request.js'
import { MortredResponse } from './response.js'
import { Router } from './router.js'

const SETTINGS = { 'trust proxy': 'trustProxy', env: 'env', debug: 'debug' }

export class Application extends Router {
  constructor(options = {}) {
    super(options)
    this.env = options.env ?? process.env.NODE_ENV ?? 'production'
    this.debug = options.debug ?? this.env === 'development'
    this.locals = Object.create(null)
    this.logger = options.logger ?? console
    this.onError = options.onError
    this.maxRequestBodySize = bytes(options.maxRequestBodySize ?? '128mb', 'maxRequestBodySize')
    this.responseTimeout = options.responseTimeout ?? 30_000
    this.shutdownTimeout = options.shutdownTimeout ?? 10_000
    this._settings = new Map()
    this.trustProxy = options.trustProxy ?? false
    this._trust = compileTrust(this.trustProxy)
    this.server = null
    this._listenOptions = null
    this._closing = null
    this._shutdownHooks = []
    this._engine = options.engine ?? null
    this.fetch = this.fetch.bind(this)
  }

  // ---- settings (Express compatible) ----
  set(name, value) {
    if (name === 'trust proxy') {
      this._trust = compileTrust(value)
      this.trustProxy = value
    } else if (SETTINGS[name]) {
      this[SETTINGS[name]] = value
    } else {
      this._settings.set(name, value)
    }
    return this
  }
  enable(name) { return this.set(name, true) }
  disable(name) { return this.set(name, false) }

  /** app.get('name') reads a setting; app.get(path, ...handlers) registers a route. */
  get(path, ...handlers) {
    if (handlers.length === 0 && typeof path === 'string' && path[0] !== '/' && path[0] !== '*') {
      return SETTINGS[path] ? this[SETTINGS[path]] : this._settings.get(path)
    }
    return this._route('GET', path, handlers)
  }

  /**
   * Register the view renderer used by res.render():
   *   app.engine((view, context, req) => string | Promise<string>)
   */
  engine(render) {
    if (typeof render !== 'function') throw configError('app.engine(render) needs a function (view, context, req) => html')
    this._engine = render
    return this
  }

  // ---- request handling ----

  /**
   * The Bun.serve fetch handler. Also usable directly in tests:
   *   const response = await app.fetch('/users/1')
   * Returns a Response synchronously when every handler is synchronous.
   */
  fetch(input, server) {
    if (typeof input === 'string') {
      // app.fetch('/path', { method: 'POST' }) is a convenience for tests.
      const init = typeof server?.requestIP === 'function' ? undefined : server
      // Concatenate so that '//a' stays a path instead of becoming a host name.
      input = new Request(input.startsWith('/') ? 'http://localhost' + input : input, init)
    }
    else if (input instanceof URL) input = new Request(input)
    if (typeof server?.requestIP !== 'function') server = null

    const res = new MortredResponse(this)
    const req = new MortredRequest(input, server, this, res)
    res.req = req

    try {
      this.handle(req, res, (error) => this._final(error, req, res))
    } catch (error) {
      res._fail(toError(error))
    }
    return res._response ?? this._wait(req, res)
  }

  _wait(req, res) {
    return new Promise((resolve) => {
      const limit = this.responseTimeout
      let timer
      res._resolve = (response) => {
        clearTimeout(timer)
        resolve(response)
      }
      if (!limit) {
        req.server?.timeout(req.raw, 0)
        return
      }
      // Keep Bun's idle timeout from cutting the connection before we can explain why.
      req.server?.timeout(req.raw, Math.min(255, Math.ceil(limit / 1000) + 5))
      timer = setTimeout(() => {
        if (res._response !== null) return
        const layer = describeLayer(req._layer)
        const where = layer ? `${layer.route} (registered at ${layer.registeredAt})` : 'the handler chain'
        req._errorLayer = req._layer
        const error = req._pending === 0
          ? new MortredError(`No response: ${where} returned without responding or calling next()`, {
              status: 500, code: 'ERR_NO_RESPONSE',
              hint: 'Call res.send()/res.json(), call next(), or "return" the promise your handler waits on.',
            })
          : new MortredError(`No response within ${limit}ms from ${where}`, {
              status: 503, code: 'ERR_RESPONSE_TIMEOUT',
              hint: 'An awaited promise never settled, or the work is slow. Raise the responseTimeout app option if expected.',
            })
        if (req.signal.aborted) return resolve(new Response(null, { status: 503 }))
        this._handleError(error, req, res)
        res._timedOut = true
      }, limit)
    })
  }

  /** Reached when the stack is exhausted. */
  _final(error, req, res) {
    try {
      this._conclude(error, req, res)
    } catch (failure) {
      // Last line of defence: e.g. an error object carrying invalid headers.
      this._log('error', failure)
      this._log('error', error)
      if (res._response === null) res._finish(new Response('Internal Server Error', { status: 500 }))
    }
  }

  _conclude(error, req, res) {
    if (error !== undefined) {
      if (res._response === null) this._handleError(error, req, res)
      else this._report(error, req)
      return
    }
    if (res._response !== null) return

    const allowed = req._allowed
    if (allowed?.size) {
      if (allowed.has('GET')) allowed.add('HEAD')
      allowed.add('OPTIONS')
      const allow = [...allowed].join(', ')
      if (req.method === 'OPTIONS') return void res.status(204).set('allow', allow).end()
      return this._handleError(new MortredError(`Method ${req.method} is not allowed for ${req.path}`, {
        status: 405, code: 'ERR_METHOD_NOT_ALLOWED', headers: { allow }, details: { allow },
      }), req, res)
    }
    this._handleError(new MortredError(`Cannot ${req.method} ${req.baseUrl + req.path}`, {
      status: 404, code: 'ERR_NOT_FOUND',
      hint: 'No route matched. Check the path, the router mount prefix and the registration order.',
    }), req, res)
  }

  _handleError(error, req, res) {
    const status = statusOf(error)
    if (status >= 500) this._report(error, req)
    else if (this.debug) this._log('warn', `[mortred] ${status} ${error.code ?? error.name} ${req.method} ${req.originalUrl}: ${error.message}`)
    const response = errorResponse(error, req, this.debug)
    res._finish(response)
  }

  _report(error, req) {
    try {
      if (this.onError) this.onError(error, req)
      else this._log('error', formatForLog(error, req, statusOf(error)))
    } catch (failure) {
      this._log('error', failure)
      this._log('error', error)
    }
  }

  _log(level, message) {
    try {
      this.logger[level]?.(message)
    } catch {
      // a closed stdout/stderr pipe must never take the server down
    }
  }

  // ---- lifecycle ----

  /** Run when the app closes (after in-flight requests finish). Use it to close database pools etc. */
  onShutdown(hook) {
    this._shutdownHooks.push(hook)
    return this
  }

  /**
   * listen(port?, hostname?, callback?) or listen(options, callback?)
   * Returns the Bun server.
   */
  listen(...args) {
    const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
    const options = typeof args[0] === 'object' && args[0] !== null
      ? { ...args[0] }
      : { port: args[0], hostname: args[1] }

    if (this.server) {
      throw new MortredError('This app is already listening', { code: 'ERR_ALREADY_LISTENING', hint: 'await app.close() first, or create another app.' })
    }
    for (const key of ['tls', 'http2', 'h2', 'http3', 'h3']) {
      if (options[key]) {
        throw configError(`listen() does not accept "${key}": Mortred serves plain HTTP/1.1 only`,
          'Terminate TLS (and HTTP/2) at nginx and proxy to Mortred. See DOCS.md, "Deploying behind nginx".')
      }
    }

    const {
      unix, hostname, idleTimeout = 10, signals = true, ipc = true,
      reusePort = cluster.isWorker,
    } = options
    const port = unix ? undefined : Number(options.port ?? process.env.PORT ?? 3000)
    if (!unix && !(Number.isInteger(port) && port >= 0 && port < 65536)) {
      throw configError(`Invalid port ${Bun.inspect(options.port ?? process.env.PORT)}`)
    }

    if (unix && cluster.isWorker) {
      throw configError('Cluster workers cannot share a unix socket', 'Listen on a TCP port, or give each process its own socket path and list them all in the nginx upstream.')
    }

    const serve = {
      development: false, // Mortred renders its own errors
      idleTimeout,
      maxRequestBodySize: this.maxRequestBodySize,
      fetch: this.fetch,
      error: (error) => {
        this._log('error', error)
        return new Response('Internal Server Error', { status: 500 })
      },
    }
    if (unix) serve.unix = unix
    else Object.assign(serve, { port, reusePort }, hostname ? { hostname } : null)

    try {
      this.server = Bun.serve(serve)
    } catch (cause) {
      const where = unix ?? `${hostname ?? '0.0.0.0'}:${port}`
      const hint = cause.code === 'EADDRINUSE' && unix
        ? 'The socket file exists. If no process is using it (left behind by a crash or SIGKILL), delete it before starting.'
        : cause.code === 'EADDRINUSE'
        ? 'Another process holds this address. To share a port between processes on Linux, pass { reusePort: true } to each (automatic in cluster workers).'
        : cause.code === 'EACCES' ? 'Binding ports below 1024 needs privileges; listen on a high port behind nginx.' : undefined
      throw new MortredError(`Cannot listen on ${where}: ${cause.code ?? cause.message}`, { code: cause.code ?? 'ERR_LISTEN', cause, hint })
    }

    this._closing = null
    this._listenOptions = { signals, ipc }
    register(this)
    notifyParent({ type: 'mortred:ready', pid: process.pid, port: this.server.port })
    if (callback) queueMicrotask(() => callback(this.server))
    return this.server
  }

  /** Stop accepting connections, wait for in-flight requests (up to `timeout` ms), run shutdown hooks. */
  close({ timeout = this.shutdownTimeout, force = false } = {}) {
    if (this._closing) return this._closing
    const server = this.server
    if (!server) return Promise.resolve()

    this._closing = (async () => {
      let timer
      const drained = server.stop(force)
      const expired = new Promise((resolve) => { timer = setTimeout(resolve, timeout, true) })
      if (await Promise.race([drained.then(() => false), expired])) {
        this._log('warn', `[mortred] ${server.pendingRequests} request(s) still running after ${timeout}ms; closing them`)
        await server.stop(true)
      }
      clearTimeout(timer)
      try {
        for (const hook of this._shutdownHooks) await hook()
      } finally {
        this.server = null
        unregister(this)
      }
    })()
    return this._closing
  }
}
