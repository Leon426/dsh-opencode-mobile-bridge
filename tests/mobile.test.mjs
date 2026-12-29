import { pathToFileURL } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, symlink, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createECDH, randomUUID } from 'node:crypto'
import { OpenCodeBridge } from '../lib/bridge.js'

test('authenticated mobile HTTP routes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mobile-check-'))
  const id = 'test-session'
  const agent = { session: { id, header: { cwd: root } } }
  const job = { id: 'j', owner: id, kind: 'bash', label: 'echo hello', status: 'running', attached: true }
  let prompt, command, selected, killed, detached
  const bytes = []
  const selection = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const services = {
    agentDefaultModel: { currentSelection: () => selection },
    fileUploads: { async uploadStream({ sessionId, data }) {
      assert.equal(sessionId, id)
      for await (const b of data) bytes.push(b.toString())
      return { receiptId: 'receipt' }
    } },
    commands: { list: () => [{ name: 'demo' }], execute(a, line) {
      command = line
      return { result: { kind: line === '/demo fail' ? 'error' : 'success' } }
    } },
    agentPresets: { list: () => [{ id: 'chat' }, { id: 'bad', broken: true }], select: (a, p) => selected = p, presetForSession: () => selected },
    jobs: { list: () => [job, { ...job, id: 'foreign', owner: 'other' }],
      readAt: () => ({ next: 6, chunks: [{ at: 0, text: '中文' }] }),
      kill: (j, who) => killed = who, detach: (j, who) => detached = who },
  }
  const bridge = new OpenCodeBridge({
    get: k => services[k], agents: { list: () => [agent], get: () => agent },
    sessionController: { prompt: p => prompt = p },
    llm: { listProviders: () => [{ id: 'p' }], listModels: () => [{ id: 'm' }, { id: 'other' }],
      resolveModelInfo: (p, m) => m === 'm' ? { reasoning: { efforts: [{ id: 'high' }] } } : {} },
  }, { fileRoots: [root] })
  bridge.source.refresh = async () => []
  const ext = bridge.source.extId(id)
  bridge.source.remember(id)
  const s = '/session/' + ext
  bridge.tokens.set('test', { expiresAt: Date.now() + 60000 })
  await new Promise(resolve => bridge.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    bridge.server.close()
    await bridge.files.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + bridge.server.address().port + '/api'
  async function api(u, body, status = 200, headers = {}, method = body ? 'POST' : 'GET') {
    const r = await fetch(base + u, { method, headers: { Authorization: 'Bearer test', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body) })
    const text = await r.text()
    assert.equal(r.status, status, u + ' ' + text)
    return r.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : text
  }
  const q = '?location[directory]=' + encodeURIComponent(root)
  const write = path => '/experimental/fs/write?path=' + encodeURIComponent(path)
  const file = join((await api('/info')).paths.tmp, 'uploads', randomUUID(), 'a.txt')
  for (const u of [write(file), '/fs/find', '/agent', '/command', '/shell', '/config']) {
    assert.equal((await fetch(base + u, { method: u.startsWith('/experimental') ? 'POST' : 'GET' })).status, 401)
  }
  await api(write('relative'), 'x', 403)
  await api(write(join(root, 'a.txt')), 'x', 403)
  await assert.rejects(bridge.files.upload({ headers: { 'content-length': 67108865 } }, file), { status: 413 })
  assert.equal((await api(write(file), 'content')).data.path, file)
  await api(write(file), 'overwrite', 409)
  assert.equal(await readFile(file, 'utf8'), 'content')
  await api(s + '/prompt', { files: [{ name: 'a.pdf', uri: 'data:application/pdf;base64,cGRm' },
    { uri: 'data:image/png;base64,YQ==' }], metadata: { attachments: [{ path: file }] } })
  assert.deepEqual(bytes, ['pdf', 'content'])
  assert.deepEqual(prompt.content.map(x => x.type), ['file', 'image', 'file'])
  assert.equal(prompt.content[2].receiptId, 'receipt')
  await api(s + '/prompt', { text: 'read\nAttached file: \x60' + file + '\x60' })
  assert.deepEqual(prompt.content, [{ type: 'text', text: 'read' }, { type: 'file', receiptId: 'receipt' }])
  await api(s + '/prompt', { metadata: { attachments: [{ path: root }] } }, 403)
  await api(s + '/prompt', { files: [{ uri: 'data:text/plain;base64,?' }] }, 400)
  const sample = join(root, 'sample.txt')
  await writeFile(sample, 'abcdef')
  await api(s + '/prompt', { files: [{ uri: pathToFileURL(sample).href }] })
  assert.equal(bytes.at(-1), 'abcdef')
  await api(s + '/prompt', { files: [{ uri: pathToFileURL(join(tmpdir(), 'other.txt')).href }] }, 403)
  const uploads = services.fileUploads
  delete services.fileUploads
  await api(s + '/prompt', { files: [{ uri: 'data:text/plain;base64,YQ==' }] }, 501)
  services.fileUploads = uploads
  await writeFile(join(root, '.env'), 'private')
  await symlink(tmpdir(), join(root, 'escape'), 'junction')
  assert.deepEqual((await api('/fs/find' + q + '&limit=1')).data, [{ path: 'sample.txt' }])
  await api('/fs/read/escape' + q, undefined, 403)
  await api('/fs/read/..%2Fsecret' + q, undefined, 403)
  await api('/fs/read/.env' + q, undefined, 403)
  await api('/fs/read/missing' + q, undefined, 404)
  assert.equal(await api('/fs/read/sample.txt' + q), 'abcdef')
  const machine = (op, p) => '/experimental/machine/file/' + op + '?path=' + encodeURIComponent('win:' + p)
  assert.equal((await api(machine('list', root))).data.length, 1)
  await mkdir(join(root, 'notes'))
  await writeFile(join(root, 'notes', 'entry.txt'), 'nested')
  const find = async suffix => (await api('/fs/find' + q + suffix)).data.map(x => x.path).sort()
  assert.deepEqual(await find(''), ['notes/', 'notes/entry.txt', 'sample.txt'])
  assert.deepEqual(await find('&type=file'), ['notes/entry.txt', 'sample.txt'])
  assert.deepEqual(await find('&query=NOTES&limit=1'), ['notes/'])
  assert.deepEqual(await find('&query=entry&type=file'), ['notes/entry.txt'])
  assert.deepEqual(await find('&query=missing'), [])
  assert.equal(await api(machine('read', sample), undefined, 206, { Range: 'bytes=1-3' }), 'bcd')
  await api(machine('read', sample), undefined, 416, { Range: 'bytes=7-' })
  await api(machine('list', tmpdir()), undefined, 403)
  assert.equal((await api('/command' + q)).data[0].name, 'demo')
  await api(s + '/command', { name: 'demo', text: 'hi' }, 204)
  assert.equal(command, '/demo hi')
  await api(s + '/command', { name: 'demo', text: 'fail' }, 422)
  await api(s + '/command', { name: 'unknown' }, 404)
  assert.equal((await api('/agent')).data.length, 1)
  await api(s + '/agent', { agent: 'bad' }, 400)
  await api(s + '/agent', { agent: 'chat' }, 204)
  assert.equal((await api(s)).data.agent, 'chat')
  assert.equal((await api('/shell' + q)).data.length, 1)
  await api('/shell/foreign' + q, undefined, 404)
  assert.equal((await api('/shell/j' + q)).data.command, job.label)
  for (const [cursor, output] of [[0, '中'], [3, '文']]) {
    assert.deepEqual((await api('/shell/j/output' + q + '&cursor=' + cursor + '&limit=4')).data,
      { output, cursor: cursor + 3, size: 6 })
  }
  await api('/shell/j/output' + q + '&cursor=-1', undefined, 400)
  job.kind = 'pwsh'
  await api(s + '/background', {}, 204)
  assert.equal(detached, id)
  job.attached = false
  await api(s + '/background', {}, 501)
  await api(s + '/shell', {}, 501)
  await api('/shell/j' + q, undefined, 204, {}, 'DELETE')
  assert.equal(killed, id)
  assert.deepEqual((await api('/model')).data.map(m => m.variants), [[{ id: 'high' }], []])
  assert.deepEqual((await api('/config'))[0].info.model, { providerID: 'p', model: 'm', variant: 'high' })

  const notifyURL = 'https://opencode-notify-relay.anomalyco.workers.dev/v2/notify/test_token'
  const phone = createECDH('prime256v1')
  phone.generateKeys()
  const ref = randomUUID()
  const paired = await api('/rpc/mobile-notifications/pair', {
    input: { callbackURL: notifyURL, ref, publicKey: phone.getPublicKey('base64') },
  })
  assert.equal(Buffer.from(paired.output.publicKey, 'base64').length, 65)
  await api('/rpc/mobile-notifications/pair', {
    input: { callbackURL: 'https://evil.example/v2/notify/x', ref, publicKey: phone.getPublicKey('base64') },
  }, 400)
  const plugins = await api('/plugin')
  assert.equal(plugins.data[0].id, 'opencode-notify-callback')
  assert.equal(plugins.data[0].state.status, 'active')
  await api(s, { metadata: { notification: { always: true, callbackURL: notifyURL } } }, 204, {}, 'PATCH')
  assert.deepEqual((await api(s)).data.metadata, { notification: { always: true, callbackURL: notifyURL } })
  await api(s, { metadata: {} }, 204, {}, 'PATCH')
  assert.equal((await api(s)).data.metadata, undefined)
  await api(s + '/prompt', { text: 'notify me', metadata: { notification: { callbackURL: notifyURL } } })
  assert.equal(bridge.push.pending.has(id), true)
})

test('file access follows durable DSH workspace membership, never the last session or a phone-supplied cwd', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-policy-'))
  const project = join(dir, 'project')
  const other = join(dir, 'private')
  const extra = join(dir, 'shared')
  for (const folder of [project, other, extra]) {
    await mkdir(folder)
    await writeFile(join(folder, 'item.txt'), 'fixture')
  }
  t.after(() => rm(dir, { recursive: true, force: true }))
  const registry = {
    archivedSessionIds: [],
    list: () => [{ sessionIds: ['desktop'], defaultEnvironmentId: 'main' }],
    environments: { mainDirectory: () => project },
  }
  const sessions = [{ sessionId: 'desktop', cwd: project }]
  const ctx = {
    get: key => key === 'workspaceRegistry' ? registry : undefined,
    agents: { get: () => undefined },
    sessionController: {
      list: () => ({ items: sessions }),
      create: ({ sessionId, cwd }) => { sessions.push({ sessionId, cwd }); return { sessionId } },
    },
  }
  async function start(roots = []) {
    const bridge = new OpenCodeBridge(ctx, { fileRoots: roots })
    for (const key of ['one', 'two']) bridge.tokens.set(key, { expiresAt: Date.now() + 60000 })
    await new Promise(resolve => bridge.server.listen(0, '127.0.0.1', resolve))
    t.after(() => bridge.server.close())
    return async (url, status, key = 'one', body) => {
      const res = await fetch('http://127.0.0.1:' + bridge.server.address().port + '/api' + url, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body), headers: { Authorization: 'Bearer ' + key },
      })
      const text = await res.text()
      assert.equal(res.status, status, url + ' ' + text)
      return res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text
    }
  }
  const api = await start()
  const read = folder => '/fs/read/item.txt?location[directory]=' + encodeURIComponent(folder)
  const desktop = '/session/' + (await import('../lib/wire.js')).extSessionId('desktop')
  // A freshly paired credential can read the workspace's root-session directory
  // without first opening that session.
  assert.equal(await api(read(project), 200), 'fixture')
  assert.equal(await api(read(project), 200, 'two'), 'fixture')
  await api(read(other), 403)
  await api(desktop, 200)
  assert.equal(await api(read(project), 200), 'fixture')
  await api('/fs/find?location[directory]=' + encodeURIComponent(project), 200)
  await api('/experimental/machine/file/list?path=' + encodeURIComponent('win:' + other), 403)
  if (process.platform === 'win32') {
    assert.equal(await api('/fs/read/item.txt?location[directory]=' + encodeURIComponent('C:\\' + project), 200), 'fixture')
    assert.equal(await api('/fs/read/item.txt?location[directory]=' + encodeURIComponent('/C:' + project.slice(2)), 200), 'fixture')
  }
  const created = await api('/session', 200, 'one', { id: 'mobile', location: { directory: other } })
  await api('/session/' + created.data.id, 200, 'one')
  await api(read(other), 403)
  assert.equal(await api(read(project), 200, 'one'), 'fixture')
  const restarted = await start([extra])
  await restarted('/session/' + created.data.id, 200)
  await restarted(read(other), 403)
  await restarted(read(extra), 200)
  await restarted(desktop, 200)
  await restarted(read(project), 200)
  registry.archivedSessionIds.push('desktop')
  await restarted(read(project), 403)
  registry.archivedSessionIds.length = 0
  sessions[0].cwd = other
  await restarted(read(other), 403)
})
