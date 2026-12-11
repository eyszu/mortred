import { configError, MortredError } from './errors.js'

/** Per-process fixed-window counters. Bounded, and uses no timers. */
export function memoryStore({ maxKeys = 50_000 } = {}) {
  const buckets = new Map()
  return {
    hit(key, windowMs) {
      const now = Date.now()
      let bucket = buckets.get(key)
      if (!bucket || bucket.resetAt <= now) {
        if (buckets.size >= maxKeys) {
          for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k)
          // Still full: drop the oldest entries.
          for (const k of buckets.keys()) {
            if (buckets.size < maxKeys) break
            buckets.delete(k)
          }
        }
        buckets.delete(key)
        buckets.set(key, (bucket = { count: 0, resetAt: now + windowMs }))
      }
      bucket.count++
      return { count: bucket.count, resetAt: bucket.resetAt }
    },
  }
}

/** IPv6 clients usually control a whole /64, so count that as one client. */
export function clientKey(ip) {
  if (!ip) return 'unknown'
  if (!ip.includes(':')) return ip
  const [head, tail] = ip.split('::')
  const groups = head ? head.split(':') : []
  if (tail !== undefined) {
    const rest = tail ? tail.split(':') : []
    while (groups.length + rest.length < 8) groups.push('0')
    groups.push(...rest)
  }
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':') + '::/64'
}

/**
 * app.use(mortred.rateLimit({ windowMs: 60_000, max: 100 }))
 * `store.hit(key, windowMs)` returns (or resolves to) { count, resetAt }.
 * Use a shared store when running several processes.
 */
export function rateLimit(options = {}) {
  const {
    windowMs = 60_000, max = 60, name = 'default', store = memoryStore(),
    key = (req) => clientKey(req.ip), skip,
  } = options
  if (!(windowMs > 0) || !(max > 0)) throw configError('rateLimit needs a positive windowMs and max')

  return function rateLimiter(req, res, next) {
    if (skip?.(req)) return next()
    const apply = ({ count, resetAt }) => {
      const seconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))
      res.set({ 'ratelimit-limit': max, 'ratelimit-remaining': Math.max(0, max - count), 'ratelimit-reset': seconds })
      if (count <= max) return next()
      return next(new MortredError('Too many requests. Please try again later.', {
        status: 429, code: 'ERR_RATE_LIMITED',
        headers: { 'retry-after': String(seconds) },
        details: { limiter: name, retryAfter: seconds },
      }))
    }
    const result = store.hit(`${name}:${key(req)}`, windowMs)
    return typeof result.then === 'function' ? result.then(apply) : apply(result)
  }
}
rateLimit.isMortredFactory = true
rateLimit.factoryName = 'rateLimit'
