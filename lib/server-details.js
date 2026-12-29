/**
 * Map DSH's MCP manager and credential stores to the two OpenCode endpoints
 * the mobile Server Details page reads: GET /api/mcp and GET /api/integration.
 */

function service(ctx, name) {
  try {
    return ctx.get?.(name) ?? ctx[name]
  } catch {
    return undefined
  }
}

function mcpError(status) {
  if (!status || typeof status !== 'object') return undefined
  if (typeof status.lastError === 'string' && status.lastError !== '') return status.lastError
  if (status.result && typeof status.result === 'object') {
    if (typeof status.result.cleanupError === 'string' && status.result.cleanupError !== '') return status.result.cleanupError
    if (status.result.closeConfirmed === false) return 'MCP server cleanup was not confirmed'
  }
  switch (status.reason) {
    case 'load': return 'MCP server failed to load'
    case 'cleanup': return 'MCP server cleanup failed'
    case 'gave-up': return 'MCP server gave up reconnecting'
    case 'reconnect-disabled': return 'MCP reconnection is disabled'
    case 'unclosed-generation': return 'MCP connection was not closed'
    default: return undefined
  }
}

export function mcpServerPayload(view) {
  const state = view?.status?.state
  const status = state === 'connected' ? 'connected'
    : state === 'disabled' || state === 'closed' ? 'disabled'
      : state === 'connecting' || state === 'reconnecting' ? 'pending'
        : state === 'waiting-credentials' || state === 'waiting-authorization' ? 'needs_auth'
          : state === 'failed' ? 'failed'
            : typeof state === 'string' ? state : 'disabled'
  const payload = {
    name: String(view?.name || ''),
    status: { status },
  }
  const error = mcpError(view?.status)
  if (error) payload.status.error = error
  if (state === 'waiting-authorization') payload.integrationID = `mcp:${view.name}`
  return payload
}

export async function readMcpServers(ctx) {
  try {
    const manager = service(ctx, 'mcpManager')
    if (typeof manager?.list !== 'function') return []
    const views = await manager.list()
    return (Array.isArray(views) ? views : [])
      .filter((view) => view && view.configured !== false && typeof view.name === 'string' && view.name !== '')
      .map(mcpServerPayload)
  } catch {
    return []
  }
}

const NAMES = new Map([
  ['deepseek-official', 'DeepSeek'],
  ['deepseek-account', 'DeepSeek'],
  ['deepseek-account-platform', 'DeepSeek'],
  ['deepseek', 'DeepSeek'],
])

function providerName(id, active, configurable) {
  const found = active.find((item) => item?.id === id) || configurable.find((item) => item?.provider === id)
  const name = found?.displayName || found?.name
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : NAMES.get(id) || id
}

export async function readIntegrations(ctx) {
  const integrations = new Map()
  const add = (id, name, connection) => {
    if (typeof id !== 'string' || id === '' || typeof name !== 'string' || name === '') return
    let item = integrations.get(id)
    if (!item) {
      item = { id, name, connections: [] }
      integrations.set(id, item)
    }
    const key = JSON.stringify(connection)
    if (!item.connections.some((existing) => JSON.stringify(existing) === key)) item.connections.push(connection)
  }

  const llm = service(ctx, 'llm')
  let active = []
  let configurable = []
  try { if (typeof llm?.listProviders === 'function') active = await llm.listProviders() || [] } catch {}
  try { if (typeof llm?.listConfigurableProviders === 'function') configurable = await llm.listConfigurableProviders() || [] } catch {}
  if (!Array.isArray(active)) active = []
  if (!Array.isArray(configurable)) configurable = []

  const credentials = service(ctx, 'credentials')
  if (typeof credentials?.listRecords === 'function') {
    try {
      const records = await credentials.listRecords()
      for (const record of Array.isArray(records) ? records : []) {
        const key = typeof record?.key === 'string' ? record.key : ''
        const slash = key.indexOf('/')
        if (slash < 1) continue
        const scope = key.slice(0, slash)
        const id = key.slice(slash + 1)
        const method = record.kind === 'grant' ? 'oauth' : 'key'
        if (scope === 'deepseek-account-platform') {
          // The device record is internal; only the account grant is a sign-in.
          if (id === 'default') add('deepseek', 'DeepSeek', { type: 'credential', method: 'oauth', label: 'default' })
          continue
        }
        if (scope === 'llm-pi-ai') {
          add(id, providerName(id, active, configurable), { type: 'credential', method, label: 'default' })
          continue
        }
        add(`${scope}:${id}`, providerName(scope, active, configurable), { type: 'credential', method, label: id || 'default' })
      }
    } catch {}
  }

  try {
    const account = service(ctx, 'deepseekAccount')
    if (typeof account?.getState === 'function') {
      const state = await account.getState()
      if (state?.status === 'credential-stored') {
        add('deepseek', 'DeepSeek', { type: 'credential', method: 'oauth', label: 'default' })
      }
    }
  } catch {}

  if (typeof credentials?.describe === 'function') {
    for (const provider of configurable) {
      if (!provider || typeof provider.provider !== 'string') continue
      const refs = Array.isArray(provider.nativeAuth?.env) ? provider.nativeAuth.env : []
      for (const ref of refs) {
        if (typeof ref !== 'string' || ref === '') continue
        try {
          const info = await credentials.describe(ref)
          if (info?.configured) {
            add(provider.provider, providerName(provider.provider, active, configurable), { type: 'env', name: ref })
          }
        } catch {}
      }
    }
    try {
      const info = await credentials.describe('DEEPSEEK_API_KEY')
      if (info?.configured) add('deepseek', 'DeepSeek', { type: 'env', name: 'DEEPSEEK_API_KEY' })
    } catch {}
  }

  return [...integrations.values()]
}
