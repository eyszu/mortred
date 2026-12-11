import cluster from 'node:cluster'
import { configError } from './errors.js'

/**
 * Run `start()` in N worker processes, restart crashed workers and shut down cleanly.
 *
 *   import { clusterize } from 'mortred/cluster'
 *   clusterize(() => app.listen(3000), { workers: 4 })
 *
 * Load balancing uses SO_REUSEPORT, which is a Linux feature.
 */
export function clusterize(start, options = {}) {
  const {
    workers = navigator.hardwareConcurrency,
    maxRestarts = 10,
    restartWindow = 60_000,
    shutdownTimeout = 15_000,
    logger = console,
  } = options
  if (typeof start !== 'function') throw configError('clusterize(start) needs a function that calls app.listen()')
  if (!Number.isInteger(workers) || workers < 1) throw configError(`workers must be a positive integer, got ${workers}`)

  if (cluster.isWorker) return start(cluster.worker)

  if (workers > 1 && process.platform !== 'linux') {
    logger.warn(`[mortred] ${process.platform} does not load-balance SO_REUSEPORT; use one worker per port here`)
  }

  let stopping = false
  let exitCode = 0
  let killTimer
  const restarts = []

  const alive = () => Object.values(cluster.workers).filter(Boolean)

  const finishIfIdle = () => {
    if (!stopping || alive().length) return
    clearTimeout(killTimer)
    process.exit(exitCode)
  }

  const stop = (code = 0) => {
    if (stopping) {
      for (const worker of alive()) worker.process.kill('SIGKILL')
      return
    }
    stopping = true
    exitCode = code
    for (const worker of alive()) {
      // IPC rather than a signal: a terminal Ctrl-C already signalled the workers.
      try {
        worker.send({ type: 'mortred:shutdown' }, undefined, undefined, () => {})
      } catch {
        worker.process.kill('SIGTERM')
      }
    }
    killTimer = setTimeout(() => {
      logger.warn(`[mortred] workers did not exit within ${shutdownTimeout}ms; killing them`)
      for (const worker of alive()) worker.process.kill('SIGKILL')
    }, shutdownTimeout)
    finishIfIdle()
  }

  cluster.on('exit', (worker, code, signal) => {
    if (stopping) return finishIfIdle()
    const now = Date.now()
    while (restarts.length && now - restarts[0] > restartWindow) restarts.shift()
    if (restarts.push(now) > maxRestarts) {
      logger.error(`[mortred] workers exited ${restarts.length} times in ${restartWindow}ms; giving up. Fix the error printed above.`)
      return stop(1)
    }
    // Decide after a delay: with Ctrl-C a worker can exit before our own signal is handled.
    setTimeout(() => {
      if (stopping) return
      logger.warn(`[mortred] worker ${worker.process.pid} exited (${signal ?? `code ${code}`}); restarting`)
      cluster.fork()
    }, Math.min(100 * 2 ** (restarts.length - 1), 5000))
  })

  process.on('SIGINT', () => stop(0))
  process.on('SIGTERM', () => stop(0))
  for (let i = 0; i < workers; i++) cluster.fork()
  return { stop }
}
