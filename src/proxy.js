import { BlockList, isIP } from 'node:net'
import { configError } from './errors.js'

const PRESETS = {
  loopback: ['127.0.0.0/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
}

const unmap = (ip) => (ip.startsWith('::ffff:') && ip.includes('.') ? ip.slice(7) : ip)

/** Turn the `trustProxy` setting into (address, hopIndex) => boolean. */
export function compileTrust(setting) {
  if (setting === undefined || setting === false) return null
  if (setting === true) return () => true
  if (typeof setting === 'function') return setting
  if (typeof setting === 'number') {
    if (!Number.isInteger(setting) || setting < 0) throw configError(`trustProxy hop count must be a non-negative integer, got ${setting}`)
    return setting === 0 ? null : (_address, hop) => hop < setting
  }

  const list = new BlockList()
  let unix = false
  const entries = (Array.isArray(setting) ? setting : String(setting).split(',')).map((s) => s.trim())
  for (const entry of entries.flatMap((e) => PRESETS[e] ?? e)) {
    if (entry === 'unix') { unix = true; continue }
    const [address, bits, extra] = entry.split('/')
    const family = isIP(address)
    const max = family === 6 ? 128 : 32
    const prefix = bits === undefined ? max : Number(bits)
    if (!family || extra !== undefined || bits === '' || !Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      throw configError(`Invalid trustProxy entry "${entry}"`, 'Use an IP, a CIDR, "loopback", "linklocal", "uniquelocal" or "unix".')
    }
    list.addSubnet(address, prefix, family === 6 ? 'ipv6' : 'ipv4')
  }
  return (address) => {
    if (!address) return unix
    const family = isIP(address)
    return family !== 0 && list.check(address, family === 6 ? 'ipv6' : 'ipv4')
  }
}

const lastValue = (header) => {
  if (header === null) return null
  const comma = header.lastIndexOf(',')
  return header.slice(comma + 1).trim() || null
}

const HOST = /^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(?::\d{1,5})?$/

/**
 * Resolve client address, protocol and host. X-Forwarded-* is read only when the
 * socket peer is trusted. For single-valued headers the right-most entry wins:
 * it was written by the proxy closest to us, so a client cannot forge it.
 */
export function resolveProxy(raw, server, trust) {
  const peer = server?.requestIP(raw)?.address
  const remote = peer === undefined ? undefined : unmap(peer)
  const url = raw.url
  const info = {
    trusted: false,
    ip: remote,
    ips: [],
    protocol: url.startsWith('https:') ? 'https' : 'http',
    host: raw.headers.get('host') ?? '',
    port: undefined,
    prefix: '',
  }

  if (trust !== null && trust(remote, 0)) {
    const headers = raw.headers
    info.trusted = true

    const forwardedFor = headers.get('x-forwarded-for')
    if (forwardedFor) {
      const chain = forwardedFor.split(',')
      const seen = []
      // Walk right to left; stop after the first address that is not a trusted proxy.
      for (let i = chain.length - 1, hop = 1; i >= 0; i--, hop++) {
        const address = unmap(chain[i].trim())
        if (!isIP(address)) break
        seen.push(address)
        if (!trust(address, hop)) break
      }
      if (seen.length) {
        info.ip = seen[seen.length - 1]
        info.ips = seen.reverse()
      }
    }

    const proto = lastValue(headers.get('x-forwarded-proto'))?.toLowerCase()
    if (proto === 'http' || proto === 'https') info.protocol = proto

    const host = lastValue(headers.get('x-forwarded-host'))
    if (host && HOST.test(host)) info.host = host

    const port = Number(lastValue(headers.get('x-forwarded-port')))
    if (Number.isInteger(port) && port > 0 && port < 65536) info.port = port

    const prefix = lastValue(headers.get('x-forwarded-prefix'))
    if (prefix && /^\/(?!\/)[A-Za-z0-9._~/-]*$/.test(prefix)) info.prefix = prefix.replace(/\/+$/, '')
  }

  if (!HOST.test(info.host)) info.host = ''
  return info
}
