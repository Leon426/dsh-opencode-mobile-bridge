import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSessionTransfer } from '../lib/export.js'
import { readIntegrations, readMcpServers } from '../lib/server-details.js'
import { OpenCodeBridge } from '../lib/bridge.js'

test('MCP server views map to OpenCode statuses without retained records', async () => {
  const views = [
    { name: 'github', configured: true, status: { state: 'connected', toolCount: 3 } },
    { name: 'slack', configured: true, status: { state: 'connecting', attempt: 0 } },
    { name: 'linear', configured: true, status: { state: 'waiting-authorization', reason: 'missing', lastError: 'Sign in first' } },
    { name: 'db', configured: true, status: { state: 'failed', reason: 'gave-up', lastError: 'connection refused' } },
    { name: 'old', configured: true, status: { state: 'disabled' } },
    { name: 'closed', configured: true, status: { state: 'closed', result: { closeConfirmed: true } } },
    { name: 'needs-key', configured: true, status: { state: 'waiting-credentials', lastError: 'Missing FOO' } },
    { name: 'removed', configured: false, status: { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false } } },
  ]
  const ctx = { get: (key) => key === 'mcpManager' ? { list: () => views } : undefined }
  assert.deepEqual(await readMcpServers(ctx), [
    { name: 'github', status: { status: 'connected' } },
    { name: 'slack', status: { status: 'pending' } },
    { name: 'linear', status: { status: 'needs_auth', error: 'Sign in first' }, integrationID: 'mcp:linear' },
    { name: 'db', status: { status: 'failed', error: 'connection refused' } },
    { name: 'old', status: { status: 'disabled' } },
    { name: 'closed', status: { status: 'disabled' } },
    { name: 'needs-key', status: { status: 'needs_auth', error: 'Missing FOO' } },
  ])
})

test('stored grants, API keys, DeepSeek account and configured env refs become Accounts', async () => {
  const records = [
    { key: 'llm-pi-ai/openai', kind: 'grant' },
    { key: 'llm-pi-ai/anthropic', kind: 'api-key' },
    { key: 'deepseek-account-platform/default', kind: 'grant' },
    { key: 'deepseek-account-platform/device', kind: 'api-key' },
    { key: 'some-connector/token', kind: 'grant' },
  ]
  const configuredRefs = new Set(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY'])
  const ctx = {
    get: (key) => {
      if (key === 'llm') {
        return {
          listProviders: async () => [{ id: 'openai', name: 'OpenAI' }, { id: 'deepseek-account', name: 'DeepSeek' }],
          listConfigurableProviders: async () => [
            { provider: 'openai', displayName: 'OpenAI', nativeAuth: { env: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'] } },
            { provider: 'anthropic', displayName: 'Anthropic', nativeAuth: { env: ['ANTHROPIC_API_KEY'] } },
          ],
        }
      }
      if (key === 'credentials') {
        return {
          listRecords: async () => records,
          describe: async (ref) => ({ configured: configuredRefs.has(ref), source: 'env' }),
        }
      }
      if (key === 'deepseekAccount') return { getState: async () => ({ status: 'credential-stored' }) }
      return undefined
    },
  }
  const result = await readIntegrations(ctx)
  assert.deepEqual(result, [
    {
      id: 'openai',
      name: 'OpenAI',
      connections: [
        { type: 'credential', method: 'oauth', label: 'default' },
        { type: 'env', name: 'OPENAI_API_KEY' },
      ],
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      connections: [
        { type: 'credential', method: 'key', label: 'default' },
        { type: 'env', name: 'ANTHROPIC_API_KEY' },
      ],
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      connections: [
        { type: 'credential', method: 'oauth', label: 'default' },
        { type: 'env', name: 'DEEPSEEK_API_KEY' },
      ],
    },
    {
      id: 'some-connector:token',
      name: 'some-connector',
      connections: [{ type: 'credential', method: 'oauth', label: 'token' }],
    },
  ])
})

test('session transfer keeps messages oldest-first and strips the notification callback capability', () => {
  const payload = {
    id: 'ses_export',
    title: 'Export me',
    time: { updated: 2000 },
    location: { directory: 'C:/work' },
    metadata: { notification: { always: true, callbackURL: 'https://relay.example/v2/notify/secret' } },
  }
  const rows = [
    { type: 'user', id: 'u1', text: 'Hello', time: { created: 1000 } },
    {
      type: 'assistant',
      id: 'a1',
      content: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'Running it' },
        { type: 'tool', id: 't1', name: 'bash', state: { status: 'completed', input: { command: 'echo hi' }, content: [{ type: 'text', text: 'hi' }] } },
      ],
    },
    { type: 'assistant', id: 'a2', content: [{ type: 'tool', id: 't2', name: 'read', state: { status: 'running', input: { file: 'a.txt' }, content: [] } }] },
  ]
  const transfer = buildSessionTransfer(payload, rows).data
  assert.deepEqual(transfer.info.metadata, { notification: { always: true } })
  assert.deepEqual(transfer.messages.map((message) => message.type), ['user', 'assistant', 'assistant'])
  assert.equal(transfer.messages[1].content[1].text, 'Running it')
  assert.equal(transfer.messages[1].content[2].state.input.command, 'echo hi')
  assert.equal(transfer.messages[2].content[0].state.status, 'streaming')
})

test('bridge serves Server Details, MCP actions, OAuth polling and session export', async (t) => {
  const calls = { restarted: [], signedOut: [], cancelled: [] }
  let attempt = undefined
  const views = [
    { name: 'github', configured: true, status: { state: 'connected', toolCount: 1 } },
    { name: 'linear', configured: true, status: { state: 'waiting-authorization', reason: 'missing', lastError: 'Sign in first' } },
  ]
  const ctx = {
    on: () => () => {},
    get: (key) => {
      if (key === 'mcpManager') {
        return {
          list: () => views.map((view) => view.name === 'linear' && attempt ? { ...view, authorization: attempt } : view),
          restart: async (name) => {
            calls.restarted.push(name)
            if (name === 'linear') attempt = { ...attempt, phase: 'authorized' }
          },
          signOut: async (name) => { calls.signedOut.push(name) },
          startAuthorization: async () => (attempt = { id: 'att_1', phase: 'waiting-browser', authorizationUrl: 'https://auth.example/start' }),
          cancelAuthorization: async (name, id) => { calls.cancelled.push([name, id]) },
        }
      }
      if (key === 'llm') {
        return {
          listProviders: async () => [{ id: 'deepseek-account', name: 'DeepSeek' }],
          listConfigurableProviders: async () => [],
        }
      }
      if (key === 'credentials') {
        return {
          listRecords: async () => [{ key: 'deepseek-account-platform/default', kind: 'grant' }],
          describe: async () => ({ configured: false }),
        }
      }
      if (key === 'deepseekAccount') return { getState: async () => ({ status: 'credential-stored' }) }
      return undefined
    },
  }
  const bridge = new OpenCodeBridge(ctx, {})
  t.after(() => bridge.dispose())
  bridge.tokens.set('test', { expiresAt: Date.now() + 60_000 })
  bridge.source.requireInternal = async () => 'internal-1'
  bridge.source.sessionPayload = async () => ({
    id: 'ses_export',
    title: 'Export me',
    time: { updated: 2000 },
    location: { directory: 'C:/work' },
  })
  bridge.rows = async () => [
    { type: 'assistant', id: 'a1', content: [{ type: 'text', text: 'Later' }] },
    { type: 'user', id: 'u1', text: 'Earlier' },
  ]
  await new Promise((resolve) => bridge.server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + bridge.server.address().port
  const call = async (path, options = {}) => {
    const response = await fetch(base + path, {
      ...options,
      headers: { Authorization: 'Bearer test', ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers },
    })
    const text = await response.text()
    return { status: response.status, data: text ? JSON.parse(text) : undefined }
  }

  const mcp = await call('/api/mcp')
  assert.equal(mcp.status, 200)
  assert.equal(mcp.data.data.length, 2)
  assert.equal(mcp.data.data[1].integrationID, 'mcp:linear')
  const integrations = await call('/api/integration')
  assert.equal(integrations.status, 200)
  assert.deepEqual(integrations.data.data, [
    { id: 'deepseek', name: 'DeepSeek', connections: [{ type: 'credential', method: 'oauth', label: 'default' }] },
  ])

  assert.equal((await call('/api/experimental/mcp/github/connect', { method: 'POST' })).status, 204)
  assert.equal((await call('/api/experimental/mcp/github/disconnect', { method: 'POST' })).status, 204)
  assert.deepEqual(calls.restarted, ['github'])
  assert.deepEqual(calls.signedOut, ['github'])

  const methods = await call('/api/integration/mcp%3Alinear')
  assert.deepEqual(methods.data.data.methods, [{ id: 'oauth', type: 'oauth' }])
  const start = await call('/api/integration/mcp%3Alinear/connect/oauth', { method: 'POST', body: '{}' })
  assert.equal(start.status, 200)
  assert.deepEqual(start.data.data, { attemptID: 'att_1', url: 'https://auth.example/start', instructions: '', mode: 'auto' })
  assert.equal((await call('/api/integration/mcp%3Alinear/connect/oauth/att_1')).data.data.status, 'pending')
  await call('/api/experimental/mcp/linear/connect', { method: 'POST' })
  assert.equal((await call('/api/integration/mcp%3Alinear/connect/oauth/att_1')).data.data.status, 'complete')
  assert.equal((await call('/api/integration/mcp%3Alinear/connect/oauth/att_1', { method: 'DELETE' })).status, 204)
  assert.deepEqual(calls.cancelled, [['linear', 'att_1']])

  const exported = await call('/api/experimental/session/ses_export/export')
  assert.equal(exported.status, 200)
  assert.equal(exported.data.data.info.title, 'Export me')
  assert.equal(exported.data.data.info.id, 'ses_export')
  assert.deepEqual(exported.data.data.messages.map((message) => message.type), ['user', 'assistant'])
  assert.equal(exported.data.data.messages[0].text, 'Earlier')
  assert.equal(exported.data.data.messages[1].content[0].text, 'Later')
})
