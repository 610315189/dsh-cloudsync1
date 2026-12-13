import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Normalize a Windows/abs path for comparison, without touching the filesystem. */
export function normPath(p) {
  if (typeof p !== 'string') return ''
  return p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

/**
 * Apply the configured pathMap (local absolute path prefix -> canonical key).
 * The mapping is BIDIRECTIONAL on import: canonical -> this machine's local path.
 */
export function toCanonical(cwd, pathMap) {
  const n = normPath(cwd)
  for (const entry of pathMap || []) {
    if (!entry || !entry.local || !entry.canonical) continue
    const local = normPath(entry.local)
    if (n === local || n.startsWith(local + '\\')) {
      const canonicalBase = String(entry.canonical).replace(/\\/g, '/').replace(/\/+$/, '')
      const rest = n.slice(local.length).replace(/\\/g, '/').replace(/^\/+/, '')
      return rest ? `${canonicalBase}/${rest}` : canonicalBase
    }
  }
  return cwd
}

export function fromCanonical(cwd, pathMap) {
  if (typeof cwd !== 'string') return cwd
  const n = normPath(cwd)
  for (const entry of pathMap || []) {
    if (!entry || !entry.local || !entry.canonical) continue
    const canonicalBase = normPath(entry.canonical)
    if (n === canonicalBase || n.startsWith(canonicalBase + '\\')) {
      const localBase = String(entry.local).replace(/\\/g, '\\').replace(/\\+$/, '')
      const rest = n.slice(canonicalBase.length).replace(/\\/g, '/').replace(/^\/+/, '')
      return rest ? `${localBase}\\${rest.replace(/\//g, '\\')}` : localBase
    }
  }
  return cwd
}

/** Read all decodeable sessions from the host's session store via ctx.sessionPersistence. */
export async function listLocalSessions(ctx) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) throw new Error('当前 profile 未挂载 sessionPersistence 服务')
  const snapshots = await persistence.list()
  const out = []
  for (const snap of snapshots) {
    const header = snap.header
    let handle
    try {
      handle = await persistence.open(header.id, 'read')
      const result = await handle.read(0)
      const headerLine = result.events.find(e => e.type === 'session')
      out.push({
        id: header.id,
        header: normalizeHeader(header),
        inheritedEventCount: handle.inheritedEventCount,
        events: result.events,
        headerLine: headerLine || null,
        eventCount: result.events.length,
      })
    } catch (error) {
      out.push({
        id: header.id,
        header: normalizeHeader(header),
        error: String(error?.message || error),
      })
    } finally {
      if (handle) await handle.close().catch(() => {})
    }
  }
  return out
}

function normalizeHeader(header) {
  if (!header) return header
  return {
    version: header.version,
    id: header.id,
    createdAt: header.createdAt,
    cwd: header.cwd,
    parentSession: header.parentSession,
    isSeeded: header.isSeeded,
    origin: header.origin,
    delegationDepth: header.delegationDepth,
    agentPreset: header.agentPreset,
  }
}

/** Collect attachment refs embedded in session events for a bounded manifest. */
export function collectAttachmentRefs(event) {
  const refs = []
  const visit = (value) => {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) { for (const v of value) visit(v); return }
    if (value.type === 'image' && value.attachment && value.attachment.attachmentId) {
      refs.push({ kind: 'image', ...value.attachment }); return
    }
    if (value.type === 'file' && value.attachment && value.attachment.attachmentId) {
      refs.push({ kind: 'file', ...value.attachment }); return
    }
    for (const key of Object.keys(value)) visit(value[key])
  }
  visit(event.data)
  return refs
}

/** Verify the two logs are prefix-compatible (same seq/type/time order). */
export function commonPrefixLength(localEvents, remoteEvents) {
  let i = 0
  while (i < localEvents.length && i < remoteEvents.length) {
    const a = localEvents[i], b = remoteEvents[i]
    if (a.type !== b.type || a.seq !== b.seq || a.time !== b.time) break
    if (sha256(JSON.stringify(a.data ?? null)) !== sha256(JSON.stringify(b.data ?? null))) break
    i++
  }
  return i
}
