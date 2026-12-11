import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mortred from '../src/index.js'
import { start, testApp } from './helpers.js'

const root = await mkdtemp(join(tmpdir(), 'mortred-static-'))
const pub = join(root, 'public')
await mkdir(join(pub, 'docs'), { recursive: true })
await mkdir(join(pub, 'private'))
await writeFile(join(pub, 'hello.txt'), 'hello world')
await writeFile(join(pub, 'docs', 'index.html'), '<h1>docs</h1>')
await writeFile(join(pub, 'private', 'secret.txt'), 'secret')
await writeFile(join(pub, '.env'), 'KEY=1')
await writeFile(join(root, 'outside.txt'), 'outside')

const lines = []
const { app } = testApp({ debug: true })
app.use(mortred.logger({ write: (l) => lines.push(l) }))
app.use('/private', (req, res) => res.sendStatus(401))
app.use(mortred.static(pub))
app.get('/send', (req, res) => res.sendFile(req.query.f, { root: pub }))
app.get('/download', (req, res) => res.download(join(pub, 'hello.txt'), 'résumé.txt'))
app.get('/cookie', (req, res) => {
  res.cookie('a', 'x y', { httpOnly: true, maxAge: 60_000 }).clearCookie('b').json(req.cookies)
})
app.get('/redirect', (req, res) => res.redirect(301, '/to?q=ü'))
app.get('/returns', () => new Response('raw', { status: 201 }))
app.get('/returns-async', async (req, res) => { res.set('x-extra', '1'); return new Response('raw2') })
app.get('/stream', (req, res) => res.stream(async function* () { yield 'a'; await Bun.sleep(5); yield 'b' }))
app.get('/sse', (req, res) => res.sse(async function* () { yield { event: 'e', id: 1, data: { n: 1 } }; yield 'two\nlines' }))
app.get('/negotiate', (req, res) => res.send(String(req.accepts('json', 'html'))))
app.get('/types', (req, res) => res.type('png').vary('Accept').vary('accept').json({ type: res.get('content-type'), vary: res.get('vary') }))

let url
beforeAll(() => { url = start(app) })
afterAll(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })

const get = (path, init) => fetch(url + path, { redirect: 'manual', ...init })
const rawRequest = (path) => new Promise((resolve) => {
  let data = ''
  const socket = connect(Number(new URL(url).port), '127.0.0.1', () =>
    socket.write(`GET ${path} HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n`))
  socket.on('data', (c) => { data += c })
  socket.on('close', () => resolve(data))
})

describe('static and files', () => {
  test('serves with caching headers, 304, Range and HEAD', async () => {
    const first = await get('/hello.txt')
    expect(await first.text()).toBe('hello world')
    expect(first.headers.get('content-type')).toContain('text/plain')
    const etag = first.headers.get('etag')
    expect((await get('/hello.txt', { headers: { 'if-none-match': etag } })).status).toBe(304)
    const range = await get('/hello.txt', { headers: { range: 'bytes=0-4' } })
    expect(range.status).toBe(206)
    expect(await range.text()).toBe('hello')
    const head = await get('/hello.txt', { method: 'HEAD' })
    expect(head.headers.get('content-length')).toBe('11')
    expect(await head.text()).toBe('')
  })

  test('directory index and redirect', async () => {
    const redirect = await get('/docs')
    expect(redirect.status).toBe(301)
    expect(redirect.headers.get('location')).toBe('/docs/')
    expect(await (await get('/docs/')).text()).toBe('<h1>docs</h1>')
  })

  test('traversal, dotfiles and guard bypass attempts are refused', async () => {
    for (const path of ['/..%2foutside.txt', '/%2e%2e%2foutside.txt', '/a/..%5c..%5coutside.txt', '//private/secret.txt',
      '/%70rivate/secret.txt', '/private%2fsecret.txt', '/.env', '/%2eenv']) {
      const response = await get(path)
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(await response.text()).not.toMatch(/^(secret|outside|KEY=1)$/)
    }
    // Unnormalised path (unusable Host header makes Bun hand us the raw target).
    for (const path of ['/../outside.txt', '/x/../private/secret.txt']) {
      const out = await rawRequest(path)
      expect(out).not.toContain('\r\n\r\nsecret')
      expect(out).not.toContain('\r\n\r\noutside')
    }
  })

  test('sendFile with root, 404 and download', async () => {
    expect(await (await get('/send?f=hello.txt')).text()).toBe('hello world')
    expect((await get('/send?f=../outside.txt')).status).toBe(403)
    expect((await get('/send?f=nope')).status).toBe(404)
    const download = await get('/download')
    expect(download.headers.get('content-disposition')).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9.txt")
  })
})

describe('responses', () => {
  test('cookies', async () => {
    const response = await get('/cookie', { headers: { cookie: 'seen=1; q=%20z' } })
    expect(await response.json()).toEqual({ seen: '1', q: ' z' })
    const [a, b] = response.headers.getSetCookie()
    expect(a).toContain('a=x%20y')
    expect(a).toContain('Max-Age=60')
    expect(a).toContain('HttpOnly')
    expect(b).toContain('1970')
  })

  test('redirect, returned Response, stream, SSE', async () => {
    expect((await get('/redirect')).headers.get('location')).toBe('/to?q=%C3%BC')
    expect((await get('/returns')).status).toBe(201)
    const merged = await get('/returns-async')
    expect(merged.headers.get('x-extra')).toBe('1')
    expect(await (await get('/stream')).text()).toBe('ab')
    const sse = await get('/sse')
    expect(sse.headers.get('x-accel-buffering')).toBe('no')
    expect(await sse.text()).toBe('event: e\nid: 1\ndata: {"n":1}\n\ndata: two\ndata: lines\n\n')
  })

  test('negotiation and header helpers', async () => {
    expect(await (await get('/negotiate', { headers: { accept: 'text/html,application/json;q=0.5' } })).text()).toBe('html')
    expect(await (await get('/negotiate', { headers: { accept: 'image/png' } })).text()).toBe('false')
    expect(await (await get('/types')).json()).toEqual({ type: 'image/png', vary: 'Accept' })
  })

  test('logger', () => {
    expect(lines.some((l) => l.startsWith('GET /hello.txt 200') && l.includes('ip=127.0.0.1'))).toBe(true)
  })
})

describe('disconnects', () => {
  test('a client leaving mid-stream finalises the generator without logging an error', async () => {
    const { app, logs } = testApp()
    let finalised = false
    app.get('/', (req, res) => res.sse(async function* () {
      try {
        for (;;) { yield 'x'; await Bun.sleep(20) }
      } finally {
        finalised = true
      }
    }))
    const controller = new AbortController()
    const response = await fetch(start(app), { signal: controller.signal })
    await response.body.getReader().read()
    controller.abort()
    await Bun.sleep(150)
    expect(finalised).toBe(true)
    expect(logs).toEqual([])
    await app.close()
  })
})
