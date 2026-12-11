import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mortred, { sanitizeFilename } from '../src/index.js'
import { start, testApp } from './helpers.js'

const { app } = testApp({ debug: true })
const echo = (req, res) => res.json({ body: req.body })
let url
let dir

app.post('/json', mortred.json({ limit: '1kb' }), echo)
app.post('/form', mortred.urlencoded({ parameterLimit: 3 }), echo)
app.post('/text', mortred.text(), echo)
app.post('/raw', mortred.raw(), (req, res) => res.send(req.body))
app.post('/twice', mortred.json(), mortred.json(), echo)
app.post('/used', async (req, res, next) => { await req.raw.text(); next() }, mortred.json(), echo)

const upload = mortred.multipart({ limit: '64kb', maxFileSize: '32kb', maxFiles: 3, maxFieldSize: 100 })
const info = (f) => f && { field: f.fieldName, name: f.filename, type: f.type, size: f.size }
app.post('/any', upload, (req, res) => res.json({ body: req.body, files: req.files.map(info) }))
app.post('/single', upload.single('avatar'), (req, res) => res.json({ file: info(req.file) ?? null }))
app.post('/fields', upload.fields([{ name: 'a', maxCount: 2 }]), (req, res) => res.json(Object.keys(req.files)))
app.post('/none', upload.none(), echo)
app.post('/images', mortred.multipart({ allowedTypes: ['image/*'] }), echo)
app.post('/save', upload.single('f'), async (req, res) => {
  const first = await req.file.save(dir)
  const named = await req.file.save(dir, { filename: '../../named.bin' })
  const clash = await req.file.save(dir, { filename: 'named.bin' }).catch((e) => e.code)
  res.json({ first, named, clash })
})

beforeAll(async () => { url = start(app); dir = await mkdtemp(join(tmpdir(), 'mortred-')) })
afterAll(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })

const post = async (path, body, headers) => {
  const response = await fetch(url + path, { method: 'POST', body, headers })
  return { status: response.status, data: await response.json().catch(() => null) }
}
const json = (path, text) => post(path, text, { 'content-type': 'application/json' })
const chunked = (text) => new ReadableStream({
  start(c) { for (let i = 0; i < text.length; i += 100) c.enqueue(new TextEncoder().encode(text.slice(i, i + 100))); c.close() },
})
const form = (entries) => {
  const data = new FormData()
  for (const [name, value, filename] of entries) filename === undefined ? data.append(name, value) : data.append(name, value, filename)
  return data
}

describe('body parsers', () => {
  test('json', async () => {
    expect((await json('/json', '{"a":1}')).data).toEqual({ body: { a: 1 } })
    expect((await json('/json', '{"a":')).data.error.code).toBe('ERR_INVALID_JSON')
    expect((await json('/json', '5')).status).toBe(400)
    expect((await post('/json', 'a', { 'content-type': 'text/plain' })).data).toEqual({})
  })

  test('limit applies to declared and chunked bodies', async () => {
    const big = JSON.stringify({ a: 'x'.repeat(5000) })
    expect((await json('/json', big)).data.error.code).toBe('ERR_BODY_TOO_LARGE')
    const streamed = await post('/json', chunked(big), { 'content-type': 'application/json' })
    expect(streamed.status).toBe(413)
    const small = await post('/json', chunked('{"ok":true}'), { 'content-type': 'application/json' })
    expect(small.data).toEqual({ body: { ok: true } })
  })

  test('urlencoded, text, raw', async () => {
    expect((await post('/form', new URLSearchParams('a=1&a=2&__proto__=x'))).data.body.a).toEqual(['1', '2'])
    expect((await post('/form', new URLSearchParams('a=1&b=2&c=3&d=4'))).status).toBe(413)
    expect((await post('/text', 'héllo', { 'content-type': 'text/plain' })).data.body).toBe('héllo')
    const raw = await fetch(url + '/raw', { method: 'POST', body: new Uint8Array([0, 255, 1]), headers: { 'content-type': 'application/octet-stream' } })
    expect([...new Uint8Array(await raw.arrayBuffer())]).toEqual([0, 255, 1])
  })

  test('encoding, double parsing and consumed bodies', async () => {
    const gz = await post('/json', Bun.gzipSync('{}'), { 'content-type': 'application/json', 'content-encoding': 'gzip' })
    expect(gz.status).toBe(415)
    expect((await json('/twice', '{"a":1}')).data).toEqual({ body: { a: 1 } })
    expect((await json('/used', '{}')).data.error.code).toBe('ERR_BODY_USED')
  })
})

describe('multipart', () => {
  test('fields and files, binary safe', async () => {
    const { data } = await post('/any', form([
      ['title', 'héllo'], ['tag', 'a'], ['tag', 'b'],
      ['f', new Blob([new Uint8Array([13, 10, 45, 45, 0, 255])], { type: 'image/png' }), '../../etc/pässwd.png'],
    ]))
    expect(data.body).toEqual({ title: 'héllo', tag: ['a', 'b'] })
    expect(data.files).toEqual([{ field: 'f', name: 'pässwd.png', type: 'image/png', size: 6 }])
  })

  test('single / fields / none', async () => {
    expect((await post('/single', form([['avatar', new Blob(['x']), 'a.txt']]))).data.file.name).toBe('a.txt')
    expect((await post('/single', form([['other', new Blob(['x']), 'a.txt']]))).data.error.message).toContain('Unexpected file field')
    expect((await post('/single', form([['k', 'v']]))).data).toEqual({ file: null })
    expect((await post('/fields', form([['a', new Blob(['1']), '1'], ['a', new Blob(['2']), '2']]))).data).toEqual(['a'])
    expect((await post('/none', form([['a', new Blob(['1']), '1']]))).status).toBe(400)
  })

  test('limits', async () => {
    const blob = (n) => new Blob(['x'.repeat(n)])
    expect((await post('/any', form([['f', blob(40_000), 'big']]))).data.error.message).toContain('too large')
    expect((await post('/any', form([['f', blob(70_000), 'huge']]))).data.error.code).toBe('ERR_BODY_TOO_LARGE')
    expect((await post('/any', form([1, 2, 3, 4].map((i) => ['f', blob(1), `${i}`])))).data.error.message).toContain('Too many files')
    expect((await post('/any', form([['k', 'x'.repeat(101)]]))).status).toBe(413)
    expect((await post('/images', form([['f', new Blob(['x'], { type: 'text/plain' }), 'a.txt']]))).status).toBe(415)
  })

  test('malformed bodies give a parse error with a hint', async () => {
    const { status, data } = await post('/any', 'nonsense', { 'content-type': 'multipart/form-data; boundary=zz' })
    expect(status).toBe(400)
    expect(data.error.code).toBe('ERR_MULTIPART_PARSE')
    expect(data.error.hint).toContain('boundary')
  })

  test('save() uses safe names and never overwrites silently', async () => {
    const { data } = await post('/save', form([['f', new Blob(['content']), 'x.TXT']]))
    expect(data.first.startsWith(dir)).toBe(true)
    expect(data.first.endsWith('.txt')).toBe(true)
    expect(data.named).toBe(join(dir, 'named.bin'))
    expect(data.clash).toBe('ERR_UPLOAD_SAVE')
    expect(await readFile(data.first, 'utf8')).toBe('content')
  })

  test('sanitizeFilename', () => {
    expect(sanitizeFilename('..\\..\\a.txt')).toBe('a.txt')
    expect(sanitizeFilename('...')).toBe('file')
    expect(sanitizeFilename('a\0b')).toBe('a_b')
    expect(Buffer.byteLength(sanitizeFilename('é'.repeat(300) + '.png'))).toBeLessThanOrEqual(200)
  })
})
