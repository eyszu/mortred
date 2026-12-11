import mortred from '../src/index.js'

/** An app whose log output is captured instead of printed. */
export function testApp(options = {}) {
  const logs = []
  const push = (level) => (message) => logs.push(`${level}: ${message?.stack ?? message}`)
  const app = mortred({ logger: { error: push('error'), warn: push('warn'), info: push('info') }, ...options })
  return { app, logs }
}

/** Start on a random port; returns the base URL. */
export function start(app, options = {}) {
  const server = app.listen({ port: 0, hostname: '127.0.0.1', signals: false, ...options })
  return `http://127.0.0.1:${server.port}`
}
