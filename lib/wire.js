import { createHash } from 'node:crypto'

/** Stable OpenCode-style public identity for a DSH SessionId. */
export function extSessionId(internalId) {
  return 'ses_' + createHash('sha256').update(String(internalId)).digest('hex').slice(0, 26)
}

export function projectIdFor(cwd) {
  return 'prj_' + createHash('sha1').update(String(cwd || '')).digest('hex').slice(0, 20)
}

export function projectPayload(cwd) {
  const canonical = String(cwd || '')
  const name = canonical.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || canonical
  return { id: projectIdFor(canonical), canonical, name }
}

export function modelRef(selection) {
  if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return undefined
  if (!selection.provider || !selection.model) return undefined
  const ref = { id: selection.model, providerID: selection.provider }
  if (selection.reasoningEffort) ref.variant = selection.reasoningEffort
  return ref
}

export function tokensFromUsage(usage) {
  if (!usage) return undefined
  const input = Number(usage.inputTokens) || 0
  const output = Number(usage.outputTokens) || 0
  const reasoning = Number(usage.reasoningTokens) || 0
  const read = Number(usage.cacheReadTokens) || 0
  const write = Number(usage.cacheWriteTokens) || 0
  if (input + output + reasoning + read + write === 0) return undefined
  return { input, output, reasoning, cache: { read, write } }
}

function parseArguments(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' ? value : { value }
  } catch {
    return { raw }
  }
}

function resultText(message) {
  return (message?.content || [])
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function imageReader(attachments) {
  const cache = new Map()
  return async (ref) => {
    if (!ref || !ref.attachmentId) return null
    if (cache.has(ref.attachmentId)) return cache.get(ref.attachmentId)
    let value = null
    try {
      const stored = attachments?.readImage ? await attachments.readImage(ref) : undefined
      const bytes = stored?.data instanceof ArrayBuffer ? new Uint8Array(stored.data) : stored?.data
      if (bytes) {
        const buffer = Buffer.from(bytes)
        const mediaType = stored?.ref?.mediaType || ref.mediaType
        value = {
          data: buffer.toString('base64'),
          mime: mediaType,
          name: stored?.ref?.name || ref.name,
          bytes: buffer.length,
          width: stored?.ref?.width ?? ref.width,
          height: stored?.ref?.height ?? ref.height,
        }
      }
    } catch {
      value = null
    }
    cache.set(ref.attachmentId, value)
    return value
  }
}

async function toolPart(block, result, created, readImage) {
  const text = resultText(result)
  const content = text ? [{ type: 'text', text }] : []
  for (const part of result?.content || []) {
    if (!part || part.type !== 'image') continue
    const image = await readImage(part.attachment)
    if (!image || !image.mime?.startsWith('image/')) continue
    content.push({
      type: 'file',
      mime: image.mime,
      uri: `data:${image.mime};base64,${image.data}`,
      ...(image.name ? { name: image.name } : {}),
      bytes: image.bytes,
      width: image.width,
      height: image.height,
    })
  }
  const state = {
    status: result ? (result.isError ? 'error' : 'completed') : 'running',
    input: parseArguments(block.arguments),
    content,
    metadata: {},
  }
  if (result?.isError) state.error = { type: 'tool_error', message: text || 'The tool call failed' }
  return {
    type: 'tool',
    id: block.id || '',
    name: block.name || 'tool',
    state,
    ...(typeof created === 'number' ? { time: { created } } : {}),
  }
}

/**
 * Turn DSH's derived conversation into the flat message list OpenCode Mobile reads.
 * DSH tool-result messages are folded into the tool part of the assistant message
 * that requested them.
 */
export async function buildTranscript(messages, events, attachments) {
  const info = new Map()
  for (const event of events || []) {
    if (!event || !event.data) continue
    if (event.type === 'user/message' && event.data.id) {
      info.set(event.data.id, { role: 'user', time: event.time })
    } else if (event.type === 'assistant/message' && event.data.message?.id) {
      info.set(event.data.message.id, {
        role: 'assistant',
        time: event.time,
        usage: event.data.usage,
      })
    } else if (event.type === 'tool/result' && event.data.message?.id) {
      info.set(event.data.message.id, { role: 'tool', time: event.time })
    }
  }

  const results = new Map()
  for (const message of messages || []) {
    if (message?.role !== 'tool') continue
    const callId = message.toolCallId || message.source?.callId
    if (callId) results.set(String(callId), message)
  }

  const readImage = imageReader(attachments)
  const out = []
  for (const message of messages || []) {
    if (!message) continue
    if (message.role === 'user' && message.source?.kind === 'user') {
      const payload = await userMessage(message, info.get(message.id), readImage)
      if (payload) out.push(payload)
    } else if (message.role === 'assistant') {
      const payload = await assistantMessage(message, info.get(message.id), results, readImage)
      if (payload) out.push(payload)
    }
  }
  return out
}

async function userMessage(message, eventInfo, readImage) {
  const images = []
  let unreadableImages = 0
  const files = []
  let text = ''
  for (const block of message.content || []) {
    if (!block) continue
    if (block.type === 'text' && typeof block.text === 'string') text += block.text
    else if (block.type === 'image') {
      const image = await readImage(block.attachment)
      if (image && image.mime?.startsWith('image/')) {
        images.push({
          data: image.data,
          mime: image.mime,
          ...(image.name ? { name: image.name } : {}),
          bytes: image.bytes,
          width: image.width,
          height: image.height,
        })
      } else {
        unreadableImages += 1
      }
    }
    else if (block.type === 'file') files.push(block.attachment?.name || '文件')
  }
  if (unreadableImages > 0) {
    text += `${text.trim() === '' ? '' : '\n'}[${unreadableImages} 张图片无法读取]`
  }
  if (files.length) text += (text.trim() ? '\n' : '') + '[附件] ' + files.join('、')
  if (text.trim() === '' && images.length === 0) return null
  const rpcId = typeof message.source?.rpcId === 'string' ? message.source.rpcId : ''
  const id = rpcId.startsWith('oc-mobile:') ? rpcId.slice('oc-mobile:'.length) : message.id
  const payload = { id, type: 'user', text }
  if (images.length > 0) payload.files = images
  if (typeof eventInfo?.time === 'number') payload.time = { created: eventInfo.time }
  return payload
}

async function assistantMessage(message, eventInfo, results, readImage) {
  const content = []
  let hasVisible = false
  for (const block of message.content || []) {
    if (!block) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      if (!block.text.trim()) continue
      content.push({ type: 'text', text: block.text })
      hasVisible = true
    } else if (block.type === 'reasoning' && typeof block.text === 'string') {
      if (!block.text.trim()) continue
      content.push({ type: 'reasoning', text: block.text })
      hasVisible = true
    } else if (block.type === 'tool-call') {
      const result = results.get(String(block.id))
      content.push(await toolPart(block, result, eventInfo?.time, readImage))
      hasVisible = true
    }
  }
  if (!hasVisible) return null
  const payload = { id: message.id, type: 'assistant', content }
  const ref = modelRef(message.source)
  if (ref) payload.model = ref
  const tokens = tokensFromUsage(eventInfo?.usage)
  if (tokens) payload.tokens = tokens
  if (typeof eventInfo?.time === 'number') payload.time = { created: eventInfo.time }
  return payload
}

/** Content of a still-streaming assistant attempt, for REST reconciliation. */
export function liveToMessage(live) {
  if (!live) return null
  const content = []
  for (const part of live.parts) {
    if (part.kind === 'text' && part.text.trim() !== '') {
      content.push({ type: 'text', text: part.text })
    } else if (part.kind === 'reasoning' && part.text.trim() !== '') {
      content.push({ type: 'reasoning', text: part.text })
    } else if (part.kind === 'tool') {
      let input = {}
      try {
        const parsed = JSON.parse(part.arguments || '{}')
        input = parsed && typeof parsed === 'object' ? parsed : { value: parsed }
      } catch {
        input = { raw: part.arguments || '' }
      }
      content.push({
        type: 'tool',
        id: part.id || '',
        name: part.name || 'tool',
        state: {
          status: 'running',
          input,
          content: [],
          metadata: {},
        },
      })
    }
  }
  const payload = {
    id: live.messageId,
    type: 'assistant',
    content,
    time: { created: live.startedAt },
  }
  if (live.model) payload.model = live.model
  if (live.tokens) payload.tokens = live.tokens
  return payload
}
