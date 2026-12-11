import { callSite, configError, MortredError, toError } from './errors.js'
import { compilePath } from './path.js'

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

const isThenable = (v) => v !== null && typeof v === 'object' && typeof v.then === 'function'

export class Router {
  constructor({ caseSensitive = false, strict = false, mergeParams = false } = {}) {
    this.options = { caseSensitive, strict, mergeParams }
    this.stack = []
    this._params = new Map()
    this._cache = null
    this._group = 0
  }

  use(...args) {
    const site = callSite()
    let path = '/'
    const first = args[0]
    if (typeof first === 'string' || first instanceof RegExp) path = args.shift()
    const handlers = args.flat(Infinity)
    if (!handlers.length) throw configError(`use("${path}") needs at least one middleware function  (at ${site})`)
    const matcher = compilePath(path, { ...this.options, end: false })
    handlers.forEach((handler, i) => {
      const router = handler instanceof Router ? handler : null
      if (router === this) throw configError(`A router cannot be mounted on itself  (at ${site})`)
      if (!router) assertHandler(handler, i, `use("${path}")`, site)
      this._add({ method: null, path, matcher, handler, router, site, group: ++this._group })
    })
    return this
  }

  all(path, ...handlers) {
    return this._route('ALL', path, handlers)
  }

  route(path) {
    const chain = {}
    for (const method of [...METHODS, 'ALL']) {
      const name = method.toLowerCase()
      chain[name] = (...handlers) => (this._route(method, path, handlers), chain)
    }
    return chain
  }

  param(name, handler) {
    assertHandler(handler, 0, `param("${name}")`, callSite())
    if (!this._params.has(name)) this._params.set(name, [])
    this._params.get(name).push(handler)
    return this
  }

  _route(method, path, handlers) {
    const site = callSite()
    const list = handlers.flat(Infinity)
    const label = `${method} ${path}`
    if (!list.length) throw configError(`${label} was registered without a handler  (at ${site})`)
    const matcher = compilePath(path, { ...this.options, end: true })
    const group = ++this._group
    list.forEach((handler, i) => {
      assertHandler(handler, i, label, site)
      this._add({ method, path, matcher, handler, router: null, site, group })
    })
    return this
  }

  _add(layer) {
    layer.index = this.stack.length
    layer.isError = !layer.router && layer.handler.length === 4
    layer.label = String(layer.path)
    this.stack.push(layer)
    this._cache = null
  }

  /**
   * Layers worth testing for a pathname. A path that equals a static route gets its own
   * cached list (bounded by the number of routes). Any other path cannot match a static
   * route, so those are skipped.
   */
  _candidates(pathname) {
    const { caseSensitive, strict } = this.options
    if (!this._cache) {
      const keys = new Set()
      const dynamic = []
      for (const layer of this.stack) {
        if (layer.method !== null && layer.matcher.isStatic) keys.add(layer.matcher.key)
        else dynamic.push(layer)
      }
      this._cache = { keys, dynamic, lists: new Map() }
    }
    const exact = caseSensitive ? pathname : pathname.toLowerCase()
    const key = !strict && exact.length > 1 && exact.endsWith('/') ? exact.slice(0, -1) : exact
    if (!this._cache.keys.has(key)) return this._cache.dynamic
    let list = this._cache.lists.get(exact)
    if (!list) {
      // RegExp routes may be case-sensitive, so they are never filtered out of a shared entry.
      list = this.stack.filter((layer) => layer.matcher.isRegExp || layer.matcher.match(pathname))
      this._cache.lists.set(exact, list)
    }
    return list
  }

  /** Run this router. `done(err)` is called when it has nothing more to do. */
  handle(req, res, done, error) {
    const url = req.url
    const pathname = pathnameOf(url)
    const state = {
      done, url, pathname,
      baseUrl: req.baseUrl,
      params: req.params,
      layers: this._candidates(pathname),
      paramsRun: null,
    }
    return this._next(req, res, state, 0, error)
  }

  _next(req, res, state, position, error) {
    const { layers } = state
    // A middleware may rewrite req.url; route the remaining layers against the new value.
    while (position < layers.length) {
      const layer = layers[position++]
      const match = layer.matcher.match(state.pathname)
      if (match === null) continue

      if (layer.method !== null) {
        const method = req.method
        if (layer.method !== 'ALL' && layer.method !== method && !(method === 'HEAD' && layer.method === 'GET')) {
          if (error === undefined) (req._allowed ??= new Set()).add(layer.method)
          continue
        }
      }
      if (!layer.router && (error !== undefined) !== layer.isError) continue

      return this._invoke(req, res, state, position, layer, match, error)
    }
    req.params = state.params
    return state.done(error)
  }

  _invoke(req, res, state, position, layer, match, error) {
    let params
    try {
      params = decodeParams(match.params)
    } catch (cause) {
      return this._next(req, res, state, position, cause)
    }
    req.params = this.options.mergeParams ? Object.assign(Object.create(null), state.params, params) : params
    req._layer = layer

    const mounted = layer.method === null && match.matched !== '' && match.matched !== '/'
    if (mounted) {
      const rest = state.url.slice(match.matched.length)
      req.url = rest === '' || rest[0] === '?' ? '/' + rest : rest
      req.baseUrl = state.baseUrl + match.matched
    }
    const given = req.url

    let called = false
    const next = (value) => {
      if (called) {
        res._report(new MortredError(`next() was called twice by ${layer.method ?? 'USE'} ${layer.label}`, {
          code: 'ERR_NEXT_TWICE',
          hint: `Add "return" before next(). Handler registered at ${layer.site}.`,
        }))
        return
      }
      called = true

      let nextError = value === null || value === undefined ? undefined : value
      let from = position
      if (nextError === 'route') {
        nextError = undefined
        while (from < state.layers.length && state.layers[from].group === layer.group) from++
      } else if (nextError === 'router') {
        nextError = undefined
        from = state.layers.length
      } else if (nextError !== undefined) {
        nextError = toError(nextError)
        if (nextError !== error) req._errorLayer = layer
      }

      if (mounted) {
        // Restore the prefix, preserving any rewrite the middleware made below it.
        req.url = req.url === given ? state.url : req.baseUrl.slice(state.baseUrl.length) + req.url
        req.baseUrl = state.baseUrl
      }
      if (req.url !== state.url) {
        state.url = req.url
        state.pathname = pathnameOf(req.url)
        state.layers = this.stack
        from = layer.index + 1
      }
      return this._next(req, res, state, from, nextError)
    }
    req.next = next

    const fail = (thrown) => {
      const failure = toError(thrown)
      if (failure !== error) {
        req._errorLayer = layer
        // An error handler that crashes must not hide the error it was handling.
        if (error !== undefined && failure.cause === undefined) failure.cause = error
      }
      if (!called) return next(failure)
      // The handler already handed off with next(); answer with the error if nothing else has.
      return res._fail(failure)
    }

    let result
    try {
      if (layer.router) {
        result = layer.router.handle(req, res, next, error)
      } else {
        if (this._params.size && layer.method !== null) {
          result = this._runParams(req, res, state, next, () => (error === undefined
            ? layer.handler(req, res, next)
            : layer.handler(error, req, res, next)))
        } else {
          result = error === undefined ? layer.handler(req, res, next) : layer.handler(error, req, res, next)
        }
      }
      if (result instanceof Response) return res.send(result), undefined
    } catch (thrown) {
      return fail(thrown)
    }

    if (isThenable(result)) {
      if (!layer.router) req._pending++
      const settle = () => { if (!layer.router) req._pending-- }
      return result.then(
        (value) => {
          settle()
          if (value instanceof Response) res.send(value)
        },
        (thrown) => {
          settle()
          return fail(thrown)
        },
      ).catch((thrown) => res._fail(toError(thrown)))
    }
    return result
  }

  _runParams(req, res, state, next, run) {
    const pending = []
    for (const name in req.params) {
      const handlers = this._params.get(name)
      const key = name + '\0' + req.params[name]
      if (!handlers || state.paramsRun?.has(key)) continue
      ;(state.paramsRun ??= new Set()).add(key)
      for (const handler of handlers) pending.push([handler, req.params[name], name])
    }
    let i = 0
    const step = (error) => {
      if (error !== undefined && error !== null) return next(error)
      if (i === pending.length) return run()
      const [handler, value, name] = pending[i++]
      const result = handler(req, res, step, value, name)
      return isThenable(result) ? result.then(undefined, next) : result
    }
    return step()
  }
}

for (const method of METHODS) {
  Router.prototype[method.toLowerCase()] = function (path, ...handlers) {
    return this._route(method, path, handlers)
  }
}

function assertHandler(handler, index, label, site) {
  if (typeof handler === 'function') {
    if (handler.isMortredFactory) {
      throw configError(
        `${label}: ${handler.name}() is a middleware factory and must be called  (at ${site})`,
        `Write mortred.${handler.factoryName}() instead of mortred.${handler.factoryName}.`,
      )
    }
    return
  }
  throw configError(
    `${label}: handler #${index + 1} is ${handler === null ? 'null' : typeof handler}, not a function  (at ${site})`,
    'Check the import/export of that handler; a misspelled named import is the usual cause.',
  )
}

export function pathnameOf(url) {
  const query = url.indexOf('?')
  return query === -1 ? url : url.slice(0, query)
}

function decodeParams(params) {
  // Static matches share one frozen object; hand out a fresh mutable one.
  if (Object.isFrozen(params)) return Object.create(null)
  let copy = null
  for (const name in params) {
    const value = params[name]
    if (value === undefined || !value.includes('%')) continue
    copy ??= Object.assign(Object.create(null), params)
    try {
      copy[name] = decodeURIComponent(value)
    } catch (cause) {
      throw new MortredError(`Route parameter "${name}" is not valid percent-encoding: ${value}`, {
        status: 400, code: 'ERR_BAD_PARAM', cause,
      })
    }
  }
  return copy ?? params
}
