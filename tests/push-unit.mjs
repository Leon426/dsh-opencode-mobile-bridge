import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createECDH, createDecipheriv, hkdfSync, randomUUID } from 'node:crypto'
import { OpenCodeBridge } from '../lib/bridge.js'
import { NativePush } from '../lib/push.js'

const INFO = 'OpenCode mobile notifications v2'
const SESSION = 'ses_0123456789abcdef0123456789ab'

async function mockRelay(status = 202) {
  const received = []
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      received.push({ url: request.url, body })
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end('{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin,
    received,
    setStatus(next) { status = next },
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function phonePair(origin) {
  const phone = createECDH('prime256v1')
  phone.generateKeys()
  return {
    phone,
    callbackURL: `${origin}/v2/notify/abc_def-123`,
    ref: randomUUID(),
    publicKey: phone.getPublicKey('base64'),
  }
}

function decrypt(phone, ref, serverPublicKey, box) {
  const shared = Buffer.from(hkdfSync(
    'sha256', phone.computeSecret(Buffer.from(serverPublicKey, 'base64')),
    Buffer.from(ref), Buffer.from(INFO), 32,
  ))
  const bytes = Buffer.from(box, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', shared, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(`${INFO}:${ref}`))
  decipher.setAuthTag(bytes.subarray(bytes.length - 16))
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString('utf8'))
}

test('paired phone gets one encrypted notification per turn', async (t) => {
  const relay = await mockRelay()
  t.after(() => relay.close())
  const push = new NativePush({ relayOrigins: [relay.origin], allowHTTP: true })
  const pair = phonePair(relay.origin)
  const serverPublicKey = await push.pair({ callbackURL: pair.callbackURL, ref: pair.ref, publicKey: pair.publicKey })
  assert.equal(Buffer.from(serverPublicKey, 'base64').length, 65)
  assert.equal(await push.pair({ callbackURL: pair.callbackURL, ref: pair.ref, publicKey: pair.publicKey }), serverPublicKey)

  await push.finish(SESSION, 'succeeded', async () => 'ignored')
  assert.equal(relay.received.length, 0)

  assert.equal(push.notePrompt(SESSION, { callbackURL: pair.callbackURL }), true)
  await push.finish(SESSION, 'succeeded', async () => 'Fix the login bug')
  assert.equal(relay.received.length, 1)
  const { box } = JSON.parse(relay.received[0].body)
  assert.deepEqual(decrypt(pair.phone, pair.ref, serverPublicKey, box), {
    title: 'Fix the login bug', body: 'Finished.', sessionID: SESSION, status: 'succeeded',
  })

  await push.finish(SESSION, 'succeeded', async () => 'ignored')
  assert.equal(relay.received.length, 1)
})

test('plain HTTP keeps generic alerts, Always Notify follows input and survives a new prompt URL', async (t) => {
  const relay = await mockRelay()
  t.after(() => relay.close())
  const first = phonePair(relay.origin)
  const second = { ...first, callbackURL: `${relay.origin}/v2/notify/second_456` }
  const push = new NativePush({ relayOrigins: [relay.origin], allowHTTP: true })
  const serverPublicKey = await push.pair({ callbackURL: first.callbackURL, ref: first.ref, publicKey: first.publicKey })
  push.setAlways(SESSION, true, first.callbackURL)
  assert.deepEqual(push.metadata(SESSION), { notification: { always: true, callbackURL: first.callbackURL } })
  await push.finish(SESSION, 'succeeded', async () => 'ignored')
  assert.equal(relay.received.length, 0)
  push.noteInput(SESSION)
  await push.finish(SESSION, 'interrupted', async () => 'Long task')
  assert.equal(decrypt(first.phone, first.ref, serverPublicKey, JSON.parse(relay.received.at(-1).body).box).status, 'interrupted')

  push.notePrompt(SESSION, { callbackURL: second.callbackURL })
  assert.deepEqual(push.metadata(SESSION), { notification: { always: true, callbackURL: second.callbackURL } })
  await push.finish(SESSION, 'failed', async () => 'Broken run')
  assert.equal(JSON.parse(relay.received.at(-1).body).box, undefined)
  assert.deepEqual(JSON.parse(relay.received.at(-1).body), {})

  push.setAlways(SESSION, false)
  assert.equal(push.metadata(SESSION), undefined)

  const fresh = new NativePush({ relayOrigins: [relay.origin], allowHTTP: true })
  fresh.notePrompt(SESSION, { callbackURL: first.callbackURL })
  await fresh.finish(SESSION, 'succeeded', async () => 'ignored')
  assert.deepEqual(JSON.parse(relay.received.at(-1).body), {})
})

test('rejects callbacks outside the notification relay and malformed enrollment', async () => {
  const push = new NativePush()
  const pair = phonePair('https://opencode-notify-relay.anomalyco.workers.dev')
  const valid = { callbackURL: pair.callbackURL, ref: pair.ref, publicKey: pair.publicKey }
  await assert.rejects(push.pair({ ...valid, callbackURL: pair.callbackURL.replace('https:', 'http:') }), /Invalid notification enrollment/)
  await assert.rejects(push.pair({ ...valid, callbackURL: 'https://evil.example/v2/notify/abc' }), /Invalid notification enrollment/)
  await assert.rejects(push.pair({ ...valid, callbackURL: `${pair.callbackURL}?x=1` }), /Invalid notification enrollment/)
  await assert.rejects(push.pair({ ...valid, ref: pair.ref.toUpperCase() }), /Invalid notification enrollment/)
  await assert.rejects(push.pair({ ...valid, publicKey: 'AAAA' }), /Invalid notification public key/)
  assert.throws(() => push.setAlways(SESSION, true, 'https://evil.example/v2/notify/abc'))
  assert.equal(push.notePrompt(SESSION, { callbackURL: 'https://evil.example/v2/notify/abc' }), false)
  assert.equal(await push.pair(valid).then((key) => key.length > 0), true)
})

test('a gone callback drops the binding and later alerts are generic', async (t) => {
  const relay = await mockRelay(410)
  t.after(() => relay.close())
  const push = new NativePush({ relayOrigins: [relay.origin], allowHTTP: true })
  const pair = phonePair(relay.origin)
  await push.pair({ callbackURL: pair.callbackURL, ref: pair.ref, publicKey: pair.publicKey })
  push.notePrompt(SESSION, { callbackURL: pair.callbackURL })
  await push.finish(SESSION, 'succeeded', async () => 'First')
  assert.ok(JSON.parse(relay.received[0].body).box)
  push.notePrompt(SESSION, { callbackURL: pair.callbackURL })
  await push.finish(SESSION, 'succeeded', async () => 'Second')
  assert.deepEqual(JSON.parse(relay.received[1].body), {})
})

test('invalid status or session id sends nothing', async (t) => {
  const relay = await mockRelay()
  t.after(() => relay.close())
  const push = new NativePush({ relayOrigins: [relay.origin], allowHTTP: true })
  const pair = phonePair(relay.origin)
  await push.pair({ callbackURL: pair.callbackURL, ref: pair.ref, publicKey: pair.publicKey })
  push.notePrompt(SESSION, { callbackURL: pair.callbackURL })
  await push.finish(SESSION, 'bogus', async () => 'ignored')
  push.notePrompt('not-a-session', { callbackURL: pair.callbackURL })
  await push.finish('not-a-session', 'succeeded', async () => 'ignored')
  assert.equal(relay.received.length, 0)
})

test('bridge sends a finished-turn push and Always Notify after a user message', async (t) => {
  const relay = await mockRelay()
  t.after(() => relay.close())
  const id = 'bridge-push-session'
  const agent = { session: { id, header: { cwd: process.cwd() } } }
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agents: { get: () => agent, list: () => [agent] },
    sessionController: { prompt: async () => {} },
  }
  const bridge = new OpenCodeBridge(ctx, {})
  t.after(() => bridge.dispose())
  bridge.push = new NativePush({ relayOrigins: [relay.origin], allowHTTP: true })
  bridge.source.refresh = async () => [{ sessionId: id, cwd: process.cwd(), projections: { values: { title: 'Fix login' } } }]
  bridge.source.remember(id)
  const pair = phonePair(relay.origin)
  const serverPublicKey = await bridge.push.pair({ callbackURL: pair.callbackURL, ref: pair.ref, publicKey: pair.publicKey })
  const waitFor = async (count) => {
    for (let i = 0; i < 100 && relay.received.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20))
  }

  bridge.push.notePrompt(id, { callbackURL: pair.callbackURL })
  bridge.onAgentStatus({ agent, status: 'idle' })
  await waitFor(1)
  assert.equal(relay.received.length, 1)
  const first = decrypt(pair.phone, pair.ref, serverPublicKey, JSON.parse(relay.received[0].body).box)
  assert.equal(first.title, 'Fix login')
  assert.match(first.sessionID, /^ses_/)

  relay.received.length = 0
  bridge.push.setAlways(id, true, pair.callbackURL)
  bridge.onSessionEvent(agent.session, { type: 'user/message' })
  bridge.onAgentStatus({ agent, status: 'idle' })
  await waitFor(1)
  assert.equal(relay.received.length, 1)
  assert.equal(decrypt(pair.phone, pair.ref, serverPublicKey, JSON.parse(relay.received[0].body).box).status, 'succeeded')
})
