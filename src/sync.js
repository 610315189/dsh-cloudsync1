import { mkdir, writeFile, rename, readdir, unlink } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { buildExport, applyImportPlan } from './bundle.js'
import { decryptPayload } from './crypto.js'

function resolvePassphrase(config) {
  const envName = config.passphraseEnv || 'DSH_CLOUDSYNC_PASSPHRASE'
  const fromEnv = process.env[envName]
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  if (config.passphraseFile) {
    try {
      const t = readFileSync(config.passphraseFile, 'utf8').trim()
      if (t) return t
    } catch {}
  }
  return ''
}

/**
 * One-click sync over a shared folder.
 *
 * Protocol: every machine writes ONE packet named `<deviceId>.dshcs` into the
 * shared folder. On sync we (1) pull every OTHER machine's packet and apply only
 * safe additions/fast-forwards, reporting conflicts without merging, then
 * (2) push our own current state as our packet. Each machine keeps its own
 * divergent copy and every divergence is reported, per the "keep both, report only" policy.
 */
export async function oneClickSync(ctx, config, options = {}) {
  const sharedDir = options.sharedDir || config.sharedDir
  if (!sharedDir) throw new Error('未配置 sharedDir：请填写两台机器共享的网盘文件夹路径')
  const deviceId = options.deviceId || config.deviceId || hostname()
  await mkdir(sharedDir, { recursive: true })

  const myPacket = join(sharedDir, `${deviceId}.dshcs`)
  const report = {
    deviceId,
    sharedDir,
    pulled: [],
    pushed: null,
    conflicts: [],
    localAhead: [],
    skipped: [],
  }

  // ---- Phase 1: pull from every other device ----
  if (!options.pushOnly) {
    let files = []
    try { files = await readdir(sharedDir) } catch { files = [] }
    const packets = files.filter(f => f.endsWith('.dshcs') && f !== `${deviceId}.dshcs`)

    const passphrase = resolvePassphrase(config)
    for (const file of packets) {
      const full = join(sharedDir, file)
      try {
        const raw = readFileSync(full)
        const payload = JSON.parse(decryptPayload(raw, passphrase))
        if (payload.source === deviceId) continue // our own stale packet under another name

        const result = await applyImportPlan(ctx, config, full, { restoreAttachments: true })
        const created = result.results.filter(r => r.status === 'created').length
        const appended = result.results.reduce((n, r) => n + (r.appended || 0), 0)
        const errors = result.results.filter(r => r.status === 'error')
        report.pulled.push({
          from: payload.source || file,
          packet: file,
          created,
          appended,
          attachments: result.attachments || [],
          errors,
        })
        for (const r of result.results) {
          if (r.action === 'conflict') report.conflicts.push({ session: r.id, from: payload.source, reason: r.reason })
          if (r.action === 'local-ahead') report.localAhead.push({ session: r.id, from: payload.source, reason: r.reason })
          if (r.status === 'error') report.skipped.push({ session: r.id, reason: r.reason })
        }
      } catch (error) {
        report.skipped.push({ packet: file, reason: String(error?.message || error) })
      }
    }
  }

  // ---- Phase 2: push our current state ----
  if (!options.pullOnly) {
    const tmp = `${myPacket}.${process.pid}.tmp`
    try {
      report.pushed = await buildExport(ctx, config, tmp)
      await rename(tmp, myPacket)
      report.pushed.packet = myPacket
    } catch (error) {
      await unlink(tmp).catch(() => {})
      report.skipped.push({ phase: 'push', reason: String(error?.message || error) })
    }
  }

  report.summary = {
    pulledFrom: report.pulled.length,
    sessionsCreated: report.pulled.reduce((n, p) => n + p.created, 0),
    eventsAppended: report.pulled.reduce((n, p) => n + p.appended, 0),
    conflicts: report.conflicts.length,
    localAhead: report.localAhead.length,
    pushSessions: report.pushed?.sessions ?? 0,
  }
  return report
}

export function defaultDeviceId() {
  return hostname()
}
