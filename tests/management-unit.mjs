import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { OpenCodeBridge } from '../lib/bridge.js'
import { extSessionId } from '../lib/wire.js'

const ext = (id) => extSessionId(id)
const extA = ext('ses_a')
const extD = ext('ses_d')

function makeReq(body) {
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body))
  return {
    async *[Symbol.asyncIterator]() {
      if (bytes) yield bytes
    },
  }
}

function makeRes() {
  return {
    headersSent: false,
    statusCode: 0,
    body: '',
    headers: undefined,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; this.headersSent = true },
    end(chunk = '') { if (chunk) this.body += String(chunk) },
  }
}

const calls = []
const summaries = [
  { sessionId: 'ses_a', updatedAt: 300, cwd: 'C:/work', projections: { values: { title: 'Alpha one' } } },
  { sessionId: 'ses_d', updatedAt: 250, cwd: 'C:/work', projections: { values: { title: 'Alpha second' } } },
  { sessionId: 'ses_b', updatedAt: 200, cwd: 'C:/work', projections: { values: { title: 'Beta two' } } },
  { sessionId: 'ses_c', updatedAt: 100, cwd: 'C:/work', projections: { values: { title: 'Archived alpha' } } },
  { sessionId: 'ses_child', updatedAt: 90, cwd: 'C:/work', parentSessionId: 'ses_a', projections: { values: { title: 'Alpha child' } } },
]
const archived = ['ses_c']
const queues = {}
const goalBySession = {}
const jobs = [
  { id: 'bash-1', kind: 'bash', label: 'sleep', status: 'running', owner: 'ses_a', startedAt: 123 },
]
const agentA = {
  id: 'ses_a',
  status: 'running',
  session: { id: 'ses_a', header: { id: 'ses_a', cwd: 'C:/work' } },
}

const services = {
  workspaceRegistry: {
    get archivedSessionIds() { return archived },
    async archiveSession(id) { calls.push(['archive', id]); archived.push(id) },
    async unarchiveSession(id) { calls.push(['unarchive', id]); const index = archived.indexOf(id); if (index >= 0) archived.splice(index, 1) },
    async deleteSession(id) {
      calls.push(['delete', id])
      if (id === 'ses_b') throw new Error('session "ses_b" is already owned by an active write handle')
      const index = summaries.findIndex((item) => item.sessionId === id)
      if (index >= 0) summaries.splice(index, 1)
      return [id]
    },
  },
  sessionTitle: {
    async refresh(session) { calls.push(['title.refresh', session.id]); return { title: 'Generated title' } },
  },
  compaction: {
    async compactNow(agent) { calls.push(['compact', agent.id]); return null },
  },
  goals: {
    get(agent) { calls.push(['goal.get', agent.id]); return goalBySession[agent.id] },
  },
  skills: {
    async list() {
      return [
        { name: 'pdf', description: 'PDF helper', invocation: { userInvocable: true, modelInvocable: true } },
        { name: 'hidden', description: 'Not for people', invocation: { userInvocable: false, modelInvocable: true } },
      ]
    },
  },
  jobs: {
    list(caller) {
      if (caller === undefined) return jobs.filter((job) => !job.owner)
      return jobs.filter((job) => job.owner === caller || !job.owner)
    },
    get(id, caller) {
      return jobs.find((job) => job.id === id && (!job.owner || job.owner === caller))
    },
    async kill(id, caller, reason) {
      calls.push(['job.kill', id, caller, reason])
      const job = jobs.find((entry) => entry.id === id)
      if (job) job.status = 'killed'
      return 'requested'
    },
    events: { subscribe() { return () => {} } },
  },
}

const ctx = {
  logger: { info() {}, warn() {} },
  get(name) { return services[name] },
  agents: {
    get(id) { return id === 'ses_a' ? agentA : undefined },
    list() { return [agentA] },
  },
  sessionController: {
    async list() { return { items: summaries } },
    async rename(request) { calls.push(['rename', request.sessionId, request.title]) },
    async fork(request) {
      calls.push(['fork', request.sessionId])
      summaries.push({ sessionId: 'ses_fork', updatedAt: 400, cwd: 'C:/work', projections: { values: { title: 'Forked' } } })
      return { sessionId: 'ses_fork' }
    },
    async state(request) {
      return { queue: queues[request.sessionId] || [] }
    },
    async updateQueue(request) { calls.push(['queue', request.itemId, request.action.kind]) },
    async cancel(request) { calls.push(['cancel', request.sessionId]) },
    async resumeQueue(request) { calls.push(['resumeQueue', request.sessionId]) },
    async prompt(request) {
      calls.push(['prompt', request.sessionId, request.mode])
      if (request.mode === 'queue') {
        queues[request.sessionId] = queues[request.sessionId] || []
        queues[request.sessionId].push({
          id: 'msg_new', placement: 'queued', rpcId: request.requestId,
          content: [{ type: 'text', text: request.content[0].text }],
        })
      }
      return { accepted: true }
    },
  },
}

const bridge = new OpenCodeBridge(ctx, {})
const events = []
bridge.clients.add({ response: { write(chunk) { events.push(JSON.parse(String(chunk).replace(/^data: /, '').trim())) } } })

async function api(path, method = 'GET', body) {
  const response = makeRes()
  const url = new URL(path, 'http://bridge.invalid')
  try {
    await bridge.handleApi(makeReq(body), response, url, method, {})
  } catch (error) {
    bridge.fail(response, error)
  }
  let payload
  try { payload = response.body ? JSON.parse(response.body) : undefined } catch { payload = response.body }
  return { status: response.statusCode, body: payload }
}

function eventTypes() { return events.map((event) => event.type) }
function event(type) { return events.findLast((item) => item.type === type) }

// Session list: archived sessions are separated; the cursor keeps the search filter.
bridge.source.remember('ses_a')
bridge.source.remember('ses_d')
bridge.source.remember('ses_b')
bridge.source.remember('ses_c')
const first = await bridge.source.listRoots({ search: 'Alpha', limit: 1 })
assert.equal(first.data.length, 1)
assert.equal(first.data[0].id, extA)
assert.ok(first.cursor.next)
assert.equal(first.data[0].time.archived, undefined)
const second = await bridge.source.listRoots({ cursor: first.cursor.next, search: '', limit: 1 })
assert.equal(second.data.length, 1)
assert.equal(second.data[0].id, extD)
assert.ok(second.data[0].title === 'Alpha second')
assert.equal(second.cursor.next, undefined)
const archivedPage = await bridge.source.listRoots({ archived: 'true' })
assert.deepEqual(archivedPage.data.map((item) => item.id), [ext('ses_c')])
assert.equal(typeof archivedPage.data[0].time.archived, 'number')

// Archive list route and archive/unarchive PATCH.
let archivedList = await api('/api/session?parentID=null&archived=true&limit=50')
assert.equal(archivedList.status, 200)
assert.deepEqual(archivedList.body.data.map((item) => item.id), [ext('ses_c')])
let archivedRes = await api(`/api/session/${extA}`, 'PATCH', { archived: true })
assert.equal(archivedRes.status, 204)
assert.ok(calls.some((call) => call[0] === 'archive' && call[1] === 'ses_a'))
assert.equal(archived.includes('ses_a'), true)
assert.equal(event('session.archived').data.sessionID, extA)
archivedList = await api('/api/session?parentID=null&archived=true&limit=50')
assert.deepEqual(new Set(archivedList.body.data.map((item) => item.id)), new Set([extA, ext('ses_c')]))
const activeList = await api('/api/session?parentID=null&archived=false&limit=50')
assert.equal(activeList.body.data.some((item) => item.id === extA), false)
archivedRes = await api(`/api/session/${extA}`, 'PATCH', { archived: false })
assert.equal(archivedRes.status, 204)
assert.equal(event('session.unarchived').data.sessionID, extA)
assert.equal(archived.includes('ses_a'), false)

// Rename: a non-empty title goes to DSH; an empty title asks DSH to regenerate it.
let renameRes = await api(`/api/session/${extA}`, 'PATCH', { title: 'Renamed on phone' })
assert.equal(renameRes.status, 204)
assert.ok(calls.some((call) => call[0] === 'rename' && call[2] === 'Renamed on phone'))
assert.equal(event('session.renamed').data.title, 'Renamed on phone')
renameRes = await api(`/api/session/${extA}`, 'PATCH', { title: '' })
assert.equal(renameRes.status, 204)
assert.ok(calls.some((call) => call[0] === 'title.refresh' && call[1] === 'ses_a'))
assert.equal(event('session.renamed').data.title, 'Generated title')

// Fork returns the new session and announces it.
const forkRes = await api(`/api/session/${extA}/fork`, 'POST', {})
assert.equal(forkRes.status, 200)
assert.equal(forkRes.body.data.id, ext('ses_fork'))
assert.ok(calls.some((call) => call[0] === 'fork' && call[1] === 'ses_a'))
assert.equal(event('session.forked').data.sessionID, ext('ses_fork'))

// Compact reaches DSH.
const compactRes = await api(`/api/session/${extA}/compact`, 'POST', {})
assert.equal(compactRes.status, 204)
assert.ok(calls.some((call) => call[0] === 'compact' && call[1] === 'ses_a'))
assert.equal(event('session.compaction.started').data.sessionID, extA)

// Delete removes the session and makes it unreachable through the bridge.
const deleteRes = await api(`/api/session/${extD}`, 'DELETE')
assert.equal(deleteRes.status, 204)
assert.ok(calls.some((call) => call[0] === 'delete' && call[1] === 'ses_d'))
assert.equal(event('session.deleted').data.sessionID, extD)
await assert.rejects(() => bridge.source.requireInternal(extD), /Session not found/)
const liveDelete = await api(`/api/session/${ext('ses_b')}`, 'DELETE')
assert.equal(liveDelete.status, 409)
assert.match(liveDelete.body.data.message, /live in this process/)

// Inbox: read, steer, refuse unsteer, cancel, prompt enqueue and interrupt resume.
queues.ses_a = [
  { id: 'msg_q', placement: 'queued', rpcId: 'oc-mobile:req-1', content: [{ type: 'text', text: 'queued hello' }] },
  { id: 'msg_s', placement: 'steering', content: [{ type: 'text', text: 'steer me' }] },
]
let inbox = await api(`/api/session/${extA}/inbox`)
assert.equal(inbox.status, 200)
assert.deepEqual(inbox.body.data.map((item) => [item.id, item.delivery, item.payload.text]), [
  ['msg_q', 'queue', 'queued hello'],
  ['msg_s', 'steer', 'steer me'],
])
let inboxRes = await api(`/api/session/${extA}/inbox/msg_q`, 'PATCH', { delivery: 'steer' })
assert.equal(inboxRes.status, 204)
assert.ok(calls.some((call) => call[0] === 'queue' && call[1] === 'msg_q' && call[2] === 'steer'))
assert.equal(event('session.inbox.delivery.changed').data.inboxID, 'msg_q')
inboxRes = await api(`/api/session/${extA}/inbox/msg_s`, 'PATCH', { delivery: 'queue' })
assert.equal(inboxRes.status, 409)
inboxRes = await api(`/api/session/${extA}/inbox/msg_q`, 'DELETE')
assert.equal(inboxRes.status, 204)
assert.ok(calls.some((call) => call[0] === 'queue' && call[1] === 'msg_q' && call[2] === 'remove'))
assert.equal(event('session.inbox.cancelled').data.inboxID, 'msg_q')
const promptRes = await api(`/api/session/${extA}/prompt`, 'POST', { id: 'req-2', text: 'queued new', delivery: 'queue' })
assert.equal(promptRes.status, 200)
assert.equal(event('session.inbox.enqueued').data.inboxID, 'msg_new')
const interruptRes = await api(`/api/session/${extA}/interrupt?resume=true`, 'POST', {})
assert.equal(interruptRes.status, 200)
assert.equal(interruptRes.body.interrupted, true)
assert.ok(calls.some((call) => call[0] === 'cancel' && call[1] === 'ses_a'))
assert.ok(calls.some((call) => call[0] === 'resumeQueue' && call[1] === 'ses_a'))

// Goal read maps DSH's blocked phase to a paused goal with a reason.
goalBySession.ses_a = {
  id: 'goal-1', revision: 2, objective: 'Ship it', phase: 'blocked', maxGoalRounds: 5,
  blockedReason: { code: 'need-input', message: 'Need input' }, roundsStarted: 1,
  createdAt: 1, updatedAt: 2, activation: 'disarmed',
}
const goalRes = await api('/api/rpc/opencode.goal/get', 'POST', { input: { sessionID: extA } })
assert.equal(goalRes.status, 200)
assert.deepEqual(goalRes.body.output.goal, { objective: 'Ship it', status: 'paused', reason: 'Need input' })
bridge.onGoalChanged({ agent: agentA, change: { goal: { objective: 'Ship it', phase: 'active' } } })
assert.deepEqual(event('rpc.opencode.goal.changed').data, {
  sessionID: extA,
  goal: { objective: 'Ship it', status: 'active' },
})

// Background jobs list and cancel map to DSH jobs.
const jobsRes = await api(`/api/experimental/job?sessionID=${encodeURIComponent(extA)}&descendants=true&status=running`)
assert.equal(jobsRes.status, 200)
assert.deepEqual(jobsRes.body.data, [{
  id: 'bash-1', kind: 'shell', sessionID: extA, status: 'running', time: { started: 123 },
}])
const cancelRes = await api('/api/experimental/job/bash-1/cancel', 'POST', {})
assert.equal(cancelRes.status, 204)
assert.ok(calls.some((call) => call[0] === 'job.kill' && call[1] === 'bash-1' && call[2] === 'ses_a'))
bridge.onJobEvent({ type: 'progress', job: { ...jobs[0], status: 'running' } })
assert.deepEqual(event('experimental.job.updated').data.info, {
  id: 'bash-1', kind: 'shell', sessionID: extA, status: 'running', time: { started: 123 },
})

// Skill catalog is exposed and filters skills that are not user-invocable.
const skillsRes = await api('/api/skill?location%5Bdirectory%5D=C%3A%2Fwork')
assert.equal(skillsRes.status, 200)
assert.deepEqual(skillsRes.body.data, [{ id: 'pdf', name: 'pdf', description: 'PDF helper' }])

// The directory picker lists real child directories using the client's `path` query.
const temp = await mkdtemp(path.join(os.tmpdir(), 'opencode-bridge-fs-'))
try {
  await mkdir(path.join(temp, 'alpha'))
  await mkdir(path.join(temp, 'beta'))
  await writeFile(path.join(temp, 'not-a-folder.txt'), 'x')
  const listRes = await api(`/api/fs/list?path=${encodeURIComponent(temp)}`)
  assert.equal(listRes.status, 200)
  assert.equal(listRes.body.location.directory, path.resolve(temp))
  assert.deepEqual(listRes.body.data, [
    { path: 'alpha', type: 'directory' },
    { path: 'beta', type: 'directory' },
  ])
  const missingRes = await api(`/api/fs/list?path=${encodeURIComponent(path.join(temp, 'missing'))}`)
  assert.equal(missingRes.status, 500)
} finally {
  await rm(temp, { recursive: true, force: true })
}
assert.equal(eventTypes().includes('session.deleted'), true)

console.log('session management, inbox, goal, job, and skill unit checks passed')
