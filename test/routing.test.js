import { describe, expect, test } from 'bun:test'
import mortred, { Router } from '../src/index.js'
import { testApp } from './helpers.js'

const call = async (app, path, init) => {
  const response = await app.fetch(path, init)
  return [response.status, await response.text(), response]
}

describe('routing', () => {
  test('params, query, wildcard, optional and RegExp', async () => {
    const { app } = testApp()
    app.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query }))
    app.get('/files/:name.:ext', (req, res) => res.json(req.params))
    app.get('/posts/:page?', (req, res) => res.send(`page ${req.params.page ?? 1}`))
    app.get('/s/*rest', (req, res) => res.send(req.params.rest))
    app.get(/^\/Re\/(\d+)$/, (req, res) => res.send(req.params[0]))

    expect(JSON.parse((await call(app, '/users/a%20b?x=1&x=2&y=z'))[1])).toEqual({ id: 'a b', q: { x: ['1', '2'], y: 'z' } })
    expect(JSON.parse((await call(app, '/files/report.pdf'))[1])).toEqual({ name: 'report', ext: 'pdf' })
    expect((await call(app, '/posts'))[1]).toBe('page 1')
    expect((await call(app, '/posts/3/'))[1]).toBe('page 3')
    expect((await call(app, '/s/a/b/c'))[1]).toBe('a/b/c')
    expect((await call(app, '/Re/42'))[1]).toBe('42')
    expect((await call(app, '/re/42'))[0]).toBe(404)
  })

  test('static paths are case-insensitive and trailing-slash tolerant unless configured', async () => {
    const { app } = testApp()
    app.get('/About', (req, res) => res.send('ok'))
    expect((await call(app, '/about/'))[0]).toBe(200)
    expect((await call(app, '/ABOUT'))[0]).toBe(200)
    const strict = testApp({ strict: true, caseSensitive: true }).app
    strict.get('/About', (req, res) => res.send('ok'))
    expect((await call(strict, '/about'))[0]).toBe(404)
    expect((await call(strict, '/About/'))[0]).toBe(404)
  })

  test('synchronous chains return a Response without a promise', () => {
    const { app } = testApp()
    app.use((req, res, next) => next())
    app.get('/', (req, res) => res.send('hi'))
    expect(app.fetch('/')).toBeInstanceOf(Response)
  })

  test('middleware order, next("route"), next("router") and the static-path cache', async () => {
    const { app } = testApp()
    const router = Router()
    router.use((req, res, next) => next(req.query.skip ? 'router' : undefined))
    router.get('/x', (req, res) => res.send('router'))
    app.use('/r', router)
    app.get('/r/x', (req, res) => res.send('fallback'))
    app.get('/n', (req, res, next) => next('route'), () => { throw new Error('skipped') })
    app.get('/n', (req, res) => res.send('second'))

    for (let i = 0; i < 2; i++) {
      expect((await call(app, '/r/x'))[1]).toBe('router')
      expect((await call(app, '/r/x?skip=1'))[1]).toBe('fallback')
      expect((await call(app, '/n'))[1]).toBe('second')
    }
    app.get('/late', (req, res) => res.send('late'))
    expect((await call(app, '/late'))[1]).toBe('late')
  })

  test('mounted paths expose baseUrl/url/originalUrl and restore them', async () => {
    const { app } = testApp()
    const api = Router()
    const seen = []
    api.get('/items/:id', (req, res, next) => { seen.push([req.baseUrl, req.url, req.path]); next() })
    app.use('/api/:v', api)
    app.use((req, res) => res.json({ seen, baseUrl: req.baseUrl, url: req.url }))
    expect(JSON.parse((await call(app, '/api/v1/items/2?a=1'))[1])).toEqual({
      seen: [['/api/v1', '/items/2?a=1', '/items/2']], baseUrl: '', url: '/api/v1/items/2?a=1',
    })
  })

  test('mergeParams, router.param, app.route and url rewriting', async () => {
    const { app } = testApp()
    const child = Router({ mergeParams: true })
    child.get('/posts/:post', (req, res) => res.json(req.params))
    app.use('/users/:user', child)
    let loads = 0
    app.param('item', (req, res, next, value) => { loads++; req.item = `item-${value}`; next() })
    app.route('/items/:item')
      .get((req, res, next) => next())
      .get((req, res) => res.send(req.item))
      .delete((req, res) => res.sendStatus(204))
    app.use((req, res, next) => { if (req.url === '/old') req.url = '/new'; next() })
    app.get('/new', (req, res) => res.send('rewritten'))

    expect(JSON.parse((await call(app, '/users/7/posts/9'))[1])).toEqual({ user: '7', post: '9' })
    expect((await call(app, '/items/5'))[1]).toBe('item-5')
    expect(loads).toBe(1)
    expect((await call(app, '/items/5', { method: 'DELETE' }))[0]).toBe(204)
    expect((await call(app, '/old'))[1]).toBe('rewritten')
  })

  test('HEAD, OPTIONS, 405 and 404', async () => {
    const { app } = testApp()
    app.get('/a', (req, res) => res.send('a'))
    app.post('/a', (req, res) => res.send('p'))
    expect((await call(app, '/a', { method: 'HEAD' }))[0]).toBe(200)
    const options = await call(app, '/a', { method: 'OPTIONS' })
    expect(options[0]).toBe(204)
    expect(options[2].headers.get('allow')).toBe('GET, POST, HEAD, OPTIONS')
    const wrong = await call(app, '/a', { method: 'PUT' })
    expect(wrong[0]).toBe(405)
    expect(JSON.parse(wrong[1]).error.code).toBe('ERR_METHOD_NOT_ALLOWED')
    expect((await call(app, '/zzz'))[0]).toBe(404)
  })

  test('percent-encoded letters cannot slip past a mounted guard', async () => {
    const { app } = testApp()
    app.use('/admin', (req, res) => res.sendStatus(401))
    app.use((req, res) => res.send(req.path))
    expect((await call(app, '/%61dmin/x'))[0]).toBe(401)
    expect((await call(app, '/ADMIN'))[0]).toBe(401)
  })

  test('registration mistakes fail immediately with the call site', () => {
    const { app } = testApp()
    expect(() => app.get('/x', undefined)).toThrow(/handler #1 is undefined.*routing\.test\.js:\d+/)
    expect(() => app.use(mortred.json)).toThrow(/must be called/)
    expect(() => app.get('/x(\\d+)', () => {})).toThrow(/Unsupported character/)
    expect(() => app.get('/:a/:a', () => {})).toThrow(/Duplicate parameter/)
    expect(() => app.get('no-slash', () => {})).toThrow(/Invalid route path/)
  })

  test('settings', () => {
    const { app } = testApp()
    app.set('title', 'x').set('trust proxy', 1)
    expect(app.get('title')).toBe('x')
    expect(app.get('trust proxy')).toBe(1)
  })
})

describe('candidate cache', () => {
  test('static, trailing-slash and wildcard routes sharing a prefix', async () => {
    const { app } = testApp()
    app.get('/a', (req, res) => res.send('static'))
    app.get('/a/*rest', (req, res) => res.send('wild:' + req.params.rest))
    for (let i = 0; i < 2; i++) {
      expect((await call(app, '/a'))[1]).toBe('static')
      expect((await call(app, '/A/'))[1]).toBe('static')
      expect((await call(app, '/a/b'))[1]).toBe('wild:b')
    }
    const strict = testApp({ strict: true }).app
    strict.get('/a', (req, res) => res.send('static'))
    strict.get('/a/*rest', (req, res) => res.send('wild:' + req.params.rest))
    expect((await call(strict, '/a/'))[1]).toBe('wild:')
  })
})

test('app.fetch treats a leading double slash as a path', async () => {
  const { app } = testApp()
  app.use((req, res) => res.send(req.path))
  expect(await (await app.fetch('//admin')).text()).toBe('//admin')
})
