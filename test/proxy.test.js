import { describe, expect, test } from 'bun:test'
import { start, testApp } from './helpers.js'
import { compileTrust } from '../src/proxy.js'

async function inspect(trustProxy, headers) {
  const { app } = testApp({ trustProxy })
  app.get('/', (req, res) => res.json({
    ip: req.ip, ips: req.ips, protocol: req.protocol, secure: req.secure,
    host: req.host, hostname: req.hostname, port: req.port ?? null, prefix: req.forwardedPrefix, id: req.id,
  }))
  const url = start(app)
  const result = await (await fetch(url, { headers })).json()
  await app.close()
  return result
}

const forwarded = {
  'x-forwarded-for': '6.6.6.6, 203.0.113.9',
  'x-forwarded-proto': 'https',
  'x-forwarded-host': 'example.com:8443',
  'x-forwarded-port': '8443',
  'x-forwarded-prefix': '/app/',
  'x-request-id': 'abc-123',
}

describe('X-Forwarded-*', () => {
  test('ignored unless the proxy is trusted', async () => {
    for (const trust of [false, '10.0.0.0/8']) {
      const r = await inspect(trust, forwarded)
      expect(r).toMatchObject({ ip: '127.0.0.1', ips: [], protocol: 'http', secure: false, port: null, prefix: '' })
      expect(r.host).toStartWith('127.0.0.1')
      expect(r.id).not.toBe('abc-123')
    }
  })

  test('one trusted hop: a client-supplied entry is not believed', async () => {
    for (const trust of ['loopback', 1, ['127.0.0.1']]) {
      expect(await inspect(trust, forwarded)).toEqual({
        ip: '203.0.113.9', ips: ['203.0.113.9'], protocol: 'https', secure: true,
        host: 'example.com:8443', hostname: 'example.com', port: 8443, prefix: '/app', id: 'abc-123',
      })
    }
  })

  test('two hops, trust all, and hostile values', async () => {
    expect((await inspect(2, forwarded)).ip).toBe('6.6.6.6')
    expect((await inspect(true, forwarded)).ips).toEqual(['6.6.6.6', '203.0.113.9'])
    const hostile = await inspect(true, {
      'x-forwarded-for': 'not-an-ip', 'x-forwarded-proto': 'gopher', 'x-forwarded-host': 'a b/<x>', 'x-forwarded-prefix': '//evil.com',
    })
    expect(hostile).toMatchObject({ ip: '127.0.0.1', protocol: 'http', prefix: '' })
    expect(hostile.host).toStartWith('127.0.0.1')
  })

  test('the right-most value wins for proto', async () => {
    expect((await inspect(true, { 'x-forwarded-proto': 'https, http' })).protocol).toBe('http')
  })

  test('IPv6 CIDRs, unix and invalid configuration', () => {
    expect(compileTrust('uniquelocal')('fd00::1', 0)).toBe(true)
    expect(compileTrust('loopback')('::1', 0)).toBe(true)
    expect(compileTrust('unix')(undefined, 0)).toBe(true)
    expect(compileTrust('loopback')(undefined, 0)).toBe(false)
    for (const bad of ['nonsense', '10.0.0.0/33', '10.0.0.0/', -1]) expect(() => compileTrust(bad)).toThrow()
  })
})
