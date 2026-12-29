import path from 'node:path'
import { BridgeError } from './source.js'

function unavailable(message) { throw new BridgeError(501, message) }

function live(bridge, directory) {
  return [...(bridge.ctx.agents?.list?.() || [])].filter(agent => {
    const session = agent.session
    return session?.id && session.header?.cwd && !session.header.parentSession &&
      path.relative(session.header.cwd, directory) === ''
  })
}

export async function catalog(bridge, kind, directory) {
  const location = { directory }
  if (kind === 'agent') {
    const presets = await bridge.ctx.get?.('agentPresets')?.list?.() || []
    return { location, data: presets.filter(p => !p.broken).map(p => ({
      id: p.id, name: p.name || p.id, description: p.description, mode: 'primary', hidden: false,
    })) }
  }
  const agent = live(bridge, directory)[0]
  const commands = agent ? await bridge.ctx.get?.('commands')?.list?.(agent) : []
  return { location, data: (commands || []).map(({ name, description }) => ({ name, description })) }
}

export async function action(bridge, tail, extId, body) {
  const internal = await bridge.source.requireInternal(extId)
  const { ctx } = bridge
  if (tail === '/background') {
    const jobs = ctx.get?.('jobs')
    if (!jobs?.detach) unavailable('DSH does not support detaching jobs')
    const attached = jobs.list(internal).filter(job => job.owner === internal && ['bash', 'pwsh'].includes(job.kind) && job.attached && job.status === 'running')
    if (!attached.length) unavailable('No attached shell job')
    for (const job of attached) await jobs.detach(job.id, internal)
    return
  }
  const agent = await bridge.source.getAgent(internal)
  if (tail === '/agent') {
    const service = ctx.get?.('agentPresets')
    if (!service?.select) unavailable('Agent presets unavailable')
    const presets = await service.list()
    const preset = presets.find(p => p.id === body.agent && !p.broken)
    if (!preset) throw new BridgeError(400, 'Unknown or unavailable preset')
    const selected = await service.select(agent, preset.id)
    bridge.sendEvent('session.agent.selected', { sessionID: extId, agent: selected })
  } else {
    const service = ctx.get?.('commands')
    if (!service?.execute) unavailable('DSH commands unavailable')
    if (body.agents?.length || body.skills?.length) unavailable('Command mentions unsupported')
    if (body.delivery === 'queue' && agent.status === 'running') unavailable('Cannot queue a command during a turn')
    if (typeof body.name !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(body.name) ||
        (body.text != null && typeof body.text !== 'string')) throw new BridgeError(400, 'Invalid command')
    const descriptor = service.list(agent).find(c => c.name === body.name)
    if (!descriptor) throw new BridgeError(404, 'Unknown command')
    if (!descriptor.input?.attachments && (body.files?.length || body.metadata?.attachments?.length)) {
      throw new BridgeError(400, 'Command does not accept files')
    }
    const files = await bridge.files.parts(ctx, internal, body, '')
    const line = '/' + body.name + (body.text ? ' ' + body.text : '')
    const run = await service.execute(agent, line, files, AbortSignal.timeout(30000))
    if (!run) throw new BridgeError(404, 'Command unavailable')
    if (run.result?.kind !== 'success') throw new BridgeError(422, run.result?.text || 'Command failed')
  }
  bridge.source.invalidateTranscript(internal)
  bridge.source.markDirty()
}

function shellInfo(bridge, job) {
  return {
    id: job.id, command: job.label, metadata: { sessionID: bridge.source.extId(job.owner) },
    status: ({ running: 'running', stopping: 'running', killed: 'killed' })[job.status] || 'exited',
    exit: job.exitCode, time: { started: job.startedAt, completed: job.finishedAt },
  }
}

function number(query, key, fallback) {
  const value = Number(query.get(key) ?? fallback)
  if (!Number.isSafeInteger(value) || value < 0) throw new BridgeError(400, 'Invalid shell page')
  return value
}

// DSH returns whole overlapping chunks. Mobile cursors count UTF-8 bytes.
function page(read, from, limit) {
  const size = read.next
  let cursor = Math.min(from, size)
  let output = ''
  for (const chunk of read.chunks) {
    const bytes = Buffer.from(chunk.text)
    let start = Math.max(0, cursor - chunk.at)
    while ((bytes[start] & 192) === 128) start++
    if (start >= bytes.length) continue
    let end = Math.min(start + limit, bytes.length)
    while ((bytes[end] & 192) === 128) end--
    if (end === start && !output) {
      end++
      while ((bytes[end] & 192) === 128) end++
    }
    output += bytes.toString('utf8', start, end)
    cursor = chunk.at + end
    limit -= end - start
    if (end < bytes.length || limit <= 0) return { output, cursor, size }
  }
  return { output, cursor: size, size }
}

export async function shell(bridge, directory, id, output, method, query) {
  const jobs = bridge.ctx.get?.('jobs')
  const list = []
  if (jobs) for (const agent of live(bridge, directory)) {
    const owner = agent.session.id
    for (const job of jobs.list(owner)) {
      if (job.owner === owner && ['bash', 'pwsh'].includes(job.kind)) list.push(job)
    }
  }
  const location = { directory }
  if (!id) return { location, data: list.map(job => shellInfo(bridge, job)) }
  const job = list.find(entry => entry.id === id)
  if (!job) throw new BridgeError(404, 'Shell not found')
  if (method === 'DELETE') {
    if (await jobs.kill(id, job.owner, 'Cancelled from OpenCode Mobile') === 'already-finished') {
      throw new BridgeError(409, 'Shell has finished')
    }
    return
  }
  if (!output) return { location, data: shellInfo(bridge, job) }
  const cursor = number(query, 'cursor', 0)
  const limit = Math.min(1048576, number(query, 'limit', 65536))
  if (!limit) throw new BridgeError(400, 'Expected positive limit')
  return { location, data: page(jobs.readAt(id, cursor, job.owner), cursor, limit) }
}
