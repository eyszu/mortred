import { afterEach, describe, expect, test } from 'bun:test'
import { fork, spawn } from 'node:child_process'

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname
const running = []
afterEach(() => { for (const child of running.splice(0)) child.kill('SIGKILL') })

function run(name, { env, ...options } = {}) {
  const child = spawn(process.execPath, [fixture(name)], { env: { ...process.env, ...env }, ...options })
  return track(child)
}

function track(child) {
  running.push(child)
  child.out = ''
  child.stdout?.on('data', (c) => { child.out += c })
  child.stderr?.on('data', (c) => { child.out += c })
  child.exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  return child
}

async function until(check, ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(20)
  }
}

const portOf = (child) => until(() => /port=(\d+)/.exec(child.out)?.[1])
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p }
const get = (port, path) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { connection: 'close' } }).then((r) => r.text())

describe('spawn', () => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    test(`${signal} drains in-flight requests, runs hooks and exits 0`, async () => {
      const child = run('server.js')
      const port = await portOf(child)
      const slow = get(port, '/slow')
      await Bun.sleep(100)
      child.kill(signal)
      expect(await slow).toBe('finished')
      expect(await child.exited).toEqual({ code: 0, signal: null })
      expect(child.out).toContain('shutdown-hook')
    })
  }

  test('close() removes every process listener so the process can exit', async () => {
    const child = run('close.js', { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
    expect((await child.exited).code).toBe(0)
    expect(child.out).toContain('listeners=0,0,0,0')
  })

  test('a closed stdout pipe does not stop the server', async () => {
    const port = freePort()
    const child = run('server.js', { env: { PORT: String(port) } })
    await portOf(child)
    child.stdout.destroy()
    child.stderr.destroy()
    expect(await get(port, '/missing')).toContain('ERR_NOT_FOUND')
    expect(await get(port, '/pid')).toBe(String(child.pid))
  })

  test('processes can share a port with reusePort, and clash loudly without', async () => {
    const port = freePort()
    const first = run('server.js', { env: { PORT: String(port) } })
    await portOf(first)
    const second = run('server.js', { env: { PORT: String(port) } })
    expect((await second.exited).code).not.toBe(0)
    expect(second.out).toContain('EADDRINUSE')
    expect(second.out).toContain('reusePort')
  })
})

describe('fork', () => {
  test('sends a ready message and obeys mortred:shutdown', async () => {
    const child = track(fork(fixture('server.js'), [], { silent: true }))
    const ready = await new Promise((resolve) => child.once('message', resolve))
    expect(ready).toMatchObject({ type: 'mortred:ready', pid: child.pid })
    expect(await get(ready.port, '/pid')).toBe(String(child.pid))
    child.send({ type: 'mortred:shutdown' })
    expect((await child.exited).code).toBe(0)
  })

  test('a child exits when its parent is killed (no orphans)', async () => {
    const parent = run('parent.js')
    const pid = Number(await until(() => /child=(\d+)/.exec(parent.out)?.[1]))
    expect(alive(pid)).toBe(true)
    parent.kill('SIGKILL')
    await until(() => !alive(pid))
  })
})

describe.if(process.platform === 'linux')('cluster', () => {
  const workers = (child) => [...child.out.matchAll(/ready=(\d+)/g)].map((m) => Number(m[1]))

  test('balances, restarts a killed worker, and drains on SIGTERM', async () => {
    const port = freePort()
    const primary = run('cluster.js', { env: { PORT: String(port) } })
    await until(() => workers(primary).length === 2)

    const seen = new Set()
    for (let i = 0; i < 60; i++) seen.add(await get(port, '/pid'))
    expect(seen.size).toBe(2)

    process.kill(workers(primary)[0], 'SIGKILL')
    await until(() => workers(primary).length === 3)

    const slow = get(port, '/slow')
    await Bun.sleep(100)
    primary.kill('SIGTERM')
    expect(await slow).toBe('finished')
    expect(await primary.exited).toEqual({ code: 0, signal: null })
    await until(() => workers(primary).every((pid) => !alive(pid)))
  }, 20_000)

  test('Ctrl-C (signal to the whole process group) shuts down cleanly', async () => {
    const port = freePort()
    const primary = run('cluster.js', { env: { PORT: String(port) }, detached: true })
    await until(() => workers(primary).length === 2)
    process.kill(-primary.pid, 'SIGINT')
    expect(await primary.exited).toEqual({ code: 0, signal: null })
    expect(primary.out).not.toContain('restarting')
  }, 20_000)

  test('workers exit when the primary is SIGKILLed', async () => {
    const primary = run('cluster.js', { env: { PORT: String(freePort()) } })
    await until(() => workers(primary).length === 2)
    primary.kill('SIGKILL')
    await until(() => workers(primary).every((pid) => !alive(pid)))
  }, 20_000)

  test('gives up on a crash loop', async () => {
    const primary = run('cluster.js', { env: { PORT: String(freePort()), CRASH: '1', MAX_RESTARTS: '3' } })
    expect((await primary.exited).code).toBe(1)
    expect(primary.out).toContain('boot failure')
    expect(primary.out).toContain('giving up')
  }, 20_000)
})
