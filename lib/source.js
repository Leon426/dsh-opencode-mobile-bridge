import { extSessionId, modelRef, projectPayload, buildTranscript } from './wire.js'

export class BridgeError extends Error {
  constructor(status, message, name = 'RequestError') {
    super(message)
    this.name = 'BridgeError'
    this.status = status
    this.wireName = name
  }
}

function validNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * The DSH Host is the source of truth. This adapter never owns a parallel
 * transcript: it reads the live Session (resuming it on first open) and maps
 * the public sessionController / agents APIs into the small vocabulary the
 * phone needs.
 */
export class SessionSource {
  constructor(ctx) {
    this.ctx = ctx
    this.summaries = []
    this.refreshAt = 0
    this.refreshing = undefined
    this.extToInternal = new Map()
    this.createdByBridge = new Set()
    this.transcriptCache = new Map()
  }

  get fallbackDirectory() {
    try {
      const working = this.ctx.get?.('workingDirectory')
      if (working && typeof working.defaultDirectory === 'string' && working.defaultDirectory) {
        return working.defaultDirectory
      }
    } catch {}
    return process.cwd()
  }

  extId(internalId) {
    return extSessionId(internalId)
  }

  remember(internalId) {
    if (!internalId) return
    this.extToInternal.set(this.extId(internalId), internalId)
  }

  markDirty() {
    this.refreshAt = 0
  }

  archivedIds() {
    try {
      const registry = this.ctx.get?.('workspaceRegistry')
      const ids = registry?.archivedSessionIds
      return new Set(Array.isArray(ids) ? ids.map(String) : [])
    } catch {
      return new Set()
    }
  }

  isArchived(internalId) {
    return this.archivedIds().has(String(internalId))
  }

  rememberCreated(internalId) {
    if (!internalId) return
    this.createdByBridge.add(internalId)
    this.remember(internalId)
    this.markDirty()
  }

  forget(internalId) {
    this.extToInternal.delete(this.extId(internalId))
    this.createdByBridge.delete(internalId)
    this.transcriptCache.delete(internalId)
    this.markDirty()
  }

  async refresh(force = false) {
    if (!force && this.refreshAt !== 0 && Date.now() - this.refreshAt < 400) return this.summaries
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 12_000)
      try {
        const result = await this.ctx.sessionController.list({}, controller.signal)
        this.summaries = Array.isArray(result?.items) ? result.items : []
        for (const summary of this.summaries) this.remember(summary.sessionId)
        this.refreshAt = Date.now()
        return this.summaries
      } catch (error) {
        throw new BridgeError(503, `Could not read DSH sessions: ${error?.message || String(error)}`, 'ServiceUnavailableError')
      } finally {
        clearTimeout(timer)
        this.refreshing = undefined
      }
    })()
    return this.refreshing
  }

  async resolveInternal(extId) {
    if (typeof extId !== 'string' || !extId.startsWith('ses_')) return undefined
    const remembered = this.extToInternal.get(extId)
    if (remembered) return remembered
    await this.refresh()
    return this.extToInternal.get(extId)
  }

  async requireInternal(extId) {
    const internal = await this.resolveInternal(extId)
    if (!internal) throw new BridgeError(404, 'Session not found', 'NotFoundError')
    return internal
  }

  selectionOfSummary(summary) {
    const values = summary?.projections?.values
    return values?.modelSelection?.next || values?.modelSelection?.lastUsed || this.defaultSelection()
  }

  defaultSelection() {
    try {
      return this.ctx.get?.('agentDefaultModel')?.currentSelection?.()
    } catch {}
    return undefined
  }

  titleOfSummary(summary) {
    const title = summary?.projections?.values?.title
    return typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined
  }

  cwdOfSummary(summary) {
    return typeof summary?.cwd === 'string' && summary.cwd ? summary.cwd : this.fallbackDirectory
  }

  payloadFromSummary(summary, archived = this.isArchived(summary.sessionId)) {
    const cwd = this.cwdOfSummary(summary)
    const updated = validNumber(summary.updatedAt) ? summary.updatedAt : Date.now()
    const payload = {
      id: this.extId(summary.sessionId),
      projectID: projectPayload(cwd).id,
      time: { updated, ...(archived ? { archived: updated } : {}) },
      location: { directory: cwd },
    }
    const title = this.titleOfSummary(summary)
    if (title) payload.title = title
    let live
    try { live = this.ctx.agents?.get?.(summary.sessionId) } catch {}
    const preset = live && this.ctx.get?.('agentPresets')?.presetForSession?.(live.session)
    if (preset) payload.agent = preset
    const ref = modelRef(live?.model?.current?.() || this.selectionOfSummary(summary))
    if (ref) payload.model = ref
    const metadata = this.notificationMetadataFor?.(summary.sessionId)
    if (metadata) payload.metadata = metadata
    if (summary.parentSessionId && typeof summary.parentSessionId === 'string') {
      payload.parentID = this.extId(summary.parentSessionId)
    }
    return payload
  }

  payloadFromAgent(agent, archived = this.isArchived(agent.session.header.id)) {
    const session = agent.session
    const header = session.header
    const cwd = typeof header.cwd === 'string' && header.cwd ? header.cwd : this.fallbackDirectory
    const events = session.snapshotEvents?.() || []
    const updatedAt = events.length > 0 && validNumber(events[events.length - 1].time)
      ? events[events.length - 1].time
      : (validNumber(header.createdAt) ? header.createdAt : Date.now())
    let title
    try {
      const snapshot = this.ctx.get?.('sessionTitle')?.get?.(session)
      if (snapshot && typeof snapshot.title === 'string' && snapshot.title.trim() !== '') title = snapshot.title.trim()
    } catch {}
    let selection
    try {
      selection = agent.model?.current?.()
    } catch {}
    const payload = {
      id: this.extId(session.id),
      projectID: projectPayload(cwd).id,
      time: { updated: updatedAt, ...(archived ? { archived: updatedAt } : {}) },
      location: { directory: cwd },
    }
    if (title) payload.title = title
    const ref = modelRef(selection || this.defaultSelection())
    if (ref) payload.model = ref
    const preset = this.ctx.get?.('agentPresets')?.presetForSession?.(session)
    if (preset) payload.agent = preset
    const metadata = this.notificationMetadataFor?.(session.id)
    if (metadata) payload.metadata = metadata
    if (header.parentSession) payload.parentID = this.extId(header.parentSession)
    return payload
  }

  async projects() {
    const summaries = await this.refresh()
    const map = new Map()
    const add = (cwd) => {
      if (typeof cwd !== 'string' || cwd === '') return
      const project = projectPayload(cwd)
      if (!map.has(project.id)) map.set(project.id, project)
    }
    for (const summary of summaries) {
      if (summary.parentSessionId) continue
      if (this.isArchived(summary.sessionId)) continue
      if (summary.blank && !this.createdByBridge.has(summary.sessionId)) continue
      add(this.cwdOfSummary(summary))
    }
    for (const agent of this.ctx.agents?.list?.() || []) {
      const header = agent.session?.header
      if (!header?.parentSession) add(header?.cwd || this.fallbackDirectory)
    }
    // The host's default directory is not necessarily a user workspace. Only
    // expose it when there is no real project yet, so a brand-new profile can
    // still create its first session.
    if (map.size === 0) add(this.fallbackDirectory)
    return [...map.values()]
  }

  async listRoots({ search = '', archived = '', limit = 50, cursor = null, parentID = null } = {}) {
    if (parentID !== null && parentID !== undefined && parentID !== '' && parentID !== 'null') {
      return { data: [], cursor: {} }
    }
    const summaries = await this.refresh()
    const max = Math.min(100, Math.max(1, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 50))
    let offset = 0
    let needle = typeof search === 'string' ? search.trim().toLowerCase() : ''
    let wantsArchived = archived === 'true' || archived === '1'
    if (cursor) {
      try {
        const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
        if (decoded.startsWith('{')) {
          const parsed = JSON.parse(decoded)
          if (!Number.isInteger(parsed?.offset) || parsed.offset < 0) throw new Error('bad cursor')
          offset = parsed.offset
          if (typeof parsed.search === 'string') needle = parsed.search.trim().toLowerCase()
          if (typeof parsed.archived === 'boolean') wantsArchived = parsed.archived
        } else if (decoded.startsWith('offset:')) {
          offset = Number(decoded.slice('offset:'.length))
          if (!Number.isInteger(offset) || offset < 0) throw new Error('bad cursor')
        } else {
          throw new Error('bad cursor')
        }
      } catch {
        throw new BridgeError(400, 'Invalid session cursor', 'InvalidRequestError')
      }
    }
    const archivedIds = this.archivedIds()
    let rows = summaries
      .filter((summary) => !summary.parentSessionId)
      .filter((summary) => !summary.blank || this.createdByBridge.has(summary.sessionId))
      .filter((summary) => archivedIds.has(String(summary.sessionId)) === wantsArchived)
    if (needle) {
      rows = rows.filter((summary) => (this.titleOfSummary(summary) || '').toLowerCase().includes(needle))
    }
    rows = rows.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    const page = rows.slice(offset, offset + max)
    const nextOffset = offset + page.length
    const result = { data: page.map((summary) => this.payloadFromSummary(summary, wantsArchived)), cursor: {} }
    if (nextOffset < rows.length) {
      result.cursor = { next: Buffer.from(JSON.stringify({ offset: nextOffset, search: needle, archived: wantsArchived })).toString('base64url') }
    }
    return result
  }

  async getAgent(internalId) {
    let agent
    try {
      agent = this.ctx.agents.get(internalId)
    } catch {}
    if (agent) return agent
    let result
    try {
      result = await this.ctx.sessionController.resolveAgent(internalId)
    } catch (error) {
      throw new BridgeError(404, error?.message || 'Session not found', 'NotFoundError')
    }
    if (result?.agent) return result.agent
    const message = result?.error?.message || result?.error?.data?.message || 'Session not found'
    throw new BridgeError(404, message, 'NotFoundError')
  }

  async sessionPayload(extId) {
    const internal = await this.requireInternal(extId)
    const summaries = await this.refresh()
    const summary = summaries.find((item) => item.sessionId === internal)
    if (summary) return this.payloadFromSummary(summary)
    return this.payloadFromAgent(await this.getAgent(internal))
  }

  /** Chronological OpenCode messages for a Session. */
  async readTranscript(internalId) {
    const agent = await this.getAgent(internalId)
    const session = agent.session
    const seq = Number(session.seq)
    const cached = this.transcriptCache.get(internalId)
    if (cached && cached.session === session && cached.seq === seq) return cached.messages
    const messages = await buildTranscript(session.deriveMessages(), session.snapshotEvents(), this.ctx.get?.('attachments'))
    this.transcriptCache.set(internalId, { session, seq, messages, at: Date.now() })
    if (this.transcriptCache.size > 64) {
      const oldest = [...this.transcriptCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 16)
      for (const [key] of oldest) this.transcriptCache.delete(key)
    }
    return messages
  }

  /** The assistant message and tool-call id a pending approval belongs to. */
  async toolCallSource(internalId, callId) {
    if (!callId) return undefined
    try {
      const agent = await this.getAgent(internalId)
      for (const message of agent.session.deriveMessages()) {
        if (message?.role !== 'assistant') continue
        for (const block of message.content || []) {
          if (block?.type === 'tool-call' && String(block.id) === String(callId)) {
            return { messageID: message.id, id: callId }
          }
        }
      }
    } catch {}
    return undefined
  }

  invalidateTranscript(internalId) {
    this.transcriptCache.delete(internalId)
  }
}
