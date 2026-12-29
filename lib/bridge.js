import { MobileFiles } from './files.js'
import { action, catalog, shell } from './mobile.js'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { readdir } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { PAIRING_PAGE_HTML } from './page.js'
import {
  advertisedOrigins,
  isLoopbackAddress,
  isLoopbackHost,
  isLoopbackOrigin,
  normalizeConfig,
} from './config.js'
import { makeQrSvg } from './qr.js'
import { NativePush, NOTIFY_PLUGIN_ID } from './push.js'
import { buildSessionTransfer } from './export.js'
import { readIntegrations, readMcpServers } from './server-details.js'
import { BridgeError, SessionSource } from './source.js'
import { defaultModelPayload, readModelCatalog } from './models.js'
import { liveToMessage, modelRef, projectPayload } from './wire.js'

const HOST_VERSION = '2.6.0'
const HEARTBEAT_MS = 15_000
const MAX_BODY_BYTES = 64 * 1024 * 1024
const REQUEST_ID_PREFIX = 'oc-mobile:'
const INVALIDATE_TYPES = new Set([
  'user/message',
  'assistant/message',
  'assistant/attempt',
  'tool/call',
  'tool/result',
  'turn/end',
  'step/end',
  'model/selection',
  'agent-preset/selected',
  'compaction/summary',
])

function errorMessage(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}

function remoteStatus(error) {
  const code = String(error?.code || error?.wireName || error?.name || '')
  if (code.includes('not-found') || code.includes('UnknownSession') || code.includes('unknown-session')) return 404
  if (code.includes('Unsupported') || code.includes('unsupported')) return 501
  if (code.includes('conflict') || code.includes('agent-busy') || code.includes('writer-held') || code.includes('active-session') || code.includes('ActiveSession') || code.includes('AlreadyOwned') || code.includes('steer-unavailable')) return 409
  if (code.includes('unavailable')) return 400
  return 400
}

function goalPayload(view) {
  if (!view || typeof view.objective !== 'string') return null
  const status = view.phase === 'active'
    ? 'active'
    : view.phase === 'complete'
      ? 'complete'
      : 'paused'
  const reason = typeof view.blockedReason?.message === 'string' && view.blockedReason.message !== ''
    ? view.blockedReason.message
    : undefined
  return { objective: view.objective, status, ...(reason ? { reason } : {}) }
}

function queuedItemText(item) {
  const content = Array.isArray(item?.content) ? item.content : []
  return content
    .map((block) => {
      if (typeof block === 'string') return block
      return block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''
    })
    .filter(Boolean)
    .join('\n')
}

function queuedInputPayload(item) {
  return {
    id: String(item.id),
    type: 'user',
    delivery: item.placement === 'steering' ? 'steer' : 'queue',
    payload: { text: queuedItemText(item) },
  }
}

export class OpenCodeBridge {
  constructor(ctx, rawConfig) {
    this.ctx = ctx
    this.config = normalizeConfig(rawConfig)
    this.source = new SessionSource(ctx)
    this.files = new MobileFiles(this.config.fileRoots, this.source)
    this.push = new NativePush({ log: (level, message) => this.log(level, message) })
    this.source.notificationMetadataFor = (internal) => this.push.metadata(internal)
    this.devices = new WeakMap()
    this.server = http.createServer((request, response) => {
      this.handle(request, response).catch((error) => this.fail(response, error))
    })
    this.codes = new Map()
    this.tokens = new Map()
    this.clients = new Set()
    this.live = new Map()
    this.jobOwners = new Map()
    this.pendingInvalidations = new Map()
    this.lastTurn = new Map()
    this.interactions = new Map()
    this.disposers = []
    this.webRouteDisposers = []
    this.modelCache = undefined
    this.modelCacheAt = 0
    this.paired = 0
    this.closed = false
  }

  log(level, message) {
    try {
      const method = this.ctx.logger?.[level]
      if (typeof method === 'function') method.call(this.ctx.logger, `opencode-mobile-bridge: ${message}`)
      else if (level === 'error' || level === 'warn') console.warn(`opencode-mobile-bridge: ${message}`)
    } catch {}
  }

  async start() {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server.off('error', onError)
        reject(new Error(`Could not listen on ${this.config.host}:${this.config.port}: ${errorMessage(error)}`))
      }
      this.server.once('error', onError)
      this.server.listen(this.config.port, this.config.host, () => {
        this.server.off('error', onError)
        resolve()
      })
    })
    this.attach()
    this.attachWebRoutes()
    this.log('info', `pairing page: http://127.0.0.1:${this.config.port}/ (listening on ${this.config.host}:${this.config.port})`)
  }

  attach() {
    const listen = (event, handler, options) => {
      try {
        const dispose = this.ctx.on(event, (...args) => {
          try {
            return handler(...args)
          } catch (error) {
            this.log('warn', `${event}: ${errorMessage(error)}`)
            throw error
          }
        }, options)
        if (typeof dispose === 'function') this.disposers.push(dispose)
        else if (dispose && typeof dispose.dispose === 'function') this.disposers.push(() => dispose.dispose())
      } catch (error) {
        this.log('warn', `listener ${event}: ${errorMessage(error)}`)
      }
    }
    listen('agent/status', (payload) => this.onAgentStatus(payload))
    listen('agent/assistant-stream', (payload) => this.onAssistantStream(payload))
    listen('session/event', (session, event) => this.onSessionEvent(session, event))
    listen('agent/disposed', (payload) => {
      const agent = payload?.agent
      if (agent?.session?.id) this.dropLive(agent.session.id, true)
    })
    listen('llm/models-updated', () => this.onModelsChanged('model.updated'))
    listen('llm/adapters-updated', () => this.onModelsChanged('provider.updated'))
    listen('goal/changed', (payload) => this.onGoalChanged(payload))
    this.attachJobs()
    // These two waterfalls must see a request before the Web client forwarder:
    // while a phone is connected, the phone is the interaction surface.
    listen('approval/request', (request, next) => this.handleApprovalRequest(request, next), { prepend: true })
    listen('user-questions/request', (request, next) => this.handleQuestionRequest(request, next), { prepend: true })
  }

  attachJobs() {
    try {
      const jobs = this.ctx.get?.('jobs')
      if (!jobs?.events?.subscribe) return
      const dispose = jobs.events.subscribe({ owners: 'all' }, (event) => this.onJobEvent(event))
      if (typeof dispose === 'function') this.disposers.push(dispose)
    } catch (error) {
      this.log('warn', `job events: ${errorMessage(error)}`)
    }
  }

  jobPayload(job, fallbackSessionID) {
    if (!job || !job.id) return undefined
    const kind = ['bash', 'pwsh'].includes(job.kind)
      ? 'shell'
      : ['shell', 'subagent', 'image', 'video', 'codemode'].includes(job.kind) ? job.kind : ''
    const sessionID = job.owner ? this.source.extId(job.owner) : fallbackSessionID
    if (!sessionID) return undefined
    return {
      id: String(job.id),
      kind,
      sessionID,
      status: job.status === 'running' ? 'running' : 'exited',
      ...(Number.isFinite(job.startedAt) ? { time: { started: job.startedAt } } : {}),
    }
  }

  onJobEvent(event) {
    if (!event || !event.job || event.type === 'removed') return
    const info = this.jobPayload(event.job)
    if (!info) return
    this.source.remember(event.job.owner)
    this.jobOwners.set(String(event.job.id), event.job.owner)
    this.sendEvent('experimental.job.updated', { info })
  }

  onGoalChanged(payload) {
    const agent = payload?.agent
    const session = agent?.session
    if (!session?.header || session.header.parentSession) return
    this.source.remember(session.id)
    const goal = goalPayload(payload?.change?.goal)
    this.sendEvent('rpc.opencode.goal.changed', {
      sessionID: this.source.extId(session.id),
      goal,
    })
  }

  dispose() {
    if (this.closed) return
    for (const entry of [...this.interactions.values()]) {
      if (entry.state === 'pending') {
        try { entry.delegate() } catch {}
      }
    }
    this.interactions.clear()
    void this.files.dispose().catch(() => {})
    this.closed = true
    for (const dispose of this.disposers.splice(0)) {
      try { dispose() } catch {}
    }
    for (const timer of this.pendingInvalidations.values()) clearTimeout(timer)
    this.pendingInvalidations.clear()
    for (const client of this.clients) {
      clearInterval(client.heartbeat)
      try { client.response.end() } catch {}
    }
    this.clients.clear()
    for (const dispose of this.webRouteDisposers.splice(0)) {
      try { dispose() } catch {}
    }
    try { this.server.close() } catch {}
    try { this.server.closeAllConnections?.() } catch {}
  }

  // ---------------------------------------------------------------- authenticated HTTP API

  async handle(request, response) {
    const url = new URL(request.url || '/', 'http://bridge.invalid')
    const pathname = url.pathname
    const method = (request.method || 'GET').toUpperCase()
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    }

    if (pathname === '/' && method === 'GET') {
      if (!this.isPairingRequestAllowed(request)) return this.sendJson(response, 403, { error: 'Pairing page is only available on this computer.' }, headers)
      response.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" })
      response.end(PAIRING_PAGE_HTML)
      return
    }
    if (pathname === '/favicon.ico') {
      this.empty(response, 204, headers)
      return
    }
    if (pathname.startsWith('/pairing/')) {
      if (!this.isPairingRequestAllowed(request)) return this.sendJson(response, 403, { error: 'Pairing controls are only available on this computer.' }, headers)
      if (pathname === '/pairing/status' && method === 'GET') return this.pairingStatus(response, url, headers)
      if (pathname === '/pairing/new' && method === 'POST') {
        if (request.headers['x-requested-with'] !== 'dsh-opencode-mobile-bridge') {
          return this.sendJson(response, 403, { error: 'Missing coupling header.' }, headers)
        }
        return this.newPairing(response, headers)
      }
      if (pathname === '/pairing/revoke' && method === 'POST') {
        if (request.headers['x-requested-with'] !== 'dsh-opencode-mobile-bridge') {
          return this.sendJson(response, 403, { error: 'Missing coupling header.' }, headers)
        }
        return this.revokePairings(response, headers)
      }
      return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'Not found' } }, headers)
    }
    if (pathname.startsWith('/auth/connect/') && method === 'GET') {
      return this.redeemPairing(response, pathname.slice('/auth/connect/'.length), headers)
    }
    if (!pathname.startsWith('/api/')) {
      return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'Not found' } }, headers)
    }
    if (!this.authorized(request)) return this.unauthorized(response, headers)
    if (pathname === '/api/event' && method === 'GET') return this.openEventStream(request, response, headers)
    return this.handleApi(request, response, url, method, headers)
  }

  isPairingRequestAllowed(request) {
    if (!isLoopbackAddress(request.socket?.remoteAddress)) return false
    if (request.headers['x-forwarded-for'] || request.headers.forwarded) return false
    const hostHeader = request.headers.host
    if (typeof hostHeader !== 'string' || hostHeader.trim() === '') return false
    try {
      return isLoopbackHost(new URL(`http://${hostHeader}`).hostname)
    } catch {
      return false
    }
  }

  authorized(request) {
    const header = request.headers.authorization
    if (typeof header === 'string') {
      const basic = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header)
      if (basic) {
        let decoded = ''
        try { decoded = Buffer.from(basic[1], 'base64').toString('utf8') } catch {}
        const separator = decoded.indexOf(':')
        if (separator >= 0 && decoded.slice(0, separator) === 'opencode') {
          return this.tokenValid(decoded.slice(separator + 1), request)
        }
        return false
      }
      const bearer = /^Bearer\s+(\S+)\s*$/i.exec(header)
      if (bearer) return this.tokenValid(bearer[1], request)
    }
    const cookie = request.headers.cookie
    if (typeof cookie === 'string') {
      for (const piece of cookie.split(';')) {
        const [name, ...rest] = piece.trim().split('=')
        if (name === 'opencode_session') return this.tokenValid(rest.join('='), request)
      }
    }
    return false
  }

  tokenValid(token, request) {
    if (typeof token !== 'string' || token === '') return false
    const entry = this.tokens.get(token)
    if (!entry) return false
    if (entry.expiresAt <= Date.now()) {
      this.tokens.delete(token)
      return false
    }
    if (request) this.devices.set(request, entry)
    return true
  }

  cleanupPairing() {
    const now = Date.now()
    for (const [code, entry] of this.codes) {
      if (entry.expiresAt <= now || (entry.redeemedAt && now - entry.redeemedAt > 10 * 60_000)) this.codes.delete(code)
    }
    for (const [token, entry] of this.tokens) if (entry.expiresAt <= now) this.tokens.delete(token)
  }

  newPairing(response, headers) {
    this.sendJson(response, 200, this.createPairingPayload(), headers)
  }

  createPairingPayload(replaceCode) {
    this.cleanupPairing()
    if (typeof replaceCode === 'string') {
      const previous = this.codes.get(replaceCode)
      if (previous && !previous.redeemedAt) this.codes.delete(replaceCode)
    }
    const code = randomBytes(16).toString('base64url')
    const expiresAt = Date.now() + this.config.pairingTtlSeconds * 1000
    this.codes.set(code, { expiresAt, redeemedAt: null })
    const origins = advertisedOrigins(this.config)
    const reachable = origins.filter((origin) => !isLoopbackOrigin(origin))
    const links = (reachable.length > 0 ? reachable : origins).map((origin) => `${origin}/auth/connect/${code}`)
    const qrPayload = reachable.length > 0 ? JSON.stringify({ code, urls: reachable }) : null
    const warnings = []
    if (reachable.length === 0) {
      warnings.push(this.config.publicUrl
        ? '当前配置无法生成手机可达的地址。'
        : '桥接目前只监听本机回环地址，手机无法直接连接。请把 host 改为 0.0.0.0，或把 publicUrl 设置为手机可达的隧道地址，然后刷新二维码。')
    }
    if (reachable.length > 0) {
      warnings.push('手机和电脑需要在同一网络，或 publicUrl 指向此桥接。若手机连不上，请确认电脑防火墙允许该端口，并优先使用二维码里的局域网地址。')
    }
    let qrSvg = null
    try { qrSvg = qrPayload ? makeQrSvg(qrPayload) : null } catch (error) { this.log('warn', `QR render failed: ${errorMessage(error)}`) }
    return {
      code,
      expiresAt,
      ttlSeconds: this.config.pairingTtlSeconds,
      urls: origins,
      links,
      qrSvg,
      warnings,
    }
  }

  pairingStatusPayload(code) {
    this.cleanupPairing()
    const entry = typeof code === 'string' ? this.codes.get(code) : undefined
    return {
      devices: this.tokens.size,
      pendingCodes: [...this.codes.values()].filter((item) => !item.redeemedAt && item.expiresAt > Date.now()).length,
      paired: Boolean(entry?.redeemedAt),
      pairedAt: entry?.redeemedAt || null,
      origins: advertisedOrigins(this.config),
      pairingTtlSeconds: this.config.pairingTtlSeconds,
    }
  }

  pairingStatus(response, url, headers) {
    this.sendJson(response, 200, this.pairingStatusPayload(url.searchParams.get('code')), headers)
  }

  revokeAll() {
    this.tokens.clear()
    this.codes.clear()
    this.paired = 0
    for (const client of [...this.clients]) {
      clearInterval(client.heartbeat)
      this.clients.delete(client)
      try { client.response.end() } catch {}
    }
    this.checkInteractionFallback()
  }

  revokePairings(response, headers) {
    this.revokeAll()
    this.sendJson(response, 200, { ok: true, devices: 0 }, headers)
  }

  attachWebRoutes() {
    const webServer = this.ctx.get?.('webServer') || this.ctx.webServer
    if (!webServer || typeof webServer.register !== 'function') {
      this.log('warn', 'webServer unavailable; the pairing QR will not appear in the DSH plugin page')
      return
    }
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    }
    const register = (path, handler) => {
      try {
        const dispose = webServer.register({ kind: 'exact', path, auth: 'required', handler })
        if (typeof dispose === 'function') this.webRouteDisposers.push(dispose)
        else if (dispose && typeof dispose.dispose === 'function') this.webRouteDisposers.push(() => dispose.dispose())
      } catch (error) {
        this.log('warn', `web route ${path}: ${errorMessage(error)}`)
      }
    }
    const methodNotAllowed = (response, methods) => {
      response.writeHead(405, { ...headers, Allow: methods.join(', '), 'Content-Type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ name: 'InvalidRequestError', data: { message: 'Method not allowed' } }))
    }
    const authorizedUiPost = (request) => request.headers['x-requested-with'] === 'dsh-opencode-mobile-bridge-ui'
    register('/opencode-mobile-bridge/pairing/new', (request, response) => {
      if ((request.method || 'GET').toUpperCase() !== 'POST') return methodNotAllowed(response, ['POST'])
      if (!authorizedUiPost(request)) {
        return this.sendJson(response, 403, { name: 'ForbiddenError', data: { message: 'Missing plugin UI header' } }, headers)
      }
      const url = new URL(request.url || '/', 'http://dsh.invalid')
      return this.sendJson(response, 200, this.createPairingPayload(url.searchParams.get('replace')), headers)
    })
    register('/opencode-mobile-bridge/pairing/status', (request, response) => {
      if ((request.method || 'GET').toUpperCase() !== 'GET') return methodNotAllowed(response, ['GET'])
      const url = new URL(request.url || '/', 'http://dsh.invalid')
      return this.sendJson(response, 200, this.pairingStatusPayload(url.searchParams.get('code')), headers)
    })
    register('/opencode-mobile-bridge/pairing/revoke', (request, response) => {
      if ((request.method || 'GET').toUpperCase() !== 'POST') return methodNotAllowed(response, ['POST'])
      if (!authorizedUiPost(request)) {
        return this.sendJson(response, 403, { name: 'ForbiddenError', data: { message: 'Missing plugin UI header' } }, headers)
      }
      this.revokeAll()
      return this.sendJson(response, 200, { ok: true, devices: 0 }, headers)
    })
  }

  redeemPairing(response, rawCode, headers) {
    let code
    try { code = decodeURIComponent(rawCode) } catch { code = '' }
    if (!/^[A-Za-z0-9_-]+$/.test(code)) {
      return this.sendJson(response, 401, { name: 'UnauthorizedError', data: { message: 'Invalid pairing code' } }, headers)
    }
    this.cleanupPairing()
    const entry = this.codes.get(code)
    if (!entry || entry.redeemedAt) {
      return this.sendJson(response, 401, { name: 'UnauthorizedError', data: { message: 'This pairing link has expired or was already used' } }, headers)
    }
    entry.redeemedAt = Date.now()
    const expiresAt = Math.floor(Date.now() / 1000) + this.config.tokenTtlHours * 3600
    const token = `${expiresAt}.${randomBytes(24).toString('base64url')}`
    this.tokens.set(token, { createdAt: Date.now(), expiresAt: expiresAt * 1000, deviceName: os.hostname() || 'DeepSeek Harness' })
    this.paired += 1
    response.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify({ token, device: { name: os.hostname() || 'DeepSeek Harness' } }))
  }

  unauthorized(response, headers) {
    response.writeHead(401, {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'WWW-Authenticate': 'Basic realm="opencode"',
    })
    response.end(JSON.stringify({ name: 'UnauthorizedError', data: { message: 'Authentication required' } }))
  }

  sendJson(response, status, payload, headers = {}) {
    if (response.headersSent) {
      try { response.end() } catch {}
      return
    }
    response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify(payload))
  }

  empty(response, status, headers = {}) {
    response.writeHead(status, headers)
    response.end()
  }

  fail(response, error) {
    if (response.headersSent) {
      try { response.end() } catch {}
      return
    }
    let status = 500
    let wireName = 'UnknownError'
    let message = 'Internal bridge error'
    if (error instanceof BridgeError) {
      status = error.status
      wireName = error.wireName
      message = error.message
    } else {
      status = Number.isInteger(error?.status) && error.status >= 400 ? error.status : 500
      wireName = typeof error?.wireName === 'string' ? error.wireName : 'UnknownError'
      message = errorMessage(error)
      if (status >= 500) this.log('error', `${wireName}: ${message}`)
    }
    this.sendJson(response, status, { name: wireName, data: { message } }, {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
  }

  async readJson(request) {
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) throw new BridgeError(413, 'Request body is too large', 'RequestTooLargeError')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw new BridgeError(400, 'Request body is not valid JSON', 'InvalidRequestError')
    }
  }

  // ---------------------------------------------------------------- API routes

  async handleApi(request, response, url, method, headers) {
    const pathname = url.pathname
    const query = url.searchParams
    const device = this.devices.get(request)

    if (pathname === '/api/info' && method === 'GET') {
      const urls = advertisedOrigins(this.config)
      return this.sendJson(response, 200, {
        version: HOST_VERSION,
        pid: process.pid,
        urls,
        paths: { tmp: this.files.tmp },
        hostname: os.hostname(),
      }, headers)
    }
    if (pathname === '/api/location' && method === 'GET') {
      const directory = this.source.fallbackDirectory
      return this.sendJson(response, 200, { directory, project: projectPayload(directory) }, headers)
    }
    if (pathname === '/api/project' && method === 'GET') {
      return this.sendJson(response, 200, await this.source.projects(), headers)
    }
    if (pathname === '/api/session' && method === 'GET') {
      const result = await this.source.listRoots({
        search: query.get('search') || '',
        archived: query.get('archived') || '',
        limit: query.get('limit') || 50,
        cursor: query.get('cursor'),
        parentID: query.get('parentID'),
      })
      return this.sendJson(response, 200, result, headers)
    }
    if (pathname === '/api/session' && method === 'POST') {
      const body = await this.readJson(request)
      const directory = typeof body?.location?.directory === 'string' && body.location.directory
        ? body.location.directory
        : this.source.fallbackDirectory
      const requestId = typeof body?.id === 'string' && body.id.trim() !== '' ? body.id.trim() : undefined
      let created
      try {
        created = await this.source.ctx.sessionController.create({
          cwd: directory,
          ...(requestId ? { sessionId: requestId } : {}),
        })
      } catch (error) {
        throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not create the session', 'InvalidRequestError')
      }
      const internal = created?.sessionId
      if (!internal) throw new BridgeError(500, 'DSH did not return a session identity', 'UnknownError')
      if (device) device.session = internal
      this.source.rememberCreated(internal)
      try { await this.source.refresh(true) } catch {}
      this.sendEvent('session.created', { sessionID: this.source.extId(internal), parentID: null })
      const payload = await this.source.sessionPayload(this.source.extId(internal))
      return this.sendJson(response, 200, { data: payload }, headers)
    }
    if (pathname === '/api/session/active' && method === 'GET') {
      const data = {}
      for (const agent of this.ctx.agents?.list?.() || []) {
        if (agent.status !== 'running' || agent.session?.header?.parentSession) continue
        data[this.source.extId(agent.session.id)] = { type: 'busy' }
      }
      return this.sendJson(response, 200, { data }, headers)
    }
    if (pathname === '/api/model' && method === 'GET') {
      const catalog = await this.models()
      return this.sendJson(response, 200, { data: catalog.data }, headers)
    }
    if (pathname === '/api/model/default' && method === 'GET') {
      const catalog = await this.models()
      return this.sendJson(response, 200, { data: catalog.defaultModel }, headers)
    }
    if (pathname === '/api/provider' && method === 'GET') {
      const catalog = await this.models()
      return this.sendJson(response, 200, { data: catalog.providers.map((provider) => ({ id: provider.id, name: provider.name || provider.id })) }, headers)
    }
    const directory = query.get('location[directory]') || this.source.fallbackDirectory
    const json = value => this.sendJson(response, 200, value, headers)
    if (pathname === '/api/config' && method === 'GET') {
      const ref = modelRef(this.ctx.get?.('agentDefaultModel')?.currentSelection?.())
      return json(ref ? [{ type: 'document', info: { model: { providerID: ref.providerID, model: ref.id, variant: ref.variant } } }] : [])
    }
    if (['/api/agent', '/api/command'].includes(pathname) && method === 'GET') {
      return json(await catalog(this, pathname.slice(5), directory))
    }
    if (pathname === '/api/experimental/fs/write' && method === 'POST') {
      return json(await this.files.upload(request, query.get('path')))
    }
    if (method === 'GET' && (pathname.startsWith('/api/fs/read/') ||
        ['/api/fs/find', '/api/experimental/machine/file/list', '/api/experimental/machine/file/read'].includes(pathname))) {
      try { return await this.files.browse(url, request, response, headers, json) }
      catch (error) {
        if (error instanceof BridgeError) throw error
        throw new BridgeError(['ENOENT', 'ENOTDIR'].includes(error.code) ? 404 : 403, 'File unavailable')
      }
    }
    const shellRoute = /^\/api\/shell(?:\/([^/]+)(\/output)?)?$/.exec(pathname)
    if (shellRoute && (method === 'GET' || (method === 'DELETE' && shellRoute[1] && !shellRoute[2]))) {
      const result = await shell(this, directory, safeDecode(shellRoute[1] || ''), shellRoute[2], method, query)
      return result ? json(result) : this.empty(response, 204, headers)
    }
    if (pathname === '/api/skill' && method === 'GET') {
      return this.skills(response, query, headers)
    }
    if (pathname === '/api/mcp' && method === 'GET') {
      return this.sendJson(response, 200, {
        location: { directory: this.source.fallbackDirectory },
        data: await readMcpServers(this.ctx),
      }, headers)
    }
    if (pathname === '/api/integration' && method === 'GET') {
      return this.sendJson(response, 200, {
        location: { directory: this.source.fallbackDirectory },
        data: await readIntegrations(this.ctx),
      }, headers)
    }
    let integrationMatch = /^\/api\/experimental\/mcp\/([^/]+)\/(connect|disconnect)$/.exec(pathname)
    if (integrationMatch && method === 'POST') {
      return this.mcpAction(response, safeDecode(integrationMatch[1]), integrationMatch[2], headers)
    }
    integrationMatch = /^\/api\/integration\/([^/]+)$/.exec(pathname)
    if (integrationMatch && method === 'GET') {
      return this.integrationMethods(response, safeDecode(integrationMatch[1]), headers)
    }
    integrationMatch = /^\/api\/integration\/([^/]+)\/connect\/oauth$/.exec(pathname)
    if (integrationMatch && method === 'POST') {
      return this.startMcpOAuth(request, response, safeDecode(integrationMatch[1]), headers)
    }
    integrationMatch = /^\/api\/integration\/([^/]+)\/connect\/oauth\/([^/]+)(\/complete)?$/.exec(pathname)
    if (integrationMatch) {
      const integrationID = safeDecode(integrationMatch[1])
      const attemptID = safeDecode(integrationMatch[2])
      if (integrationMatch[3]) {
        if (method === 'POST') return this.sendJson(response, 400, { name: 'InvalidRequestError', data: { message: 'MCP sign-in does not need a code from the phone' } }, headers)
      } else if (method === 'GET') {
        return this.mcpOAuthStatus(response, integrationID, attemptID, headers)
      } else if (method === 'DELETE') {
        return this.cancelMcpOAuth(response, integrationID, attemptID, headers)
      }
    }
    if (pathname === '/api/permission/request' && method === 'GET') {
      return this.sendJson(response, 200, { data: this.pendingPermissions() }, headers)
    }
    if (pathname === '/api/form' && method === 'GET') {
      return this.sendJson(response, 200, { data: this.pendingForms() }, headers)
    }
    if (pathname === '/api/experimental/job' && method === 'GET') {
      return this.jobs(response, query, headers)
    }
    if (pathname === '/api/plugin' && method === 'GET') {
      return this.sendJson(response, 200, {
        data: [{ id: NOTIFY_PLUGIN_ID, state: { status: 'active' } }],
      }, headers)
    }
    if (pathname === '/api/fs/list' && method === 'GET') {
      return this.fsList(response, query, headers)
    }
    if (pathname === '/api/rpc/opencode.goal/get' && method === 'POST') {
      return this.goal(request, response, headers)
    }
    if (pathname === '/api/rpc/mobile-notifications/pair' && method === 'POST') {
      return this.pairNotifications(request, response, headers)
    }
    const jobCancel = /^\/api\/experimental\/job\/([^/]+)\/cancel$/.exec(pathname)
    if (jobCancel && method === 'POST') {
      return this.cancelJob(response, safeDecode(jobCancel[1]), headers)
    }

    let match = /^\/api\/experimental\/session\/([^/]+)\/wait$/.exec(pathname)
    if (match && method === 'POST') {
      const internal = await this.source.requireInternal(safeDecode(match[1]))
      await this.waitForIdle(internal)
      return this.empty(response, 204, headers)
    }
    match = /^\/api\/experimental\/session\/([^/]+)\/export$/.exec(pathname)
    if (match) {
      if (method !== 'GET') {
        return this.sendJson(response, 405, { name: 'InvalidRequestError', data: { message: 'Method not allowed' } }, headers)
      }
      return this.exportSession(response, safeDecode(match[1]), headers)
    }

    match = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(pathname)
    if (!match) {
      return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'Not found' } }, headers)
    }
    const extId = safeDecode(match[1])
    const tail = match[2] || ''

    if (tail === '' && method === 'GET') {
      const data = await this.source.sessionPayload(extId)
      if (device) device.session = await this.source.requireInternal(extId)
      return this.sendJson(response, 200, { data }, headers)
    }
    if (tail === '' && method === 'PATCH') {
      return this.patchSession(request, response, extId, headers)
    }
    if (tail === '' && method === 'DELETE') {
      return this.deleteSession(response, extId, headers)
    }
    if (tail === '/fork' && method === 'POST') {
      return this.forkSession(request, response, extId, headers)
    }
    if (tail === '/compact' && method === 'POST') {
      return this.compactSession(response, extId, headers)
    }
    if (tail === '/message' && method === 'GET') {
      return this.transcript(response, extId, query, headers, device)
    }
    match = /^\/message\/([^/]+)$/.exec(tail)
    if (match && method === 'GET') {
      const internal = await this.source.requireInternal(extId)
      const rows = await this.rows(internal)
      const wanted = safeDecode(match[1])
      const found = rows.find((row) => row.id === wanted)
      if (!found) return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'Message not found' } }, headers)
      return this.sendJson(response, 200, { data: found }, headers)
    }
    if (tail === '/inbox' && method === 'GET') {
      return this.pendingInputs(response, extId, headers)
    }
    match = /^\/inbox\/([^/]+)$/.exec(tail)
    if (match && method === 'PATCH') {
      return this.updateInbox(request, response, extId, safeDecode(match[1]), headers)
    }
    if (match && method === 'DELETE') {
      return this.cancelInbox(response, extId, safeDecode(match[1]), headers)
    }
    if (tail === '/prompt' && method === 'POST') {
      return this.prompt(request, response, extId, headers)
    }
    if (tail === '/interrupt' && method === 'POST') {
      return this.interrupt(response, extId, headers, query.get('resume') === 'true')
    }
    if (['/background', '/command', '/agent'].includes(tail) && method === 'POST') {
      const body = await this.readJson(request)
      if (!body || typeof body !== 'object') throw new BridgeError(400, 'Invalid request')
      await action(this, tail, extId, body)
      return this.empty(response, 204, headers)
    }
    if (tail === '/view' && method === 'POST') {
      await this.source.requireInternal(extId)
      await this.readJson(request).catch(() => ({}))
      return this.empty(response, 204, headers)
    }
    if (tail === '/model' && method === 'POST') {
      return this.selectModel(request, response, extId, headers)
    }
    if (['/move', '/generate', '/revert', '/revert/stage', '/revert/commit', '/synthetic', '/shell'].includes(tail)) {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: `The phone bridge does not support ${tail} yet` } }, headers)
    }
    if (/^\/message\/[^/]+$/.test(tail) && method !== 'GET') {
      return this.sendJson(response, 405, { name: 'InvalidRequestError', data: { message: 'Method not allowed' } }, headers)
    }
    match = /^\/permission\/([^/]+)\/reply$/.exec(tail)
    if (match && method === 'POST') {
      return this.replyPermission(request, response, extId, safeDecode(match[1]), headers)
    }
    match = /^\/form\/([^/]+)\/reply$/.exec(tail)
    if (match && method === 'POST') {
      return this.replyForm(request, response, extId, safeDecode(match[1]), headers)
    }
    match = /^\/form\/([^/]+)$/.exec(tail)
    if (match && method === 'GET') {
      return this.formState(response, extId, safeDecode(match[1]), headers)
    }
    match = /^\/form\/([^/]+)$/.exec(tail)
    if (match && method === 'DELETE') {
      return this.cancelForm(request, response, extId, safeDecode(match[1]), query, headers)
    }
    if (/^\/permission\/request$/.test(tail) || /^\/inbox/.test(tail)) {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'This operation is not supported by the phone bridge yet' } }, headers)
    }
    return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'Not found' } }, headers)
  }

  async models() {
    if (this.modelCache && Date.now() - this.modelCacheAt < 30_000) return this.modelCache
    const catalog = await readModelCatalog(this.ctx)
    let selection
    try { selection = this.ctx.get?.('agentDefaultModel')?.currentSelection?.() } catch {}
    this.modelCache = {
      ...catalog,
      defaultModel: defaultModelPayload(catalog.data, selection),
    }
    this.modelCacheAt = Date.now()
    return this.modelCache
  }

  onModelsChanged(type) {
    this.modelCache = undefined
    this.modelCacheAt = 0
    this.sendEvent(type, {})
  }

  async patchSession(request, response, extId, headers) {
    const body = await this.readJson(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BridgeError(400, 'A session patch object is required', 'InvalidRequestError')
    }
    const internal = await this.source.requireInternal(extId)
    let changed = false
    if (Object.prototype.hasOwnProperty.call(body, 'archived')) {
      if (typeof body.archived !== 'boolean') {
        throw new BridgeError(400, 'archived must be true or false', 'InvalidRequestError')
      }
      const registry = this.ctx.get?.('workspaceRegistry')
      if (!registry?.archiveSession || !registry?.unarchiveSession) {
        return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'Archiving is not available in this DSH host' } }, headers)
      }
      try {
        if (body.archived) await registry.archiveSession(internal)
        else await registry.unarchiveSession(internal)
      } catch (error) {
        throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not change the session archive state', 'InvalidRequestError')
      }
      this.sendEvent(body.archived ? 'session.archived' : 'session.unarchived', { sessionID: extId })
      changed = true
    }
    if (Object.prototype.hasOwnProperty.call(body, 'title')) {
      if (typeof body.title !== 'string') {
        throw new BridgeError(400, 'title must be a string', 'InvalidRequestError')
      }
      try {
        if (body.title.trim() === '') {
          const titleService = this.ctx.get?.('sessionTitle')
          if (typeof titleService?.refresh !== 'function') {
            return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'Title generation is not available in this DSH host' } }, headers)
          }
          const agent = await this.source.getAgent(internal)
          const snapshot = await titleService.refresh(agent.session)
          const generated = typeof snapshot?.title === 'string' ? snapshot.title.trim() : ''
          if (generated === '') {
            return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'DSH could not generate a title for this session' } }, headers)
          }
          this.sendEvent('session.renamed', { sessionID: extId, title: generated })
        } else {
          await this.ctx.sessionController.rename({ sessionId: internal, title: body.title })
          this.sendEvent('session.renamed', { sessionID: extId, title: body.title })
        }
      } catch (error) {
        if (error instanceof BridgeError) throw error
        throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not rename the session', 'InvalidRequestError')
      }
      changed = true
    }
    if (Object.prototype.hasOwnProperty.call(body, 'metadata')) {
      if (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata)) {
        throw new BridgeError(400, 'metadata must be an object', 'InvalidRequestError')
      }
      const notification = body.metadata.notification
      if (notification !== undefined && (!notification || typeof notification !== 'object' || Array.isArray(notification))) {
        throw new BridgeError(400, 'metadata.notification must be an object', 'InvalidRequestError')
      }
      if (notification?.always === true) {
        try { this.push.setAlways(internal, true, notification.callbackURL) }
        catch { throw new BridgeError(400, 'Invalid notification callback URL', 'InvalidRequestError') }
      } else {
        this.push.setAlways(internal, false)
      }
      changed = true
    }
    if (!changed) {
      throw new BridgeError(400, 'A title, archived flag, or metadata is required', 'InvalidRequestError')
    }
    this.source.markDirty()
    try { await this.source.refresh(true) } catch {}
    return this.empty(response, 204, headers)
  }

  async deleteSession(response, extId, headers) {
    const internal = await this.source.requireInternal(extId)
    const registry = this.ctx.get?.('workspaceRegistry')
    if (typeof registry?.deleteSession !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'Session deletion is not available in this DSH host' } }, headers)
    }
    let deleted
    try {
      deleted = await registry.deleteSession(internal)
    } catch (error) {
      if (/already owned by an active write handle|SessionAlreadyOwned/.test(`${error?.name || ''} ${errorMessage(error)}`)) {
        throw new BridgeError(409, 'DSH cannot delete a session while it is live in this process; restart DSH and delete it before opening it', 'ConflictError')
      }
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not delete the session', 'InvalidRequestError')
    }
    const ids = Array.isArray(deleted) && deleted.length > 0 ? deleted : [internal]
    this.dropLive(internal, false)
    for (const id of ids) {
      const external = this.source.extId(id)
      this.source.forget(id)
      this.push.forgetSession(id)
      this.sendEvent('session.deleted', { sessionID: external })
    }
    try { await this.source.refresh(true) } catch {}
    return this.empty(response, 204, headers)
  }

  async forkSession(request, response, extId, headers) {
    await this.readJson(request).catch(() => ({}))
    const internal = await this.source.requireInternal(extId)
    if (typeof this.ctx.sessionController.fork !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'Session forking is not available in this DSH host' } }, headers)
    }
    let created
    try {
      created = await this.ctx.sessionController.fork({ sessionId: internal })
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not fork the session', 'InvalidRequestError')
    }
    const child = created?.sessionId
    if (!child) throw new BridgeError(500, 'DSH did not return the forked session identity', 'UnknownError')
    this.source.remember(child)
    this.source.markDirty()
    try { await this.source.refresh(true) } catch {}
    const external = this.source.extId(child)
    this.sendEvent('session.forked', { sessionID: external })
    try {
      return this.sendJson(response, 200, { data: await this.source.sessionPayload(external) }, headers)
    } catch {
      return this.sendJson(response, 200, {
        data: {
          id: external,
          projectID: projectPayload(this.source.fallbackDirectory).id,
          time: { updated: Date.now() },
          location: { directory: this.source.fallbackDirectory },
        },
      }, headers)
    }
  }

  async compactSession(response, extId, headers) {
    const internal = await this.source.requireInternal(extId)
    const compaction = this.ctx.get?.('compaction')
    if (typeof compaction?.compactNow !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'Session compaction is not available in this DSH host' } }, headers)
    }
    try {
      const agent = await this.source.getAgent(internal)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30_000)
      timer.unref?.()
      try {
        await compaction.compactNow(agent, controller.signal)
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not compact the session', 'InvalidRequestError')
    }
    this.source.markDirty()
    this.sendEvent('session.compaction.started', { sessionID: extId })
    return this.empty(response, 204, headers)
  }

  async sessionState(internal) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    timer.unref?.()
    try {
      return await this.ctx.sessionController.state({ sessionId: internal }, controller.signal)
    } finally {
      clearTimeout(timer)
    }
  }

  async pendingInputs(response, extId, headers) {
    const internal = await this.source.requireInternal(extId)
    const state = await this.sessionState(internal)
    const queue = Array.isArray(state?.queue) ? state.queue : []
    const data = queue
      .filter((item) => item && (item.placement === 'queued' || item.placement === 'steering'))
      .map((item) => queuedInputPayload(item))
    return this.sendJson(response, 200, { data }, headers)
  }

  async updateInbox(request, response, extId, inputId, headers) {
    const internal = await this.source.requireInternal(extId)
    const body = await this.readJson(request)
    if (body?.delivery !== 'steer' && body?.delivery !== 'queue') {
      throw new BridgeError(400, 'delivery must be steer or queue', 'InvalidRequestError')
    }
    if (body.delivery === 'queue') {
      const state = await this.sessionState(internal)
      const item = (Array.isArray(state?.queue) ? state.queue : []).find((entry) => String(entry.id) === String(inputId))
      if (!item) throw new BridgeError(404, 'Pending input not found', 'NotFoundError')
      if (item.placement === 'queued') return this.empty(response, 204, headers)
      throw new BridgeError(409, 'DSH cannot move a steering input back to the queue', 'ConflictError')
    }
    if (typeof this.ctx.sessionController.updateQueue !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'Queue changes are not available in this DSH host' } }, headers)
    }
    try {
      await this.ctx.sessionController.updateQueue({
        sessionId: internal,
        itemId: inputId,
        action: { kind: 'steer' },
      })
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not update the pending input', 'InvalidRequestError')
    }
    this.sendEvent('session.inbox.delivery.changed', { sessionID: extId, inboxID: inputId })
    return this.empty(response, 204, headers)
  }

  async cancelInbox(response, extId, inputId, headers) {
    const internal = await this.source.requireInternal(extId)
    if (typeof this.ctx.sessionController.updateQueue !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'Queue changes are not available in this DSH host' } }, headers)
    }
    try {
      await this.ctx.sessionController.updateQueue({
        sessionId: internal,
        itemId: inputId,
        action: { kind: 'remove' },
      })
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not cancel the pending input', 'InvalidRequestError')
    }
    this.sendEvent('session.inbox.cancelled', { sessionID: extId, inboxID: inputId })
    return this.empty(response, 204, headers)
  }

  async skills(response, query, headers) {
    const directory = query.get('location[directory]') || this.source.fallbackDirectory
    let list = []
    try {
      const service = this.ctx.get?.('skills')
      if (typeof service?.list === 'function') list = await service.list({ cwd: directory })
    } catch (error) {
      this.log('warn', `skills: ${errorMessage(error)}`)
    }
    const data = (Array.isArray(list) ? list : [])
      .filter((skill) => skill && typeof skill.name === 'string' && skill.invocation?.userInvocable !== false)
      .map((skill) => ({
        id: skill.name,
        name: skill.name,
        ...(typeof skill.description === 'string' && skill.description !== '' ? { description: skill.description } : {}),
      }))
    return this.sendJson(response, 200, { location: { directory }, data }, headers)
  }

  mcpName(integrationID) {
    return typeof integrationID === 'string' && integrationID.startsWith('mcp:') ? integrationID.slice(4) : undefined
  }

  async mcpAction(response, name, action, headers) {
    const manager = this.ctx.get?.('mcpManager')
    const method = action === 'connect' ? 'restart' : 'signOut'
    if (typeof manager?.[method] !== 'function') {
      return this.sendJson(response, 501, {
        name: 'UnsupportedError',
        data: { message: action === 'connect' ? 'MCP reconnection is unavailable in this DSH host' : 'MCP disconnect is unavailable in this DSH host' },
      }, headers)
    }
    let view
    try { view = (await manager.list() || []).find((item) => item?.name === name && item.configured !== false) } catch {}
    if (!view) {
      return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'MCP server not found' } }, headers)
    }
    if (action === 'connect') {
      if (view.status?.state === 'disabled') throw new BridgeError(400, 'Enable this MCP server in DSH Settings first', 'InvalidRequestError')
      if (view.status?.state === 'waiting-credentials') throw new BridgeError(400, 'This MCP server needs credentials in DSH Settings', 'InvalidRequestError')
    }
    try {
      await manager[method](name)
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || `Could not ${action} the MCP server`, 'InvalidRequestError')
    }
    return this.empty(response, 204, headers)
  }

  async integrationMethods(response, integrationID, headers) {
    const name = this.mcpName(integrationID)
    if (!name) return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'Integration not found' } }, headers)
    const manager = this.ctx.get?.('mcpManager')
    if (typeof manager?.startAuthorization !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'MCP sign-in is unavailable in this DSH host' } }, headers)
    }
    return this.sendJson(response, 200, { data: { methods: [{ id: 'oauth', type: 'oauth' }] } }, headers)
  }

  async startMcpOAuth(request, response, integrationID, headers) {
    const name = this.mcpName(integrationID)
    if (!name) return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'Integration not found' } }, headers)
    await this.readJson(request).catch(() => ({}))
    const manager = this.ctx.get?.('mcpManager')
    if (typeof manager?.startAuthorization !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'MCP sign-in is unavailable in this DSH host' } }, headers)
    }
    let attempt
    try {
      attempt = await manager.startAuthorization(name)
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not start MCP sign-in', 'InvalidRequestError')
    }
    const deadline = Date.now() + 5000
    while (attempt && !attempt.authorizationUrl && Date.now() < deadline && ['starting', 'waiting-browser'].includes(attempt.phase)) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      try {
        const views = await manager.list() || []
        const next = views.find((view) => view?.name === name)?.authorization
        if (next && String(next.id) === String(attempt.id)) attempt = next
      } catch {}
    }
    if (!attempt || typeof attempt.authorizationUrl !== 'string' || attempt.authorizationUrl === '') {
      throw new BridgeError(502, attempt?.lastError || 'The MCP provider did not return a sign-in URL', 'UnknownError')
    }
    return this.sendJson(response, 200, {
      data: {
        attemptID: String(attempt.id),
        url: attempt.authorizationUrl,
        instructions: typeof attempt.instructions === 'string' ? attempt.instructions : '',
        mode: 'auto',
      },
    }, headers)
  }

  async mcpOAuthStatus(response, integrationID, attemptID, headers) {
    const name = this.mcpName(integrationID)
    if (!name) return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'Integration not found' } }, headers)
    const manager = this.ctx.get?.('mcpManager')
    if (typeof manager?.list !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'MCP sign-in is unavailable in this DSH host' } }, headers)
    }
    let view
    try { view = (await manager.list() || []).find((item) => item?.name === name) } catch {}
    const attempt = view?.authorization && String(view.authorization.id) === String(attemptID) ? view.authorization : undefined
    let status = 'pending'
    let message
    if (attempt) {
      if (attempt.phase === 'authorized') status = 'complete'
      else if (attempt.phase === 'cancelled') status = 'expired'
      else if (attempt.phase === 'failed') {
        status = 'failed'
        message = typeof attempt.lastError === 'string' ? attempt.lastError : undefined
      }
    } else if (view?.status?.state === 'connected') {
      status = 'complete'
    }
    return this.sendJson(response, 200, { data: { status, ...(message ? { message } : {}) } }, headers)
  }

  async cancelMcpOAuth(response, integrationID, attemptID, headers) {
    const name = this.mcpName(integrationID)
    if (!name) return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'Integration not found' } }, headers)
    const manager = this.ctx.get?.('mcpManager')
    if (typeof manager?.cancelAuthorization !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'MCP sign-in is unavailable in this DSH host' } }, headers)
    }
    try {
      await manager.cancelAuthorization(name, attemptID)
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not cancel MCP sign-in', 'InvalidRequestError')
    }
    return this.empty(response, 204, headers)
  }

  async exportSession(response, extId, headers) {
    const internal = await this.source.requireInternal(extId)
    const payload = await this.source.sessionPayload(extId)
    let created
    if (typeof payload?.time?.created !== 'number') {
      try {
        const agent = this.ctx.agents?.get?.(internal)
        if (typeof agent?.session?.header?.createdAt === 'number') created = agent.session.header.createdAt
      } catch {}
    }
    const info = created !== undefined ? { ...payload, time: { ...payload.time, created } } : payload
    const rows = (await this.rows(internal)).slice().reverse()
    return this.sendJson(response, 200, buildSessionTransfer(info, rows), headers)
  }

  async fsList(response, query, headers) {
    const fallback = this.source.fallbackDirectory
    const requested = query.get('path') || ''
    const directory = requested
      ? (path.isAbsolute(requested) ? path.normalize(requested) : path.resolve(fallback, requested))
      : path.resolve(fallback)
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      return this.sendJson(response, 500, {
        name: 'UnknownError',
        data: { message: `Could not list ${directory}: ${errorMessage(error)}` },
      }, headers)
    }
    const data = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ path: entry.name, type: 'directory' }))
      .sort((a, b) => a.path.localeCompare(b.path))
    return this.sendJson(response, 200, { location: { directory }, data }, headers)
  }

  async jobs(response, query, headers) {
    const external = query.get('sessionID') || query.get('sessionId')
    let internal
    if (external) internal = await this.source.requireInternal(external)
    const service = this.ctx.get?.('jobs')
    if (typeof service?.list !== 'function') return this.sendJson(response, 200, { data: [] }, headers)
    let list = []
    try {
      list = service.list(internal)
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not read background jobs', 'InvalidRequestError')
    }
    const wanted = query.get('status')
    const data = []
    for (const job of Array.isArray(list) ? list : []) {
      if (wanted && job.status !== wanted) continue
      this.jobOwners.set(String(job.id), job.owner)
      const info = this.jobPayload(job, external)
      if (info) data.push(info)
    }
    return this.sendJson(response, 200, { data }, headers)
  }

  async cancelJob(response, jobId, headers) {
    const service = this.ctx.get?.('jobs')
    if (typeof service?.kill !== 'function') {
      return this.sendJson(response, 501, { name: 'UnsupportedError', data: { message: 'Background jobs are not available in this DSH host' } }, headers)
    }
    let found = false
    let owner = this.jobOwners.get(jobId)
    if (owner !== undefined) found = true
    if (!found && typeof service.get === 'function') {
      try {
        const job = service.get(jobId, owner)
        if (job) {
          found = true
          owner = job.owner
        }
      } catch {}
    }
    if (!found && typeof service.list === 'function') {
      const candidates = new Set()
      try { for (const agent of this.ctx.agents?.list?.() || []) candidates.add(agent?.id || agent?.session?.id) } catch {}
      try { for (const summary of await this.source.refresh()) candidates.add(summary.sessionId) } catch {}
      for (const candidate of candidates) {
        if (!candidate) continue
        try {
          const job = service.list(candidate).find((entry) => String(entry.id) === jobId)
          if (job) {
            found = true
            owner = job.owner
            break
          }
        } catch {}
      }
      if (!found) {
        try {
          const job = service.list().find((entry) => String(entry.id) === jobId)
          if (job) {
            found = true
            owner = job.owner
          }
        } catch {}
      }
    }
    if (!found) throw new BridgeError(404, 'Background job not found', 'NotFoundError')
    try {
      await service.kill(jobId, owner, 'Cancelled from OpenCode Mobile')
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not cancel the background job', 'InvalidRequestError')
    }
    return this.empty(response, 204, headers)
  }

  async goal(request, response, headers) {
    const body = await this.readJson(request).catch(() => ({}))
    const sessionID = body?.input?.sessionID || body?.sessionID
    if (typeof sessionID !== 'string' || sessionID === '') {
      return this.sendJson(response, 200, { output: null }, headers)
    }
    const internal = await this.source.requireInternal(sessionID)
    const service = this.ctx.get?.('goals')
    if (typeof service?.get !== 'function') return this.sendJson(response, 200, { output: null }, headers)
    let view
    try {
      view = service.get(await this.source.getAgent(internal))
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'Could not read the session goal', 'InvalidRequestError')
    }
    const goal = goalPayload(view)
    return this.sendJson(response, 200, { output: goal ? { goal } : null }, headers)
  }

  async pairNotifications(request, response, headers) {
    const body = await this.readJson(request).catch(() => ({}))
    try {
      const publicKey = await this.push.pair(body?.input)
      return this.sendJson(response, 200, { output: { publicKey } }, headers)
    } catch (error) {
      const message = errorMessage(error) || 'Invalid notification enrollment'
      return this.sendJson(response, 400, {
        _tag: 'RpcError',
        type: 'invalid',
        message,
        data: { reason: message },
      }, headers)
    }
  }

  async prompt(request, response, extId, headers) {
    const body = await this.readJson(request)
    const internal = await this.source.requireInternal(extId)
    const rawText = typeof body?.text === 'string' ? body.text : ''
    if ((Array.isArray(body?.agents) && body.agents.length > 0) || (Array.isArray(body?.skills) && body.skills.length > 0)) {
      return this.sendJson(response, 400, { name: 'InvalidRequestError', data: { message: 'Agent and skill mentions are not supported by the phone bridge yet' } }, headers)
    }
    const attachments = await this.files.parts(this.ctx, internal, body, rawText)
    const text = this.files.promptText(rawText)
    if ((text.trim() === '') && attachments.length === 0) {
      return this.sendJson(response, 400, { name: 'InvalidRequestError', data: { message: 'Prompt is empty' } }, headers)
    }
    const clientId = typeof body.id === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(body.id) ? body.id : undefined
    const requestId = REQUEST_ID_PREFIX + (clientId || randomUUID())
    const mode = body.delivery === 'queue' ? 'queue' : 'steer'
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    const content = []
    if (text.trim() !== '') content.push({ type: 'text', text })
    content.push(...attachments)
    try {
      await this.ctx.sessionController.prompt({
        requestId,
        sessionId: internal,
        mode,
        content,
      }, controller.signal)
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'DSH rejected the prompt', 'InvalidRequestError')
    } finally {
      clearTimeout(timer)
    }
    this.push.notePrompt(internal, body?.metadata?.notification)
    this.source.markDirty()
    if (mode === 'queue') {
      try {
        const state = await this.sessionState(internal)
        const item = (Array.isArray(state?.queue) ? state.queue : []).find((entry) => entry?.rpcId === requestId)
        if (item) {
          this.sendEvent('session.inbox.enqueued', {
            sessionID: extId,
            inboxID: String(item.id),
            item: { type: 'user', payload: { text } },
          })
        }
      } catch {}
    }
    return this.sendJson(response, 200, { data: { accepted: true } }, headers)
  }

  async interrupt(response, extId, headers, resume = false) {
    const internal = await this.source.requireInternal(extId)
    let interrupted = false
    try {
      const agent = this.ctx.agents.get(internal)
      if (agent && agent.status === 'running') {
        await this.ctx.sessionController.cancel({ sessionId: internal })
        interrupted = true
        if (resume && typeof this.ctx.sessionController.resumeQueue === 'function') {
          await this.ctx.sessionController.resumeQueue({ sessionId: internal })
        }
      }
    } catch (error) {
      this.log('warn', `interrupt failed: ${errorMessage(error)}`)
    }
    return this.sendJson(response, 200, { interrupted }, headers)
  }

  async selectModel(request, response, extId, headers) {
    const internal = await this.source.requireInternal(extId)
    const body = await this.readJson(request)
    const model = body?.model
    if (!model || typeof model.providerID !== 'string' || typeof model.id !== 'string') {
      return this.sendJson(response, 400, { name: 'InvalidRequestError', data: { message: 'A provider and model are required' } }, headers)
    }
    try {
      await this.ctx.sessionController.selectModel({
        sessionId: internal,
        provider: model.providerID,
        model: model.id,
        ...(typeof model.variant === 'string' && model.variant ? { reasoningEffort: model.variant } : {}),
      })
    } catch (error) {
      throw new BridgeError(remoteStatus(error), errorMessage(error) || 'DSH rejected that model', 'InvalidRequestError')
    }
    this.source.markDirty()
    this.sendEvent('session.model.selected', { sessionID: this.source.extId(internal) })
    return this.empty(response, 204, headers)
  }

  async waitForIdle(internal) {
    let agent
    try { agent = this.ctx.agents.get(internal) } catch {}
    if (!agent || agent.status !== 'running') return
    let timer
    const result = await Promise.race([
      agent.whenIdle().then(() => 'idle'),
      new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 15_000); timer.unref?.() }),
    ])
    clearTimeout(timer)
    if (result === 'timeout') {
      throw new BridgeError(503, 'The session is still running', 'SessionBusyError')
    }
  }

  // ---------------------------------------------------------------- transcript

  async rows(internal) {
    const messages = await this.source.readTranscript(internal)
    const live = this.live.get(internal)
    const rows = messages.slice()
    if (live) {
      const liveMessage = liveToMessage(live)
      if (liveMessage) rows.push(liveMessage)
    }
    return rows.reverse()
  }

  async transcript(response, extId, query, headers, device) {
    const internal = await this.source.requireInternal(extId)
    const rows = await this.rows(internal)
    const parsedLimit = Number(query.get('limit'))
    const limit = Number.isFinite(parsedLimit) ? Math.min(200, Math.max(1, Math.trunc(parsedLimit))) : 80
    let offset = 0
    const cursor = query.get('cursor')
    if (cursor) {
      try {
        const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
        if (!decoded.startsWith('offset:')) throw new Error('bad')
        offset = Number(decoded.slice('offset:'.length))
        if (!Number.isInteger(offset) || offset < 0) throw new Error('bad')
      } catch {
        return this.sendJson(response, 400, { name: 'InvalidCursorError', data: { message: 'Invalid history cursor' } }, headers)
      }
    }
    if (!cursor && device) device.session = internal
    const page = rows.slice(offset, offset + limit)
    const next = offset + page.length
    const cursorPayload = next < rows.length ? { next: Buffer.from(`offset:${next}`).toString('base64url') } : {}
    return this.sendJson(response, 200, { data: page, cursor: cursorPayload }, headers)
  }

  // ---------------------------------------------------------------- SSE and live assistant stream

  openEventStream(request, response, headers) {
    response.writeHead(200, {
      ...headers,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    response.flushHeaders?.()
    request.socket?.setNoDelay?.(true)
    request.socket?.setKeepAlive?.(true)
    const client = {
      response,
      heartbeat: setInterval(() => {
        if (!this.authorized(request)) { cleanup(); response.end(); return }
        try { response.write(': heartbeat\n\n') } catch {}
      }, HEARTBEAT_MS),
    }
    client.heartbeat.unref?.()
    this.clients.add(client)
    const cleanup = () => {
      clearInterval(client.heartbeat)
      const removed = this.clients.delete(client)
      if (removed) this.checkInteractionFallback()
    }
    request.on('close', cleanup)
    request.on('aborted', cleanup)
    response.on('close', cleanup)
    response.on('error', cleanup)
    try { response.write('data: {"type":"server.connected","data":{}}\n\n') } catch {}
  }

  sendEvent(type, data) {
    if (this.closed || this.clients.size === 0) return
    const frame = JSON.stringify(data === undefined ? { type } : { type, data })
    const line = `data: ${frame}\n\n`
    for (const client of [...this.clients]) {
      try { client.response.write(line) } catch {}
    }
  }

  // ---------------------------------------------------------------- phone-side approvals and questions

  newInteractionId(prefix) {
    return prefix + randomBytes(12).toString('hex')
  }

  localizedReason(displayReason) {
    if (!displayReason || typeof displayReason !== 'object') return undefined
    for (const key of ['zh', 'zh-CN', 'en']) {
      const value = displayReason[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    for (const value of Object.values(displayReason)) {
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return undefined
  }

  isRootAgent(agent) {
    const session = agent?.session
    if (!session?.header) return false
    return !session.header.parentSession && session.header.origin !== 'subagent'
  }

  cleanOptionLabel(label) {
    const suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
    const clean = String(label).replace(suffix, '').trim()
    return clean || String(label).trim()
  }

  buildQuestionForm(id, sessionID, questions) {
    const fields = []
    for (const item of questions) {
      const options = []
      for (const option of Array.isArray(item.options) ? item.options : []) {
        if (!option || typeof option.label !== 'string') continue
        const label = this.cleanOptionLabel(option.label)
        if (!label) continue
        const built = { value: label, label }
        if (typeof option.description === 'string' && option.description.trim() !== '') built.description = option.description
        options.push(built)
      }
      const description = [
        typeof item.question === 'string' ? item.question : '',
        typeof item.detail === 'string' && item.detail.trim() !== '' ? item.detail : '',
      ].filter(Boolean).join('\n\n')
      fields.push({
        key: String(item.id),
        type: item.multiSelect ? 'multiselect' : 'string',
        ...(typeof item.header === 'string' && item.header.trim() !== '' ? { title: item.header.trim() } : {}),
        description,
        required: false,
        custom: true,
        ...(options.length > 0 ? { options } : {}),
      })
    }
    const header = questions.map((item) => typeof item.header === 'string' ? item.header.trim() : '').find(Boolean)
    return {
      id,
      sessionID,
      title: header || 'Question',
      fields,
      metadata: { kind: 'question' },
    }
  }

  answerFromForm(entry, raw) {
    const values = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const answers = []
    for (const question of entry.questions) {
      const key = String(question.id)
      const labels = (Array.isArray(question.options) ? question.options : [])
        .filter((option) => option && typeof option.label === 'string')
        .map((option) => this.cleanOptionLabel(option.label))
      const selected = []
      const extras = []
      const value = values[key]
      if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item !== 'string') continue
          if (labels.includes(item)) {
            if (!selected.includes(item)) selected.push(item)
          } else if (item.trim() !== '') {
            extras.push(item)
          }
        }
      } else if (typeof value === 'string') {
        if (labels.includes(value)) selected.push(value)
        else if (value.trim() !== '') extras.push(value)
      } else if (typeof value === 'number' || typeof value === 'boolean') {
        extras.push(String(value))
      }
      const answer = { id: question.id, selected }
      if (extras.length > 0) answer.custom = extras.join(', ')
      answers.push(answer)
    }
    return { answers }
  }

  pendingPermissions() {
    return [...this.interactions.values()]
      .filter((entry) => entry.kind === 'permission' && entry.state === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((entry) => entry.permission)
  }

  pendingForms() {
    return [...this.interactions.values()]
      .filter((entry) => entry.kind === 'form' && entry.state === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((entry) => entry.formRequest)
  }

  registerInteraction({ id, kind, internal, sessionID, signal, next, permission, formRequest, questions }) {
    const entry = {
      id, kind, internal, sessionID, signal, next,
      state: 'pending',
      createdAt: Date.now(),
      permission,
      formRequest,
      questions,
      rawAnswer: undefined,
      message: undefined,
    }
    entry.promise = new Promise((resolve, reject) => {
      entry.resolve = resolve
      entry.reject = reject
    })
    entry.cleanup = () => {
      if (entry.abortHandler && signal) {
        try { signal.removeEventListener('abort', entry.abortHandler) } catch {}
      }
      entry.abortHandler = undefined
    }
    entry.complete = (result, state, eventType, eventData) => {
      if (entry.state !== 'pending') return false
      entry.state = state
      entry.cleanup()
      const timer = setTimeout(() => {
        if (this.interactions.get(id) === entry) this.interactions.delete(id)
      }, 5 * 60_000)
      timer.unref?.()
      if (eventType) this.sendEvent(eventType, eventData)
      entry.resolve(result)
      return true
    }
    entry.delegate = () => {
      if (entry.state !== 'pending') return
      entry.state = 'delegated'
      entry.cleanup()
      this.interactions.delete(id)
      Promise.resolve().then(() => next()).then(entry.resolve, entry.reject)
    }
    entry.abortHandler = () => {
      if (entry.state !== 'pending') return
      if (kind === 'permission') {
        entry.complete('cancelled', 'cancelled', 'permission.replied', { sessionID, requestID: id })
      } else {
        entry.rawAnswer = undefined
        entry.message = 'The request was cancelled'
        entry.complete(this.answerFromForm(entry, {}), 'cancelled', 'form.cancelled', { sessionID, formID: id })
      }
    }
    this.interactions.set(id, entry)
    if (signal) {
      if (signal.aborted) queueMicrotask(entry.abortHandler)
      else signal.addEventListener('abort', entry.abortHandler, { once: true })
    }
    return entry
  }

  checkInteractionFallback() {
    if (this.clients.size > 0) return
    for (const entry of [...this.interactions.values()]) {
      if (entry.state !== 'pending') continue
      try { entry.delegate() } catch (error) { this.log('warn', `interaction fallback: ${errorMessage(error)}`) }
    }
  }

  async handleApprovalRequest(request, next) {
    const agent = request?.agent
    if (!this.isRootAgent(agent) || this.clients.size === 0) return next()
    const internal = agent.id
    const external = this.source.extId(internal)
    this.source.remember(internal)
    let source
    try {
      if (request.callId) source = await this.source.toolCallSource(internal, request.callId)
    } catch {}
    if (this.clients.size === 0) return next()
    if (request.signal?.aborted) return 'cancelled'
    const id = this.newInteractionId('per_')
    const reason = this.localizedReason(request.displayReason)
      || (typeof request.reason === 'string' && request.reason.trim() !== '' ? request.reason.trim() : undefined)
      || `${request.toolName || 'tool'} requires approval`
    const permission = {
      id,
      sessionID: external,
      action: request.toolName || 'tool',
      resources: [reason],
      ...(source ? { source } : {}),
    }
    const entry = this.registerInteraction({
      id, kind: 'permission', internal, sessionID: external, signal: request.signal, next, permission,
    })
    this.sendEvent('permission.asked', { sessionID: external, requestID: id })
    return entry.promise
  }

  handleQuestionRequest(request, next) {
    const agent = request?.agent
    if (!this.isRootAgent(agent) || this.clients.size === 0) return next()
    const questions = (Array.isArray(request.questions) ? request.questions : [])
      .filter((item) => item && typeof item.question === 'string')
      .map((item, index) => ({ ...item, id: String(item.id ?? `q${index}`) }))
    if (questions.length === 0) return next()
    const internal = agent.id
    const external = this.source.extId(internal)
    this.source.remember(internal)
    const id = this.newInteractionId('frm_')
    const formRequest = this.buildQuestionForm(id, external, questions)
    const entry = this.registerInteraction({
      id, kind: 'form', internal, sessionID: external, signal: request.signal, next, formRequest, questions,
    })
    this.sendEvent('form.created', { sessionID: external, formID: id, form: { sessionID: external } })
    return entry.promise
  }

  async replyPermission(request, response, extId, requestId, headers) {
    const body = await this.readJson(request)
    const entry = this.interactions.get(requestId)
    if (!entry || entry.kind !== 'permission' || entry.sessionID !== extId || entry.state !== 'pending') {
      return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'No pending permission request' } }, headers)
    }
    const decision = body?.decision
    let outcome
    if (decision === 'reject') outcome = 'rejected'
    else if (decision === 'once' || decision === 'always') outcome = 'allowed-once'
    else return this.sendJson(response, 400, { name: 'InvalidRequestError', data: { message: 'Unknown permission decision' } }, headers)
    entry.complete(outcome, 'answered', 'permission.replied', { sessionID: extId, requestID: requestId })
    return this.empty(response, 204, headers)
  }

  async replyForm(request, response, extId, formId, headers) {
    const body = await this.readJson(request)
    const entry = this.interactions.get(formId)
    if (!entry || entry.kind !== 'form' || entry.sessionID !== extId) {
      return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'No pending form request' } }, headers)
    }
    if (entry.state !== 'pending') {
      return this.sendJson(response, 409, { name: 'ConflictError', data: { message: 'The request is no longer pending' } }, headers)
    }
    if (!body || typeof body.answer !== 'object' || body.answer === null || Array.isArray(body.answer)) {
      return this.sendJson(response, 400, { name: 'InvalidRequestError', data: { message: 'A form answer object is required' } }, headers)
    }
    entry.rawAnswer = body.answer
    const answer = this.answerFromForm(entry, body.answer)
    entry.complete(answer, 'answered', 'form.replied', { sessionID: extId, formID: formId })
    return this.empty(response, 204, headers)
  }

  formState(response, extId, formId, headers) {
    const entry = this.interactions.get(formId)
    if (!entry || entry.kind !== 'form' || entry.sessionID !== extId || !['pending', 'answered', 'cancelled'].includes(entry.state)) {
      return this.sendJson(response, 404, { name: 'NotFoundError', data: { message: 'No pending form request' } }, headers)
    }
    const state = { status: entry.state }
    if (entry.state === 'answered') state.answer = entry.rawAnswer || {}
    if (typeof entry.message === 'string' && entry.message !== '') state.message = entry.message
    return this.sendJson(response, 200, { data: { state } }, headers)
  }

  cancelForm(request, response, extId, formId, query, headers) {
    const entry = this.interactions.get(formId)
    if (!entry || entry.kind !== 'form' || entry.sessionID !== extId) {
      return this.empty(response, 204, headers)
    }
    if (entry.state === 'answered') {
      return this.sendJson(response, 409, { name: 'ConflictError', data: { message: 'The request was already answered' } }, headers)
    }
    if (entry.state !== 'pending') return this.empty(response, 204, headers)
    const message = query.get('message') || undefined
    entry.rawAnswer = undefined
    entry.message = typeof message === 'string' && message !== '' ? message : 'Dismissed on phone'
    entry.complete(this.answerFromForm(entry, {}), 'cancelled', 'form.cancelled', { sessionID: extId, formID: formId })
    return this.empty(response, 204, headers)
  }

  scheduleInvalidation(internal, immediate = false) {
    if (this.closed || this.clients.size === 0) return
    if (immediate) {
      const existing = this.pendingInvalidations.get(internal)
      if (existing) clearTimeout(existing)
      this.pendingInvalidations.delete(internal)
      this.sendEvent('session.message.content.updated', { sessionID: this.source.extId(internal) })
      return
    }
    if (this.pendingInvalidations.has(internal)) return
    const timer = setTimeout(() => {
      this.pendingInvalidations.delete(internal)
      this.sendEvent('session.message.content.updated', { sessionID: this.source.extId(internal) })
    }, 60)
    timer.unref?.()
    this.pendingInvalidations.set(internal, timer)
  }

  onAgentStatus(payload) {
    const agent = payload?.agent
    const status = payload?.status
    const session = agent?.session
    if (!session || session.header?.parentSession) return
    const internal = session.id
    this.source.remember(internal)
    this.source.markDirty()
    if (status === 'running') {
      this.source.invalidateTranscript(internal)
      this.sendEvent('session.execution.started', { sessionID: this.source.extId(internal) })
      return
    }
    this.dropLive(internal, true)
    const kind = this.lastTurn.get(internal) || 'completed'
    this.lastTurn.delete(internal)
    const type = kind === 'error' ? 'session.execution.failed' : (kind === 'aborted' || kind === 'interrupted') ? 'session.execution.interrupted' : 'session.execution.succeeded'
    this.sendEvent(type, { sessionID: this.source.extId(internal) })
    const pushStatus = kind === 'error' ? 'failed' : (kind === 'aborted' || kind === 'interrupted') ? 'interrupted' : 'succeeded'
    void this.push.finish(internal, pushStatus, (id) => this.sessionTitle(id), this.source.extId(internal))
      .catch(() => this.log('warn', 'notification dispatch failed'))
    this.scheduleInvalidation(internal, true)
  }

  async sessionTitle(internal) {
    try {
      const agent = this.ctx.agents?.get?.(internal)
      if (agent?.session) {
        const snapshot = this.ctx.get?.('sessionTitle')?.get?.(agent.session)
        if (typeof snapshot?.title === 'string' && snapshot.title.trim() !== '') return snapshot.title.trim()
      }
    } catch {}
    try {
      const rows = await this.source.refresh()
      const summary = rows.find((row) => String(row.sessionId) === String(internal))
      return summary ? this.source.titleOfSummary(summary) : undefined
    } catch {
      return undefined
    }
  }

  onSessionEvent(session, event) {
    if (!session || !event || session.header?.parentSession) return
    const internal = session.id
    this.source.remember(internal)
    this.source.markDirty()
    this.source.invalidateTranscript(internal)
    if (event.type === 'session/title' && typeof event.data?.title === 'string') {
      this.sendEvent('session.renamed', { sessionID: this.source.extId(internal), title: event.data.title })
    }
    if (event.type === 'user/message') this.push.noteInput(internal)
    if (event.type === 'turn/end') {
      this.lastTurn.set(internal, event.data?.reason?.kind || 'completed')
    }
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      this.dropLive(internal, false)
    }
    if (INVALIDATE_TYPES.has(event.type)) this.scheduleInvalidation(internal)
  }

  onAssistantStream(payload) {
    const agent = payload?.agent
    const frame = payload?.frame
    const session = agent?.session
    if (!session || !frame || session.header?.parentSession) return
    const internal = session.id
    const sessionID = this.source.extId(internal)
    this.source.remember(internal)
    if (frame.type === 'start') {
      this.dropLive(internal, false)
      const messageId = `msg_live_${String(frame.attemptId || randomUUID()).replace(/[^A-Za-z0-9_-]/g, '_')}`
      let model
      try { model = modelRef(agent.model?.current?.()) } catch {}
      if (!model) model = modelRef(this.source.defaultSelection())
      const live = {
        internal,
        sessionID,
        attemptId: frame.attemptId,
        messageId,
        startedAt: Date.now(),
        parts: [],
        byIndex: new Map(),
        textCount: 0,
        reasoningCount: 0,
        tokens: undefined,
        model,
      }
      this.live.set(internal, live)
      this.sendEvent('session.step.started', { sessionID, assistantMessageID: messageId })
      return
    }
    const live = this.live.get(internal)
    if (!live || live.attemptId !== frame.attemptId) return
    if (frame.type === 'chunk') {
      this.onAssistantChunk(live, frame.chunk)
      return
    }
    if (frame.type === 'end') {
      this.dropLive(internal, true)
      this.source.invalidateTranscript(internal)
      this.scheduleInvalidation(internal, true)
    }
  }

  onAssistantChunk(live, chunk) {
    if (!chunk || typeof chunk !== 'object') return
    const base = { sessionID: live.sessionID, assistantMessageID: live.messageId }
    const ensureText = (index, kind) => {
      let part = live.byIndex.get(index)
      if (part && part.kind === kind) return part
      if (part) return part
      part = {
        kind,
        index,
        ordinal: kind === 'text' ? live.textCount++ : live.reasoningCount++,
        text: '',
        started: false,
        ended: false,
      }
      live.byIndex.set(index, part)
      live.parts.push(part)
      if (!part.started) {
        part.started = true
        this.sendEvent(kind === 'text' ? 'session.text.started' : 'session.reasoning.started', { ...base, ordinal: part.ordinal })
      }
      return part
    }
    const ensureTool = (index) => {
      let part = live.byIndex.get(index)
      if (part && part.kind === 'tool') return part
      if (part) return part
      part = { kind: 'tool', index, id: '', name: 'tool', arguments: '', started: false, ended: false }
      live.byIndex.set(index, part)
      live.parts.push(part)
      return part
    }
    if (chunk.type === 'block-start') {
      if (chunk.blockType === 'text') ensureText(chunk.index, 'text')
      else if (chunk.blockType === 'reasoning') ensureText(chunk.index, 'reasoning')
      else if (chunk.blockType === 'tool-call') ensureTool(chunk.index)
      return
    }
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      const kind = chunk.type === 'text-delta' ? 'text' : 'reasoning'
      const part = ensureText(chunk.index, kind)
      if (part.kind !== kind || typeof chunk.text !== 'string' || chunk.text === '') return
      part.text += chunk.text
      this.sendEvent(kind === 'text' ? 'session.text.delta' : 'session.reasoning.delta', {
        ...base,
        ordinal: part.ordinal,
        delta: chunk.text,
      })
      return
    }
    if (chunk.type === 'tool-call-delta') {
      const part = ensureTool(chunk.index)
      if (part.kind !== 'tool') return
      if (typeof chunk.id === 'string' && chunk.id && !part.id) part.id = chunk.id
      if (typeof chunk.name === 'string' && chunk.name && chunk.name !== part.name) {
        part.name = chunk.name
        if (part.started) this.sendEvent('session.tool.input.started', { ...base, id: part.id, name: part.name })
      }
      if (!part.started && part.id) {
        part.started = true
        this.sendEvent('session.tool.input.started', { ...base, id: part.id, name: part.name })
      }
      if (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta !== '' && part.id) {
        part.arguments += chunk.argumentsDelta
        this.sendEvent('session.tool.input.delta', { ...base, id: part.id, delta: chunk.argumentsDelta })
      }
      return
    }
    if (chunk.type === 'block-end') {
      const block = chunk.block
      if (!block || typeof block !== 'object') return
      if (block.type === 'text' || block.type === 'reasoning') {
        const part = ensureText(chunk.index, block.type)
        if (part.kind !== block.type) return
        if (typeof block.text === 'string') part.text = block.text
        if (!part.ended) {
          part.ended = true
          this.sendEvent(block.type === 'text' ? 'session.text.ended' : 'session.reasoning.ended', {
            ...base,
            ordinal: part.ordinal,
            text: part.text,
          })
        }
      } else if (block.type === 'tool-call') {
        const part = ensureTool(chunk.index)
        if (part.kind !== 'tool') return
        if (typeof block.id === 'string' && block.id) part.id = block.id
        if (typeof block.name === 'string' && block.name) part.name = block.name
        if (typeof block.arguments === 'string' && !part.arguments) part.arguments = block.arguments
        if (!part.started && part.id) {
          part.started = true
          this.sendEvent('session.tool.input.started', { ...base, id: part.id, name: part.name })
        }
        if (!part.ended && part.id) {
          part.ended = true
          this.sendEvent('session.tool.input.ended', { ...base, id: part.id, text: part.arguments })
          let input = {}
          try {
            const parsed = JSON.parse(part.arguments || '{}')
            input = parsed && typeof parsed === 'object' ? parsed : { value: parsed }
          } catch {
            input = { raw: part.arguments || '' }
          }
          this.sendEvent('session.tool.called', { ...base, id: part.id, name: part.name, input })
        }
      }
      return
    }
    if (chunk.type === 'usage' && chunk.usage) {
      const input = Number(chunk.usage.inputTokens) || 0
      const output = Number(chunk.usage.outputTokens) || 0
      const reasoning = Number(chunk.usage.reasoningTokens) || 0
      const read = Number(chunk.usage.cacheReadTokens) || 0
      const write = Number(chunk.usage.cacheWriteTokens) || 0
      live.tokens = { input, output, reasoning, cache: { read, write } }
    }
  }

  dropLive(internal, finalize) {
    const live = this.live.get(internal)
    if (!live) return
    this.live.delete(internal)
    if (!finalize) return
    const base = { sessionID: live.sessionID, assistantMessageID: live.messageId }
    for (const part of live.parts) {
      if (part.kind === 'text' && part.started && !part.ended) {
        part.ended = true
        this.sendEvent('session.text.ended', { ...base, ordinal: part.ordinal, text: part.text })
      } else if (part.kind === 'reasoning' && part.started && !part.ended) {
        part.ended = true
        this.sendEvent('session.reasoning.ended', { ...base, ordinal: part.ordinal, text: part.text })
      } else if (part.kind === 'tool' && part.started && !part.ended && part.id) {
        part.ended = true
        this.sendEvent('session.tool.input.ended', { ...base, id: part.id, text: part.arguments })
      }
    }
    this.sendEvent('session.step.ended', base)
  }
}

function safeDecode(value) {
  try { return decodeURIComponent(value) } catch { return value }
}
