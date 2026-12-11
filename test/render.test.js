import { expect, test } from 'bun:test'
import mortred, { clientKey } from '../src/index.js'
import { testApp } from './helpers.js'

test('res.render merges locals and reports failures', async () => {
  const { app, logs } = testApp({ debug: true })
  app.get('/none', (req, res) => res.render('x'))
  expect((await (await app.fetch('/none')).json()).error.code).toBe('ERR_NO_ENGINE')
  app.locals.a = 1
  app.engine(async (view, ctx) => {
    if (view === 'bad') throw new Error('boom')
    return `${view}:${ctx.a}${ctx.b}${ctx.c}`
  })
  app.get('/ok', (req, res) => { res.locals.b = 2; return res.render('v', { c: 3 }) })
  app.get('/bad', (req, res) => res.render('bad'))
  expect(await (await app.fetch('/ok')).text()).toBe('v:123')
  expect((await (await app.fetch('/bad')).json()).error.code).toBe('ERR_RENDER')
  expect(logs.join()).toContain('boom')
})

test('rateLimit counts per name and sends Retry-After', async () => {
  const { app } = testApp()
  app.get('/', mortred.rateLimit({ max: 2 }), (req, res) => res.send('ok'))
  expect((await app.fetch('/')).status).toBe(200)
  expect((await app.fetch('/')).headers.get('ratelimit-remaining')).toBe('0')
  const limited = await app.fetch('/')
  expect(limited.status).toBe(429)
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
  expect(clientKey('2001:db8:1:2:aaaa::1')).toBe(clientKey('2001:db8:1:2::ffff'))
  expect(clientKey('2001:db8:1:3::1')).not.toBe(clientKey('2001:db8:1:2::1'))
})
