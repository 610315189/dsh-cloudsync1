import { mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import {
  listLocalSessions, collectAttachmentRefs, commonPrefixLength,
  toCanonical, fromCanonical, sha256, normPath,
} from './sessions.js'
import { encryptPayload, decryptPayload } from './crypto.js'

const MANIFEST_VERSION = 2

function defaultPassphrase(config) {
  // Primary: environment variable (same key on both machines).
  const envName = config.passphraseEnv || 'DSH_CLOUDSYNC_PASSPHRASE'
  const fromEnv = process.env[envName]
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  // Fallback: passphrase file, so a Desktop app does not need a restart to pick up the key.
  if (config.passphraseFile) {
    try {
      const text = readFileSync(config.passphraseFile, 'utf8').trim()
      if (text) return text
    } catch {}
  }
  return ''
}

function filterSessions(sessions, config) {
  const allowed = Array.isArray(config.sessionFilter) ? config.sessionFilter.map(normPath) : []
  if (allowed.length === 0) return sessions
  return sessions.filter(s => allowed.includes(normPath(s.header?.cwd)))
}

/** Rebuild the full ordered event array from a packet entry (v1 stores one array). */
function remoteEvents(entry) {
  if (Array.isArray(entry.events)) return entry.events
  // Backward compatibility with the broken v1 layout that split structural/content:
  // restore original order by seq, which is the log's authoritative ordering.
  const all = [...(entry.structural || []), ...(entry.content || [])]
  return all.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
}

function mapEventCwd(event, mapper) {
  if (!event || typeof event !== 'object') return event
  let out = event
  if (event.type === 'working-directory/change' && event.data && typeof event.data === 'object') {
    const d = event.data
    if (typeof d.path === 'string') out = { ...out, data: { ...d, path: mapper(d.path) } }
    if (typeof d.cwd === 'string') out = { ...out, data: { ...d, cwd: mapper(d.cwd) } }
  }
  return out
}

/**
 * Build an encrypted export packet from all locally stored sessions.
 * Stores canonical cwd paths (via pathMap) instead of machine-local absolute paths.
 *
 * IMPORTANT: the event log is append-only and seq-ordered. Events are stored as
 * ONE ordered array; never split and re-concatenate them, or the log becomes
 * semantically invalid.
 */
export async function buildExport(ctx, config, outputPath) {
  const passphrase = defaultPassphrase(config)
  if (!passphrase) throw new Error(`未设置同步口令（passphraseFile 或 ${config.passphraseEnv || 'DSH_CLOUDSYNC_PASSPHRASE'}）`)

  const sessions = filterSessions(await listLocalSessions(ctx), config)
  const entries = []
  const warnings = []
  const attachmentIds = new Set()

  for (const session of sessions) {
    if (session.error) { warnings.push(`会话 ${session.id} 读取失败：${session.error}`); continue }
    const header = { ...session.header }
    if (header.cwd) header.cwd = toCanonical(header.cwd, config.pathMap)
    // Keep the exact original order and every event, including metadata events.
    const events = session.events.map(e => mapEventCwd(e, (p) => toCanonical(p, config.pathMap)))
    for (const e of events) {
      for (const ref of collectAttachmentRefs(e)) attachmentIds.add(ref.attachmentId)
    }
    entries.push({
      id: session.id,
      header,
      inheritedEventCount: session.inheritedEventCount,
      events,
      eventHash: sha256(JSON.stringify(events)),
      eventCount: events.length,
    })
  }

  const attachments = []
  if (config.includeAttachments !== false && attachmentIds.size > 0) {
    const attachmentsSvc = ctx.get('attachments')
    if (!attachmentsSvc) {
      warnings.push('未挂载 attachments 服务，附件未纳入同步包')
    } else {
      for (const id of attachmentIds) {
        try {
          const meta = await resolveAttachment(id)
          if (!meta) { warnings.push(`附件 ${id} 未找到文件`); continue }
          const data = await readFile(meta.path)
          attachments.push({ id, path: meta.rel, data: data.toString('base64') })
        } catch (error) {
          warnings.push(`附件 ${id} 读取失败：${String(error?.message || error)}`)
        }
      }
    }
  }

  const payload = {
    manifestVersion: MANIFEST_VERSION,
    createdAt: Date.now(),
    source: config.deviceId || 'unknown-device',
    sessions: entries,
    attachments,
    warnings,
  }
  const packet = encryptPayload(JSON.stringify(payload), passphrase)
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, packet)
  return {
    outputPath,
    sessions: entries.length,
    attachments: attachments.length,
    warnings,
    bytes: packet.length,
  }
}

async function resolveAttachment(id) {
  const base = join(process.env.USERPROFILE || homedir(), '.dsh', 'attachments', 'v1', 'objects')
  const prefix = id.slice(0, 2)
  const path = join(base, prefix, id)
  try {
    await stat(path)
    return { path, rel: `${prefix}/${id}` }
  } catch {
    return null
  }
}

/**
 * Read and decrypt a packet, then compare it against local sessions.
 * Returns a plan; does NOT mutate local state. Conflict resolution is "report only".
 */
export async function buildImportPlan(ctx, config, inputPath) {
  const passphrase = defaultPassphrase(config)
  if (!passphrase) throw new Error(`未设置同步口令（passphraseFile 或 ${config.passphraseEnv || 'DSH_CLOUDSYNC_PASSPHRASE'}）`)
  const raw = await readFile(inputPath)
  const payload = JSON.parse(decryptPayload(raw, passphrase))
  if (payload.manifestVersion !== MANIFEST_VERSION) {
    throw new Error(`不支持的同步包版本 ${payload.manifestVersion}`)
  }

  const local = await listLocalSessions(ctx)
  const localById = new Map(local.map(s => [s.id, s]))
  const plan = []

  for (const remote of payload.sessions) {
    const localSession = localById.get(remote.id)
    if (!localSession) {
      plan.push({ action: 'add', id: remote.id, reason: '本地不存在该会话', remote })
      continue
    }
    if (localSession.error) {
      plan.push({ action: 'conflict', id: remote.id, reason: `本地会话读取失败：${localSession.error}`, remote })
      continue
    }
    const localEvents = localSession.events
    const incoming = remoteEvents(remote).map(e => mapEventCwd(e, (p) => fromCanonical(p, config.pathMap)))
    const prefix = commonPrefixLength(localEvents, incoming)
    const localHash = sha256(JSON.stringify(localEvents))
    const remoteHash = sha256(JSON.stringify(incoming))
    if (localHash === remoteHash) {
      plan.push({ action: 'identical', id: remote.id, reason: '内容一致', remote })
    } else if (prefix === localEvents.length && incoming.length > localEvents.length) {
      plan.push({ action: 'fast-forward', id: remote.id, reason: `远端是本地的严格扩展（前缀 ${prefix}）`, remote })
    } else if (prefix === incoming.length && localEvents.length > incoming.length) {
      plan.push({ action: 'local-ahead', id: remote.id, reason: `本地比远端更新（前缀 ${prefix}），保留双方`, remote })
    } else {
      plan.push({ action: 'conflict', id: remote.id, reason: `双方分叉于 seq ${prefix}，保留双方并只报告`, remote })
    }
  }

  return {
    source: payload.source,
    createdAt: payload.createdAt,
    items: plan,
    attachmentCount: payload.attachments?.length || 0,
    packetWarnings: payload.warnings || [],
  }
}

/**
 * Apply only 'add' and 'fast-forward' actions; conflicts and local-ahead are
 * preserved and reported only, per the user's chosen policy.
 */
export async function applyImportPlan(ctx, config, inputPath, options = {}) {
  const passphrase = defaultPassphrase(config)
  if (!passphrase) throw new Error(`未设置同步口令（passphraseFile 或 ${config.passphraseEnv || 'DSH_CLOUDSYNC_PASSPHRASE'}）`)
  const raw = await readFile(inputPath)
  const payload = JSON.parse(decryptPayload(raw, passphrase))
  const plan = await buildImportPlan(ctx, config, inputPath)

  const persistence = ctx.get('sessionPersistence')
  if (!persistence) throw new Error('当前 profile 未挂载 sessionPersistence 服务')

  const results = []
  for (const item of plan.items) {
    if (item.action !== 'add' && item.action !== 'fast-forward') {
      results.push({ id: item.id, action: item.action, status: 'skipped', reason: item.reason })
      continue
    }
    const remote = item.remote
    const header = { ...remote.header }
    if (header.cwd) header.cwd = fromCanonical(header.cwd, config.pathMap)
    const events = remoteEvents(remote).map(e => mapEventCwd(e, (p) => fromCanonical(p, config.pathMap)))

    if (item.action === 'fast-forward') {
      const local = await listLocalSessions(ctx).then(list => list.find(s => s.id === item.id))
      const prefix = commonPrefixLength(local.events, events)
      const suffix = events.slice(prefix)
      let handle
      try {
        handle = await persistence.open(item.id, 'write')
        if (suffix.length > 0) await handle.append(suffix)
        await handle.flush()
        results.push({ id: item.id, action: item.action, status: 'appended', appended: suffix.length })
      } catch (error) {
        results.push({ id: item.id, action: item.action, status: 'error', reason: String(error?.message || error) })
      } finally {
        if (handle) await handle.close().catch(() => {})
      }
      continue
    }

    let handle
    try {
      handle = await persistence.create(header, {
        inheritedEventCount: remote.inheritedEventCount || 0,
      })
      if (events.length > 0) await handle.append(events)
      await handle.flush()
      results.push({ id: item.id, action: item.action, status: 'created', events: events.length })
    } catch (error) {
      results.push({ id: item.id, action: item.action, status: 'error', reason: String(error?.message || error) })
    } finally {
      if (handle) await handle.close().catch(() => {})
    }
  }

  // Restore attachments that are referenced by imported sessions but absent locally.
  const attachmentResults = []
  if (options.restoreAttachments !== false && payload.attachments?.length) {
    const base = join(process.env.USERPROFILE || homedir(), '.dsh', 'attachments', 'v1', 'objects')
    for (const att of payload.attachments) {
      if (typeof att.id !== 'string' || typeof att.data !== 'string') continue
      const prefix = att.id.slice(0, 2)
      const target = join(base, prefix, att.id)
      try {
        await stat(target)
        attachmentResults.push({ id: att.id, status: 'exists' })
      } catch {
        try {
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, Buffer.from(att.data, 'base64'))
          attachmentResults.push({ id: att.id, status: 'restored' })
        } catch (error) {
          attachmentResults.push({ id: att.id, status: 'error', reason: String(error?.message || error) })
        }
      }
    }
  }

  return { results, attachments: attachmentResults }
}
