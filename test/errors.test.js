import { describe, expect, test } from 'bun:test'
import mortred, { HttpError } from '../src/index.js'
import { start, testApp } from './helpers.js'

const body = async (response) => (await response.json()).error

describe('errors', () => {
  test('debug responses name the route, registration site and stack', async () => {
    const { app, logs } = testApp({ debug: true })
    app.get('/boom/:id', () => { throw new TypeError('kaput') })
    const response = await app.fetch('/boom/1')
    const error = await body(response)
    expect(response.status).toBe(500)
    expect(error.message).toBe('kaput')
    expect(error.handler.route).toBe('GET /boom/:id')
    expect(error.handler.registeredAt).toMatch(/errors\.test\.js:\d+:\d+/)
    expect(error.stack[0]).toContain('kaput')
    expect(error.requestId).toBe(response.headers.get('x-request-id'))
    expect(logs.join()).toContain('handler: GET /boom/:id')
    expect(logs.join()).toContain(error.requestId)
  })

  test('production responses leak nothing for 5xx but keep 4xx messages', async () => {
    const { app } = testApp({ debug: false })
    app.get('/a', async () => { throw new Error('password=hunter2') })
    app.get('/b', () => { throw new HttpError(422, 'Name is required', { details: { field: 'name' } }) })
    const a = await (await app.fetch('/a')).text()
    expect(a).not.toContain('hunter2')
    expect(a).not.toContain('stack')
    expect(await body(await app.fetch('/b'))).toMatchObject({ status: 422, message: 'Name is required', details: { field: 'name' } })
  })

  test('error middleware, Express style, from sync, async and next(err)', async () => {
    const { app } = testApp()
    app.get('/sync', () => { throw new Error('sync') })
    app.get('/async', async () => { await Bun.sleep(1); throw new Error('async') })
    app.get('/next', (req, res, next) => next(new Error('next')))
    app.get('/string', () => { throw 'oops' })
    app.use((error, req, res, next) => res.status(418).send(error.code ?? error.message))
    for (const name of ['sync', 'async', 'next']) {
      expect(await (await app.fetch('/' + name)).text()).toBe(name)
    }
    expect(await (await app.fetch('/string')).text()).toBe('ERR_NON_ERROR_THROWN')
  })

  test('a crashing error handler keeps the original error as cause', async () => {
    const { app, logs } = testApp()
    app.get('/', () => { throw new Error('original') })
    app.use((error, req, res, next) => { throw new Error('handler also broke') })
    expect((await app.fetch('/')).status).toBe(500)
    expect(logs.join()).toContain('handler also broke')
    expect(logs.join()).toContain('caused by: Error: original')
  })

  test('forgetting to respond is explained', async () => {
    const { app } = testApp({ debug: true, responseTimeout: 50 })
    app.get('/forgot', () => {})
    app.use('/hang', (req, res, next) => { next() })
    app.get('/hang', () => new Promise(() => {}))
    expect((await body(await app.fetch('/forgot'))).code).toBe('ERR_NO_RESPONSE')
    const hang = await body(await app.fetch('/hang'))
    expect(hang.code).toBe('ERR_RESPONSE_TIMEOUT')
    expect(hang.message).toContain('GET /hang')
  })

  test('callback style responses work and a late one is dropped, not thrown', async () => {
    const { app, logs } = testApp({ responseTimeout: 40 })
    app.get('/cb', (req, res) => { setTimeout(() => res.send('later'), 5) })
    app.get('/late', (req, res) => { setTimeout(() => res.send('too late'), 80) })
    expect(await (await app.fetch('/cb')).text()).toBe('later')
    expect((await app.fetch('/late')).status).toBe(500)
    await Bun.sleep(80)
    expect(logs.join()).toContain('late response was dropped')
  })

  test('double send and double next are reported with a hint', async () => {
    const { app, logs } = testApp({ debug: true })
    app.get('/twice', (req, res) => { res.send('one'); res.send('two') })
    app.get('/next', (req, res, next) => { next(); next() })
    expect(await (await app.fetch('/twice')).text()).toBe('one')
    expect(logs.join()).toContain('ERR_RESPONSE_SENT')
    expect(logs.join()).toMatch(/First sent at .*errors\.test\.js/)
    await app.fetch('/next')
    expect(logs.join()).toContain('next() was called twice')
  })

  test('helpful errors for bad values', async () => {
    const { app } = testApp({ debug: true })
    app.get('/big', (req, res) => res.json({ n: 1n }))
    app.get('/header', (req, res) => res.set('x-a', 'a\r\nb: c').send(''))
    app.get('/status', (req, res) => res.status(99).send(''))
    app.get('/p/:id', (req, res) => res.send(req.params.id))
    expect((await body(await app.fetch('/big'))).code).toBe('ERR_JSON_SERIALIZE')
    expect((await body(await app.fetch('/header'))).code).toBe('ERR_INVALID_HEADER')
    expect((await body(await app.fetch('/status'))).code).toBe('ERR_INVALID_STATUS')
    expect((await body(await app.fetch('/p/%E0%A4%A'))).code).toBe('ERR_BAD_PARAM')
  })

  test('onError hook replaces logging, and a broken hook is survived', async () => {
    const seen = []
    const { app } = testApp({ onError: (error, req) => seen.push(`${req.path}:${error.message}`) })
    app.get('/x', () => { throw new Error('hooked') })
    await app.fetch('/x')
    expect(seen).toEqual(['/x:hooked'])
    app.onError = () => { throw new Error('hook broke') }
    expect((await app.fetch('/x')).status).toBe(500)
  })

  test('listen errors explain themselves', async () => {
    const { app } = testApp()
    const url = start(app)
    const other = mortred()
    expect(() => other.listen({ port: Number(new URL(url).port), hostname: '127.0.0.1' })).toThrow(/EADDRINUSE/)
    expect(() => app.listen(0)).toThrow(/already listening/)
    expect(() => other.listen({ port: 0, tls: {} })).toThrow(/plain HTTP\/1.1 only/)
    expect(() => other.listen({ port: 0, http2: true })).toThrow(/plain HTTP\/1.1 only/)
    expect(() => other.listen('abc')).toThrow(/Invalid port/)
    await app.close()
  })
})
