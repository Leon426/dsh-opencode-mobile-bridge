import { createCipheriv, createECDH, ECDH, hkdfSync, randomBytes } from 'node:crypto'

export const NOTIFY_PLUGIN_ID = 'opencode-notify-callback'

const DEFAULT_RELAY_ORIGINS = ['https://opencode-notify-relay.anomalyco.workers.dev']
const INFO = 'OpenCode mobile notifications v2'
const TTL_MS = 30 * 24 * 60 * 60_000
const MAX_BINDINGS = 256
const MAX_PLAINTEXT_BYTES = 2700 - 12 - 16
const REF = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SESSION = /^ses[A-Za-z0-9_]{1,197}$/
const STATUSES = new Set(['succeeded', 'failed', 'interrupted'])

function clip(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  if (chars.length <= max) return flat
  const cut = chars.slice(0, Math.max(1, max - 1)).join('')
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?-]+$/, '')}…`
}

function bodyFor(status) {
  if (status === 'succeeded') return 'Finished.'
  if (status === 'interrupted') return 'Stopped before finishing.'
  return 'Stopped because of an error.'
}

function phoneKey(value) {
  if (typeof value !== 'string') throw new Error('Invalid notification public key')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== 65 || bytes[0] !== 4 || bytes.toString('base64') !== value) {
    throw new Error('Invalid notification public key')
  }
  try {
    ECDH.convertKey(bytes, 'prime256v1')
  } catch {
    throw new Error('Invalid notification public key')
  }
  return bytes
}

/**
 * Native notifications for the current OpenCode Mobile app. The app mints an
 * encrypted callback URL on the OpenCode relay, sends it with a prompt, and
 * expects an encrypted JSON notification when the turn ends. A plain HTTP
 * connection cannot enroll encrypted previews but can still receive the
 * relay's generic "New activity" alert.
 */
export class NativePush {
  constructor({ log = () => {}, relayOrigins = DEFAULT_RELAY_ORIGINS, allowHTTP = false } = {}) {
    this.log = log
    this.relayOrigins = new Set(relayOrigins)
    this.allowHTTP = allowHTTP
    this.bindings = new Map()
    this.pending = new Map()
    this.always = new Map()
    this.input = new Set()
  }

  accept(value) {
    if (typeof value !== 'string' || value.length > 4096) return undefined
    try {
      const url = new URL(value)
      const scheme = url.protocol === 'https:' || (this.allowHTTP && url.protocol === 'http:')
      if (!scheme || url.username || url.password || url.search || url.hash) return undefined
      if (!this.relayOrigins.has(url.origin)) return undefined
      if (!/^\/v2\/notify\/[A-Za-z0-9_-]+$/.test(url.pathname)) return undefined
      if (url.toString() !== value || value !== url.origin + url.pathname) return undefined
      return value
    } catch {
      return undefined
    }
  }

  metadata(sessionId) {
    const url = this.always.get(String(sessionId))
    return url ? { notification: { always: true, callbackURL: url } } : undefined
  }

  notePrompt(sessionId, notification) {
    if (!sessionId || !notification || typeof notification !== 'object') return false
    const url = this.accept(notification.callbackURL)
    if (!url) return false
    const id = String(sessionId)
    this.pending.set(id, { url, at: Date.now() })
    if (this.always.has(id)) this.always.set(id, url)
    return true
  }

  noteInput(sessionId) {
    if (!sessionId) return
    const id = String(sessionId)
    if (!this.input.has(id) && this.input.size >= 2000) {
      const oldest = this.input.values().next().value
      this.input.delete(oldest)
    }
    this.input.add(id)
  }

  setAlways(sessionId, enabled, callbackURL) {
    const id = String(sessionId)
    if (!enabled) {
      this.always.delete(id)
      return
    }
    const url = this.accept(callbackURL)
    if (!url) throw new Error('Invalid notification callback URL')
    this.always.set(id, url)
  }

  forgetSession(sessionId) {
    const id = String(sessionId)
    this.pending.delete(id)
    this.always.delete(id)
    this.input.delete(id)
  }

  prune(now = Date.now()) {
    for (const [url, binding] of this.bindings) {
      if (now - binding.createdAt >= TTL_MS) this.bindings.delete(url)
    }
    for (const [id, pending] of this.pending) {
      if (now - pending.at >= TTL_MS) this.pending.delete(id)
    }
  }

  async pair(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid notification enrollment')
    const { callbackURL, ref, publicKey } = input
    const url = this.accept(callbackURL)
    if (!url || (new URL(url).protocol !== 'https:' && !this.allowHTTP) ||
        new URL(url).pathname.split('/')[1] !== 'v2' || typeof ref !== 'string' || !REF.test(ref)) {
      throw new Error('Invalid notification enrollment')
    }
    const phone = phoneKey(publicKey)
    const now = Date.now()
    this.prune(now)
    const existing = this.bindings.get(url)
    if (existing) {
      if (existing.ref !== ref || existing.publicKey !== publicKey) throw new Error('Notification enrollment conflict')
      return existing.serverPublicKey
    }
    if (this.bindings.size >= MAX_BINDINGS) throw new Error('Notification enrollment capacity reached')
    let same
    for (const binding of this.bindings.values()) {
      if (binding.ref === ref && binding.publicKey === publicKey) {
        same = binding
        break
      }
    }
    let serverPublicKey
    let key
    if (same) {
      serverPublicKey = same.serverPublicKey
      key = same.key
    } else {
      const server = createECDH('prime256v1')
      server.generateKeys()
      serverPublicKey = server.getPublicKey('base64')
      key = Buffer.from(hkdfSync('sha256', server.computeSecret(phone), Buffer.from(ref), Buffer.from(INFO), 32)).toString('base64')
    }
    this.bindings.set(url, { ref, publicKey, serverPublicKey, key, createdAt: now })
    return serverPublicKey
  }

  async finish(sessionId, status, titleFor, externalId = sessionId) {
    const id = String(sessionId)
    const target = String(externalId)
    const pending = this.pending.get(id)
    this.pending.delete(id)
    const hadInput = this.input.delete(id)
    const always = this.always.get(id)
    const url = pending?.url || (hadInput ? always : undefined)
    if (!url || !STATUSES.has(status) || !SESSION.test(target)) return

    let title = 'OpenCode'
    try {
      const value = await titleFor?.(id)
      if (typeof value === 'string' && value.trim() !== '') title = value.trim()
    } catch {}
    title = clip(title, 80) || 'OpenCode'
    const payload = { title, body: bodyFor(status), sessionID: target, status }

    let body = '{}'
    const binding = this.bindings.get(url)
    if (binding && Date.now() - binding.createdAt < TTL_MS) {
      try {
        const plaintext = Buffer.from(JSON.stringify(payload))
        if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new Error('Notification exceeds payload limit')
        const nonce = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', Buffer.from(binding.key, 'base64'), nonce)
        cipher.setAAD(Buffer.from(`${INFO}:${binding.ref}`))
        const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
        body = JSON.stringify({ box: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64') })
      } catch {
        body = '{}'
      }
    }

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        })
        const status = response.status
        try { await response.arrayBuffer() } catch {}
        if (status >= 200 && status < 300) return
        if (status === 404 || status === 410) {
          this.bindings.delete(url)
          const current = this.pending.get(id)
          if (current?.url === url) this.pending.delete(id)
          return
        }
        if (status < 500) {
          this.log('warn', `notification relay rejected a push (HTTP ${status})`)
          return
        }
        if (attempt === 3) this.log('warn', `notification relay unavailable (HTTP ${status})`)
      } catch {
        if (attempt === 3) this.log('warn', 'notification relay unavailable')
      }
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
}
