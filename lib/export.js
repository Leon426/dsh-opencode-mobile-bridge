/**
 * Build the server's session-transfer payload from the bridge transcript.
 * OpenCode Mobile formats Markdown on the phone from these messages, and
 * returns the transfer object unchanged for JSON exports.
 */
export function buildSessionTransfer(payload, rows) {
  const info = { ...payload }
  if (info.metadata && typeof info.metadata === 'object') {
    const metadata = { ...info.metadata }
    if (metadata.notification && typeof metadata.notification === 'object') {
      const notification = { ...metadata.notification }
      delete notification.callbackURL
      if (Object.keys(notification).length > 0) metadata.notification = notification
      else delete metadata.notification
    }
    if (Object.keys(metadata).length > 0) info.metadata = metadata
    else delete info.metadata
  }

  const messages = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue
    if (row.type === 'user' || row.type === 'shell') {
      messages.push({ ...row })
      continue
    }
    if (row.type !== 'assistant') continue
    const content = []
    for (const part of Array.isArray(row.content) ? row.content : []) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'tool') {
        const state = part.state && typeof part.state === 'object' ? { ...part.state } : {}
        if (state.status === 'running') state.status = 'streaming'
        content.push({ ...part, state })
      } else if (part.type === 'text' || part.type === 'reasoning') {
        content.push({ ...part })
      }
    }
    messages.push({ ...row, content })
  }
  return { data: { info, messages } }
}
