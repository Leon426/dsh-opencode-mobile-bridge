import os from 'node:os'

/** Tunables accepted from the bundle row's config. */
export const DEFAULTS = Object.freeze({
  host: '0.0.0.0',
  port: 4196,
  publicUrl: '',
  tokenTtlHours: 720,
  pairingTtlSeconds: 300,
})

function integer(value, fallback, minimum, maximum) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number)) return fallback
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)))
}

function originOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.origin
  } catch {
    return ''
  }
}

export function normalizeConfig(raw) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const host = typeof config.host === 'string' && config.host.trim() !== ''
    ? config.host.trim()
    : DEFAULTS.host
  return {
    host,
    fileRoots: Array.isArray(config.fileRoots) ? config.fileRoots : [],
    port: integer(config.port, DEFAULTS.port, 1, 65535),
    publicUrl: originOf(config.publicUrl),
    tokenTtlHours: integer(config.tokenTtlHours, DEFAULTS.tokenTtlHours, 1, 8760),
    pairingTtlSeconds: integer(config.pairingTtlSeconds, DEFAULTS.pairingTtlSeconds, 60, 3600),
  }
}

export function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return value === 'localhost' || value === '::1' || /^127(?:\.\d{1,3}){3}$/.test(value)
}

export function isLoopbackAddress(address) {
  const value = String(address || '').trim().toLowerCase()
  return value === '::1' || /^127(?:\.\d{1,3}){3}$/.test(value) || value === '::ffff:127.0.0.1'
}

function isLinkLocal(address) {
  return /^169\.254\./.test(address)
}

function isVirtualInterfaceName(name) {
  return /vEthernet|Hyper-V|WSL|Docker|VirtualBox|VMware|Tailscale|ZeroTier|Clash|Mihomo|sing-?box|WireGuard|OpenVPN|TAP-Windows|utun|awdl|llw/i.test(name)
    || /^(tun|tap|wg|zt)\d/i.test(name)
}

function addressScore(address, interfaceName) {
  // 198.18.0.0/15 is a benchmarking range commonly used by proxy/TUN fake-IP stacks.
  if (/^198\.(1[89])\./.test(address)) return 90
  let score = 4
  if (/^192\.168\./.test(address)) score = 0
  else if (/^10\./.test(address)) score = 1
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score = 2
  else if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)) score = 3
  // Prefer physical adapters over common virtual ones when several private ranges exist.
  if (isVirtualInterfaceName(interfaceName)) score += 20
  return score
}

/** IPv4 addresses a phone on the same network may be able to reach. */
export function lanAddresses() {
  const result = []
  const interfaces = os.networkInterfaces()
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      const family = typeof entry.family === 'string' ? entry.family : String(entry.family)
      if ((family !== 'IPv4' && family !== '4') || entry.internal) continue
      const address = entry.address
      if (!address || address === '0.0.0.0' || isLinkLocal(address)) continue
      if (!result.some((item) => item.address === address)) result.push({ address, name })
    }
  }
  const real = result.filter((item) => !isVirtualInterfaceName(item.name) && addressScore(item.address, item.name) < 90)
  const candidates = real.length > 0 ? real : result.filter((item) => !/^198\.(1[89])\./.test(item.address))
  return candidates
    .sort((a, b) => addressScore(a.address, a.name) - addressScore(b.address, b.name) || a.address.localeCompare(b.address))
    .map((item) => item.address)
}

/** Origins to advertise to the phone, in preference order. */
export function advertisedOrigins(config) {
  const origins = []
  const add = (value) => {
    const origin = originOf(value)
    if (origin && !origins.includes(origin)) origins.push(origin)
  }
  add(config.publicUrl)
  const scheme = 'http'
  if (/^(0\.0\.0\.0|::)$/.test(config.host)) {
    for (const address of lanAddresses()) add(`${scheme}://${address}:${config.port}`)
  } else if (isLoopbackHost(config.host)) {
    // A loopback listener is unreachable from the phone; only show it as a local diagnostic.
  } else {
    add(`${scheme}://${config.host}:${config.port}`)
  }
  return origins
}

export function isLoopbackOrigin(origin) {
  try {
    return isLoopbackHost(new URL(origin).hostname)
  } catch {
    return false
  }
}
