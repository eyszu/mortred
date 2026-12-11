/** One line per request. Duration is time to produce the response, not to transfer it. */
export function logger({ write = (line) => console.log(line), skip } = {}) {
  return function requestLogger(req, res, next) {
    const start = Bun.nanoseconds()
    res.onFinish((response) => {
      if (skip?.(req, response)) return
      const ms = ((Bun.nanoseconds() - start) / 1e6).toFixed(2)
      write(`${req.method} ${req.originalUrl} ${response.status} ${ms}ms ip=${req.ip ?? '-'} id=${req.id} pid=${process.pid}`)
    })
    return next()
  }
}
logger.isMortredFactory = true
logger.factoryName = 'logger'
