import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, stat, readdir, rename, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join, dirname, basename, normalize, isAbsolute, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { listLocalSessions, collectAttachmentRefs, commonPrefixLength, normPath } from './sessions.js'
import { encryptBytes, decryptBytes } from './crypto.js'

const PACKAGE_VERSION = 1
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB safety guard
const EXCLUDE_DIRS = new Set(['node_modules', '.git', '.cache', 'dist', 'build', 'dsh-cloudsync', 'dsh-cloudsync-packets'])

function passphrase(config) {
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

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** Recursively list files under a workspace, applying a simple exclusion and size guard. */
async function listWorkspaceFiles(root, maxBytes) {
  const files = []
  let total = 0
  const walk = async (dir, rel) => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const e of entries) {
      const full = join(dir, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (EXCLUDE_DIRS.has(e.name)) continue
        await walk(full, r)
      } else if (e.isFile()) {
        const st = await stat(full)
        total += st.size
        if (total > maxBytes) throw new Error(`工作区文件总量超过安全上限 ${Math.round(maxBytes / 1024 / 1024)} MB，请先清理或调高 maxPackageBytes`)
        files.push({ path: r, size: st.size, mtimeMs: st.mtimeMs })
      }
    }
  }
  await walk(root, '')
  return files
}

/**
 * Package one workspace (its files, sessions, and referenced attachments) into
 * a single encrypted installer file. The package is portable: it stores paths
 * relative to the workspace and a logical workspace key, not machine paths.
 */
export async function packWorkspace(ctx, config, options) {
  const cwd = options.cwd ? resolve(options.cwd) : (ctx.get('workingDirectory')?.defaultDirectory || process.cwd())
  const title = options.title || basename(cwd)
  const maxBytes = options.maxPackageBytes || config.maxPackageBytes || DEFAULT_MAX_BYTES
  const outputPath = options.outputPath
    ? resolve(options.outputPath)
    : join(resolve(config.bundleDir || join(homedir(), 'dsh-cloudsync-packets')), `workspace-${sanitize(title)}-${Date.now()}.dshwsp`)

  const key = options.workspaceKey || title
  const filesMeta = await listWorkspaceFiles(cwd, maxBytes)
  const files = []
  for (const f of filesMeta) {
    files.push({ path: f.path, size: f.size, mtimeMs: f.mtimeMs, data: (await readFile(join(cwd, f.path))).toString('base64') })
  }

  // Sessions belonging to this workspace, identified by header.cwd.
  const all = await listLocalSessions(ctx)
  const normCwd = normPath(cwd)
  const sessions = all.filter(s => !s.error && normPath(s.header?.cwd) === normCwd).map(s => ({
    id: s.id,
    header: { ...s.header }, // cwd is rewritten to targetRoot at install time
    inheritedEventCount: s.inheritedEventCount,
    events: s.events,
  }))

  const attachmentIds = new Set()
  for (const s of sessions) for (const e of s.events) for (const ref of collectAttachmentRefs(e)) attachmentIds.add(ref.attachmentId)
  const attachments = []
  for (const id of attachmentIds) {
    const base = join(process.env.USERPROFILE || homedir(), '.dsh', 'attachments', 'v1', 'objects')
    const p = join(base, id.slice(0, 2), id)
    try {
      const data = await readFile(p)
      attachments.push({ id, data: data.toString('base64') })
    } catch {}
  }

  // Optional task data: read the third-party task-board ledger if present.
  let tasks = null
  if (options.includeTasks !== false) {
    try {
      const ledgerPath = join(process.env.USERPROFILE || homedir(), '.dsh', 'task-board', 'ledger-v2.json')
      const text = await readFile(ledgerPath, 'utf8')
      const ledger = JSON.parse(text)
      // Only carry tasks whose prompt/description mentions this workspace path,
      // or whose workspaceId matches. Avoid shipping unrelated tasks.
      const mine = (ledger.tasks || []).filter(t =>
        t.workspaceId === options.workspaceId ||
        (t.prompt || '').includes(cwd) || (t.description || '').includes(cwd) ||
        (t.prompt || '').includes(basename(cwd)) || (t.description || '').includes(basename(cwd))
      )
      tasks = { schemaVersion: ledger.schemaVersion, tasks: mine }
    } catch (e) {
      tasks = { warning: `任务板读取失败：${String(e?.message || e)}`, tasks: [] }
    }
  }

  const payload = {
    packageVersion: PACKAGE_VERSION,
    createdAt: Date.now(),
    workspaceKey: key,
    title,
    files,
    fileCount: files.length,
    sessions,
    attachments,
    tasks,
  }
  const plain = Buffer.from(JSON.stringify(payload), 'utf8')
  const packet = encryptBytes(plain, passphrase(config))
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, packet)

  return {
    outputPath,
    workspaceKey: key,
    title,
    fileCount: files.length,
    fileBytes: files.reduce((n, f) => n + f.size, 0),
    sessionCount: sessions.length,
    attachmentCount: attachments.length,
    taskCount: tasks?.tasks?.length || 0,
    packageBytes: packet.length,
    warnings: tasks?.warning ? [tasks.warning] : [],
  }
}

/**
 * Inspect a package without changing anything: shows its logical key, counts,
 * and where it would be installed on this machine.
 */
export async function inspectPackage(config, inputPath, targetRoot) {
  const raw = await readFile(inputPath)
  const payload = JSON.parse(decryptBytes(raw, passphrase(config)).toString('utf8'))
  if (payload.packageVersion !== PACKAGE_VERSION) throw new Error(`不支持的安装包版本 ${payload.packageVersion}`)
  return {
    packageVersion: payload.packageVersion,
    createdAt: payload.createdAt,
    workspaceKey: payload.workspaceKey,
    title: payload.title,
    fileCount: payload.fileCount ?? payload.files?.length ?? 0,
    sessionCount: payload.sessions?.length || 0,
    attachmentCount: payload.attachments?.length || 0,
    taskCount: payload.tasks?.tasks?.length || 0,
    targetRoot: targetRoot ? resolve(targetRoot) : null,
    warnings: payload.tasks?.warning ? [payload.tasks.warning] : [],
  }
}

/**
 * Install a workspace package: write files under targetRoot, recreate the
 * workspace record via workspaceRegistry, import sessions via sessionPersistence,
 * and restore attachments. Existing sessions are kept; only truly new ones are added.
 */
export async function installPackage(ctx, config, options) {
  const inputPath = resolve(options.inputPath)
  const raw = await readFile(inputPath)
  const payload = JSON.parse(decryptBytes(raw, passphrase(config)).toString('utf8'))
  if (payload.packageVersion !== PACKAGE_VERSION) throw new Error(`不支持的安装包版本 ${payload.packageVersion}`)

  const targetRoot = resolve(options.targetRoot || (config.installRoot ? resolve(config.installRoot) : join(homedir(), 'DSH工作区', payload.workspaceKey || payload.title || 'imported')))
  await mkdir(targetRoot, { recursive: true })

  const written = []
  for (const f of payload.files || []) {
    const rel = normalize(f.path).replace(/^([/\\])+/, '')
    const dest = resolve(targetRoot, rel)
    if (!dest.startsWith(targetRoot + sep)) throw new Error(`安装包包含非法路径：${f.path}`)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, Buffer.from(f.data, 'base64'))
    written.push(rel)
  }

  // Recreate workspace record if a registry is available.
  let workspace = null
  const registry = ctx.get('workspaceRegistry')
  if (registry) {
    try {
      workspace = await registry.create(targetRoot, payload.title || payload.workspaceKey)
    } catch (e) {
      workspace = registry.resolveByPath ? await registry.resolveByPath(targetRoot) : null
    }
  }

  // Import sessions; skip any that already exist.
  const persistence = ctx.get('sessionPersistence')
  const sessionResults = []
  if (persistence) {
    const existing = new Set((await persistence.list()).map(s => s.header.id))
    for (const s of payload.sessions || []) {
      if (existing.has(s.id)) { sessionResults.push({ id: s.id, status: 'exists' }); continue }
      const header = { ...s.header, cwd: targetRoot, isSeeded: false }
      let handle
      try {
        handle = await persistence.create(header, { inheritedEventCount: s.inheritedEventCount || 0 })
        if (s.events?.length) await handle.append(s.events)
        await handle.flush()
        sessionResults.push({ id: s.id, status: 'created', events: s.events?.length || 0 })
      } catch (e) {
        sessionResults.push({ id: s.id, status: 'error', reason: String(e?.message || e) })
      } finally {
        if (handle) await handle.close().catch(() => {})
      }
    }
  } else {
    sessionResults.push({ status: 'error', reason: '当前 profile 未挂载 sessionPersistence，会话未导入' })
  }

  // Restore attachments missing locally.
  const attachmentResults = []
  const base = join(process.env.USERPROFILE || homedir(), '.dsh', 'attachments', 'v1', 'objects')
  for (const a of payload.attachments || []) {
    if (!a?.id || !a?.data) continue
    const dest = join(base, a.id.slice(0, 2), a.id)
    try {
      await stat(dest)
      attachmentResults.push({ id: a.id, status: 'exists' })
    } catch {
      try {
        await mkdir(dirname(dest), { recursive: true })
        await writeFile(dest, Buffer.from(a.data, 'base64'))
        attachmentResults.push({ id: a.id, status: 'restored' })
      } catch (e) {
        attachmentResults.push({ id: a.id, status: 'error', reason: String(e?.message || e) })
      }
    }
  }

  return {
    targetRoot,
    workspaceKey: payload.workspaceKey,
    title: payload.title,
    filesWritten: written.length,
    workspace: workspace ? { id: workspace.id, path: workspace.path, title: workspace.title } : null,
    sessions: sessionResults,
    attachments: attachmentResults,
    tasks: payload.tasks?.tasks?.length || 0,
    taskWarning: payload.tasks?.warning || null,
    warnings: [],
  }
}

function sanitize(s) {
  return String(s).replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '_').slice(0, 80)
}
