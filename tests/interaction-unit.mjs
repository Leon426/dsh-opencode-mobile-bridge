import assert from 'node:assert/strict'
import { OpenCodeBridge } from '../lib/bridge.js'
import { buildTranscript } from '../lib/wire.js'

const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082', 'hex')

function makeReq(body) {
  const bytes = Buffer.from(JSON.stringify(body))
  return { async *[Symbol.asyncIterator]() { yield bytes } }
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
const fakeAgent = (id) => ({ id, session: { header: { cwd: 'C:/work' } } })
const bridge = new OpenCodeBridge({ logger: { warn() {}, info() {} } }, {})
bridge.clients.add({ response: { write() {} } })

// Permission request -> phone reply mapping.
let nextCalls = 0
const approvalPromise = bridge.handleApprovalRequest(
  { agent: fakeAgent('session-a'), toolName: 'pwsh', reason: 'Needs to run a command', displayReason: { en: 'Run a command' } },
  async () => { nextCalls += 1; return 'unavailable' },
)
await new Promise((resolve) => setTimeout(resolve, 0))
const pendingPermissions = bridge.pendingPermissions()
assert.equal(pendingPermissions.length, 1)
assert.equal(pendingPermissions[0].action, 'pwsh')
assert.equal(pendingPermissions[0].resources[0], 'Run a command')
assert.equal(pendingPermissions[0].save, undefined)
const permissionId = pendingPermissions[0].id
const response = makeRes()
await bridge.replyPermission(makeReq({ decision: 'once' }), response, pendingPermissions[0].sessionID, permissionId, {})
assert.equal(response.statusCode, 204)
assert.equal(await approvalPromise, 'allowed-once')
assert.equal(nextCalls, 0)
assert.equal(bridge.pendingPermissions().length, 0)

// Reject and one-shot mapping for "always".
for (const [decision, expected] of [['reject', 'rejected'], ['always', 'allowed-once']]) {
  const promise = bridge.handleApprovalRequest({ agent: fakeAgent('session-a'), toolName: 'bash', reason: 'x' }, async () => 'unavailable')
  await new Promise((resolve) => setTimeout(resolve, 0))
  const pending = bridge.pendingPermissions()[0]
  const res = makeRes()
  await bridge.replyPermission(makeReq({ decision }), res, pending.sessionID, pending.id, {})
  assert.equal(res.statusCode, 204)
  assert.equal(await promise, expected)
}

// No SSE client means the normal DSH waterfall handles the request.
let delegated = 0
bridge.clients.clear()
assert.equal(await bridge.handleApprovalRequest({ agent: fakeAgent('session-a'), toolName: 'bash' }, async () => { delegated += 1; return 'rejected' }), 'rejected')
assert.equal(delegated, 1)

// A phone disconnect delegates an already-pending interaction to the desktop chain.
bridge.clients.add({ response: { write() {} } })
const fallbackPromise = bridge.handleApprovalRequest({ agent: fakeAgent('session-a'), toolName: 'read', reason: 'read a file' }, async () => 'cancelled')
await new Promise((resolve) => setTimeout(resolve, 0))
assert.equal(bridge.pendingPermissions().length, 1)
bridge.clients.clear()
bridge.checkInteractionFallback()
assert.equal(await fallbackPromise, 'cancelled')
assert.equal(bridge.pendingPermissions().length, 0)

// Question request -> first-class form -> phone answer -> DSH answer shape.
bridge.clients.add({ response: { write() {} } })
const question = {
  questions: [
    {
      id: 'color', header: 'Color', question: 'Pick a color', detail: 'Choose carefully',
      options: [{ label: 'Blue (Recommended)', description: 'Like the sky' }, { label: 'Red' }],
    },
    { id: 'extra', question: 'Anything else?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'free', question: 'Your message' },
  ],
}
const answerPromise = bridge.handleQuestionRequest({ agent: fakeAgent('session-b'), ...question }, async () => { throw new Error('should not delegate') })
const forms = bridge.pendingForms()
assert.equal(forms.length, 1)
const form = forms[0]
assert.equal(form.metadata.kind, 'question')
assert.equal(form.fields.length, 3)
assert.equal(form.fields[0].type, 'string')
assert.equal(form.fields[0].custom, true)
assert.deepEqual(form.fields[0].options.map((option) => option.value), ['Blue', 'Red'])
assert.equal(form.fields[1].type, 'multiselect')
assert.match(form.fields[0].description, /Pick a color/)
const formResponse = makeRes()
await bridge.replyForm(makeReq({ answer: { color: 'Blue', extra: ['A', 'typed note'], free: 'hello' } }), formResponse, form.sessionID, form.id, {})
assert.equal(formResponse.statusCode, 204)
const dshAnswer = await answerPromise
assert.deepEqual(dshAnswer, { answers: [
  { id: 'color', selected: ['Blue'] },
  { id: 'extra', selected: ['A'], custom: 'typed note' },
  { id: 'free', selected: [], custom: 'hello' },
] })
assert.equal(bridge.pendingForms().length, 0)
const stateRes = makeRes()
bridge.formState(stateRes, form.sessionID, form.id, {})
assert.equal(stateRes.statusCode, 200)
assert.equal(JSON.parse(stateRes.body).data.state.status, 'answered')

// Cancelling/dismissing a form is represented as skipped answers to DSH.
const cancelPromise = bridge.handleQuestionRequest({ agent: fakeAgent('session-b'), questions: [{ id: 'q', question: 'Proceed?' }] }, async () => { throw new Error('no') })
const cancelForm = bridge.pendingForms()[0]
const cancelRes = makeRes()
bridge.cancelForm(makeReq({}), cancelRes, cancelForm.sessionID, cancelForm.id, new URLSearchParams(), {})
assert.equal(cancelRes.statusCode, 204)
assert.deepEqual(await cancelPromise, { answers: [{ id: 'q', selected: [] }] })
assert.equal(bridge.pendingForms().length, 0)

// Image conversion for user messages and tool results.
const attachments = {
  async readImage(ref) {
    return { ref: { ...ref, mediaType: ref.mediaType, width: 1, height: 1 }, data: png }
  },
}
const userImage = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', bytes: png.length, width: 1, height: 1, name: 'a.png' } }] }
const assistant = { id: 'm1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a.png"}' }] }
const toolResult = { id: 't1', role: 'tool', source: { kind: 'tool', callId: 'call-1' }, toolCallId: 'call-1', content: [{ type: 'text', text: 'image' }, { type: 'image', attachment: { attachmentId: 'a2', mediaType: 'image/png', bytes: png.length, width: 1, height: 1, name: 'b.png' } }] }
const rows = await buildTranscript([userImage, assistant, toolResult], [], attachments)
assert.equal(rows.length, 2)
assert.equal(rows[0].files.length, 1)
assert.equal(rows[0].files[0].mime, 'image/png')
assert.equal(rows[0].files[0].data, png.toString('base64'))
const toolPart = rows[1].content[0]
assert.equal(toolPart.state.content[0].type, 'text')
assert.equal(toolPart.state.content[1].type, 'file')
assert.match(toolPart.state.content[1].uri, /^data:image\/png;base64,/)

console.log('interaction and image unit checks passed')
