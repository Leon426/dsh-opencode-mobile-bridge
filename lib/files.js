import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { mkdir, open, rm, rmdir, realpath, lstat, opendir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { BridgeError } from './source.js'

const MAX = 64 * 1024 ** 2
const reject = (status = 403) => { throw new BridgeError(status, 'Invalid or unavailable file request') }
const safeName = s => typeof s === 'string' && s.length <= 240 && !/^[. ]|[. ]$|[<>:"/\\|?*\x00-\x1f]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) && s.length > 0
const inside = (base, file) => {
  const rel = path.relative(base, file)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}
// iOS resolves a Markdown link such as `/C:/Users/...` against a Windows base
// as `C:\C:\Users\...`. Collapse that duplicated drive before validating.
function windowsCompatible(s) {
  if (process.platform !== 'win32' || typeof s !== 'string') return s
  let value = /^\/[a-z]:[\\/]/i.test(s) ? s.slice(1) : s
  const doubled = /^([a-z]):[\\/]([a-z]):([\\/])/i.exec(value)
  if (doubled && doubled[1].toLowerCase() === doubled[2].toLowerCase()) {
    value = doubled[1] + ':' + doubled[3] + value.slice(doubled[0].length)
  }
  return value
}

function absolute(s) {
  s = windowsCompatible(s)
  if (typeof s !== 'string' || !path.isAbsolute(s) || /^[\\/]{2}/.test(s) || s.includes('\0') ||
      s.split(/[\\/]/).includes('..') || s.slice(path.parse(s).root.length).includes(':') ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(s))) reject()
  return path.resolve(s)
}

export class MobileFiles {
  constructor(roots, source) {
    this.source = source
    this.roots = roots.map(absolute)
    this.tmp = path.join(os.tmpdir(), 'dsh-mobile-' + randomUUID())
    this.pending = new Map()
  }

  async upload(request, target) {
    const file = absolute(target)
    const parts = path.relative(this.tmp, file).split(path.sep)
    if (parts.length !== 3 || parts[0] !== 'uploads' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(parts[1]) || !safeName(parts[2])) reject()
    if (Number(request.headers['content-length']) > MAX) reject(413)
    if (this.pending.size >= 32) reject(429)
    if (this.pending.has(file)) reject(409)
    this.pending.set(file, null)
    let handle
    try {
      this.ready ??= mkdir(this.tmp, { mode: 0o700 }).then(() => mkdir(path.join(this.tmp, 'uploads')))
      await this.ready
      await mkdir(path.dirname(file))
      handle = await open(file, 'wx', 0o600)
      let size = 0
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > MAX) reject(413)
        await handle.writeFile(chunk)
      }
      await handle.close()
      const timer = setTimeout(() => this.remove(file).catch(() => {}), 3600000)
      timer.unref()
      this.pending.set(file, timer)
      return { data: { path: target } }
    } catch (error) {
      if (handle) await handle.close()
      if (handle) await this.remove(file)
      else this.pending.delete(file)
      if (error instanceof BridgeError) throw error
      reject(error.code === 'EEXIST' ? 409 : 400)
    }
  }

  async remove(file) {
    clearTimeout(this.pending.get(file))
    this.pending.delete(file)
    await rm(file, { force: true })
    await rmdir(path.dirname(file)).catch(() => {})
  }

  async dispose() {
    if (!this.ready) return
    await this.ready
    await Promise.all([...this.pending.keys()].map(file => this.remove(file)))
    await rmdir(path.join(this.tmp, 'uploads'))
    await rmdir(this.tmp)
  }

  // A phone can supply any cwd on creation. Only DSH's durable workspace
  // membership and environment can confer project access, never that cwd alone.
  async projectRoot(id) {
    if (!id || !this.source) return
    try {
      const { ctx } = this.source
      const registry = ctx.get?.('workspaceRegistry')
      if (!registry || this.source.isArchived(id)) return
      const project = registry.list().find(w => w.sessionIds.includes(id))
      if (!project) return
      const root = absolute(registry.environments.mainDirectory(project.defaultEnvironmentId))
      if (root === path.parse(root).root || path.relative(os.homedir(), root) === '') return
      const header = ctx.agents?.get?.(id)?.session?.header
      const session = header || (await this.source.refresh()).find(row => row.sessionId === id)
      if (!session || session.parentSession || session.parentSessionId || session.origin === 'subagent') return
      const cwd = absolute(session.cwd)
      if (!inside(root, cwd) || (await lstat(root)).isSymbolicLink()) return
      await this.checked(cwd, root, root)
      return cwd
    } catch {
      // Missing registry, stale membership or unavailable directory: explicit roots only.
      return undefined
    }
  }

  // A phone can open every root session, and fs.read carries no session id.
  // Authorize its location against DSH's durable workspace membership instead
  // of the last session this credential happened to open.
  async readableProjects(directory) {
    const { ctx } = this.source
    const registry = ctx.get?.('workspaceRegistry')
    if (!registry?.list || !registry.environments?.mainDirectory) return []
    let summaries
    try { summaries = await this.source.refresh() } catch { return [] }
    const sessions = new Map()
    for (const summary of summaries || []) {
      if (!summary?.sessionId) continue
      sessions.set(String(summary.sessionId), {
        cwd: summary.cwd,
        parent: summary.parentSessionId || summary.parentSession,
        origin: summary.origin,
      })
    }
    for (const agent of ctx.agents?.list?.() || []) {
      const header = agent.session?.header
      if (header?.id) sessions.set(String(header.id), { cwd: header.cwd, parent: header.parentSession, origin: header.origin })
    }
    const candidates = new Map()
    for (const workspace of registry.list() || []) {
      let base
      try { base = absolute(registry.environments.mainDirectory(workspace.defaultEnvironmentId)) } catch { continue }
      if (base === path.parse(base).root || path.relative(os.homedir(), base) === '') continue
      for (const rawId of workspace.sessionIds || []) {
        const id = String(rawId)
        if (this.source.isArchived(id)) continue
        const session = sessions.get(id)
        if (!session || session.parent || session.origin === 'subagent') continue
        let cwd
        try {
          cwd = absolute(session.cwd)
          if (!inside(base, cwd) || !inside(cwd, directory)) continue
        } catch { continue }
        if (!candidates.has(cwd)) candidates.set(cwd, base)
      }
    }
    const roots = []
    for (const [cwd, base] of candidates) {
      try {
        if ((await lstat(base)).isSymbolicLink()) continue
        await this.checked(cwd, base, base)
        roots.push(cwd)
      } catch {}
    }
    // Prefer the most specific project when one session directory contains another.
    return roots.sort((a, b) => b.length - a.length)
  }

  async checked(input, base, project) {
    const file = absolute(input)
    const root = project && inside(project, file) ? project : this.roots.find(r => inside(r, file))
    if (!root || (base && !inside(base, file))) reject()
    const parts = path.relative(root, file).split(path.sep).filter(Boolean)
    if (parts.some(s => !safeName(s) || /^(node_modules|vendor)$/i.test(s))) reject()
    let current = root
    for (const segment of parts) {
      current = path.join(current, segment)
      if ((await lstat(current)).isSymbolicLink()) reject()
    }
    if (!inside(await realpath(root), await realpath(file))) reject()
    return file
  }

  async parts(ctx, sessionId, body, text) {
    const files = body.files ?? []
    const refs = body.metadata?.attachments ?? []
    if (!Array.isArray(files) || !Array.isArray(refs)) reject(400)
    const paths = new Set(refs.map(ref => ref?.path))
    for (const match of text.matchAll(/^Attached file: \x60([^\x60\r\n]+)\x60\r?$/gm)) {
      if (this.pending.has(path.resolve(match[1]))) paths.add(match[1])
    }
    if (files.length + paths.size > 16) reject(413)
    const result = []
    let project
    let total = 0
    const stage = async (name, data, bytes) => {
      if ((total += bytes) > MAX) reject(413)
      const service = ctx.get?.('fileUploads')
      if (!service?.uploadStream) throw new BridgeError(501, 'DSH file uploads unavailable')
      const { receiptId } = await service.uploadStream({ name, sessionId, data })
      if (!receiptId) reject(422)
      result.push({ type: 'file', receiptId })
    }
    const stagePath = async file => {
      const stat = await lstat(file)
      if (!stat.isFile() || stat.size > MAX) reject(413)
      const handle = await open(file, 'r')
      try { await stage(path.basename(file), handle.createReadStream(), stat.size) }
      finally { await handle.close() }
    }
    for (const item of files) {
      const uri = item?.uri
      if (typeof uri !== 'string') reject(400)
      if (uri.startsWith('file:')) {
        if (!/^file:\/\/\//.test(uri) || /^file:\/\/\/[\\/]/.test(uri)) reject(400)
        project ??= await this.projectRoot(sessionId)
        if (!project && !this.roots.length) reject(400)
        try {
          await stagePath(await this.checked(fileURLToPath(uri), undefined, project))
        } catch (error) {
          if (error instanceof BridgeError) throw error
          reject(error.code === 'ENOENT' ? 404 : 400)
        }
        continue
      }
      const m = /^data:([\w.+-]+\/[\w.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(uri)
      if (!m || m[2].replace(/=+$/, '').length % 4 === 1 || (m[2].includes('=') && m[2].length % 4)) reject(400)
      const name = item.name || 'attachment'
      if (!safeName(name)) reject(400)
      const mediaType = m[1].toLowerCase().replace(/^image\/jpg$/, 'image/jpeg')
      if (/^image\/(png|jpeg|webp|gif)$/.test(mediaType)) {
        result.push({ type: 'image', mediaType, data: m[2], ...(item.name ? { name } : {}) })
      } else {
        const bytes = Buffer.from(m[2], 'base64')
        await stage(name, (async function* () { yield bytes })(), bytes.length)
      }
    }
    for (const raw of paths) {
      const file = absolute(raw)
      if (!this.pending.get(file)) reject()
      await stagePath(file)
    }
    return result
  }

  // Strip only reference lines already converted to DSH file receipts.
  promptText(text) {
    return text.split(/\r?\n/).filter(line => {
      const match = /^Attached file: \x60([^\x60\r\n]+)\x60$/.exec(line)
      return !match || !this.pending.get(path.resolve(match[1]))
    }).join('\n')
  }

  async browse(url, request, response, headers, json) {
    const q = url.searchParams
    const machine = url.pathname.includes('/machine/')
    const raw = q.get('path') || ''
    const prefix = machine ? /^(win|mac|lnx|[a-z][a-z0-9-]{1,62}):/i.exec(raw)?.[0] : ''
    if (machine && (!prefix || prefix === 'local:')) reject(400)
    const directory = absolute(machine ? raw.slice(prefix.length).replace(/^~(?=[\\/]|$)/, () => os.homedir()) : q.get('location[directory]'))
    const project = (await this.readableProjects(directory))[0]
    await this.checked(directory, undefined, project)
    if ((machine && url.pathname.endsWith('/list')) || url.pathname === '/api/fs/find') {
      const limit = Math.max(1, Math.min(500, Number(q.get('limit')) || 100))
      const term = (q.get('query') || '').toLowerCase()
      const filesOnly = q.get('type') === 'file'
      const data = []
      const queue = [[directory, 0]]
      let remaining = 10000
      while (queue.length && remaining > 0 && data.length < limit) {
        const [dir, depth] = queue.shift()
        await this.checked(dir, directory, project)
        for await (const entry of await opendir(dir)) {
          if (--remaining < 0 || data.length >= limit) break
          if (!safeName(entry.name) || /^(node_modules|vendor)$/i.test(entry.name) || !(entry.isDirectory() || entry.isFile())) continue
          const file = path.join(dir, entry.name)
          const rel = path.relative(directory, file).replaceAll('\\', '/')
          if (machine) data.push({ path: prefix + file.replaceAll('\\', '/'), type: entry.isDirectory() ? 'directory' : 'file' })
          else if (entry.isDirectory()) {
            if (!filesOnly && rel.toLowerCase().includes(term)) data.push({ path: rel + '/' })
            if (depth < 8) queue.push([file, depth + 1])
          } else if (rel.toLowerCase().includes(term)) data.push({ path: rel })
        }
      }
      return json(machine ? { data } : { location: { directory }, data })
    }
    let file = directory
    if (!machine) {
      let rel
      try { rel = decodeURIComponent(url.pathname.slice('/api/fs/read/'.length)) } catch { reject(400) }
      if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..') || rel.includes(':')) reject()
      file = await this.checked(path.resolve(directory, rel), directory, project)
    }
    if (!(await lstat(file)).isFile()) reject(404)
    const handle = await open(file, 'r')
    try {
      const { size } = await handle.stat()
      const range = request.headers.range
      let start = 0, end = size - 1
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range)
        if (m && m[1]) {
          start = Number(m[1])
          if (m[2]) end = Math.min(end, Number(m[2]))
        } else if (m && m[2]) start = Math.max(0, size - Number(m[2]))
        else start = size
        if (start > end) {
          response.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size })
          return response.end()
        }
      }
      if (end - start + 1 > MAX) reject(413)
      const types = { __proto__: null, png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', txt:'text/plain', md:'text/markdown', pdf:'application/pdf', mp4:'video/mp4', mp3:'audio/mpeg' }
      response.writeHead(range ? 206 : 200, { ...headers, 'Accept-Ranges': 'bytes',
        'Content-Type': types[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream',
        'Content-Disposition': 'attachment', 'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Length': end - start + 1, ...(range ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}) })
      if (!size) return response.end()
      await pipeline(handle.createReadStream({ start, end }), response)
    } finally { await handle.close() }
  }
}
