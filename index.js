import { join, resolve, isAbsolute } from 'node:path'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { buildExport, buildImportPlan, applyImportPlan } from './src/bundle.js'
import { oneClickSync, defaultDeviceId } from './src/sync.js'
import { packWorkspace, inspectPackage, installPackage } from './src/workspace-package.js'

// No Config export: the Loader passes the raw config object to apply() as-is.
export const inject = ['tools']

const DEFAULTS = {
  bundleDir: join(homedir(), 'dsh-cloudsync-packets'),
  installRoot: '',
  passphraseFile: '',
  passphraseEnv: 'DSH_CLOUDSYNC_PASSPHRASE',
  includeAttachments: true,
  maxPackageBytes: 2 * 1024 * 1024 * 1024,
  deviceId: '',
  pathMap: [],
  sessionFilter: [],
  sharedDir: '',
}

const JSON_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

export function apply(ctx, config) {
  config = { ...DEFAULTS, ...(config || {}) }
  const resolvePath = (p) => isAbsolute(p) ? p : resolve(ctx.get('workingDirectory')?.defaultDirectory || process.cwd(), p)

  const packTool = {
    name: 'cloudsync_pack',
    description: '在 A 机把一个工作区打成加密安装包：包含该工作区的文件、相关会话与成果附件（可选任务）。把生成的一个文件手动复制到 B 机即可安装。',
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '要打包的工作区绝对路径；省略则用当前工作区。' },
        title: { type: 'string', description: '工作区显示名称；省略则用目录名。' },
        workspaceKey: { type: 'string', description: '跨机识别用的逻辑键；两台机器保持一致。默认用 title。' },
        outputPath: { type: 'string', description: '安装包输出路径；省略则写到 bundleDir。' },
        includeTasks: { type: 'boolean', description: '是否把与该工作区相关的任务板条目写入安装包，默认 true（只报告，B 机导入时不写任务板）。' },
        maxPackageBytes: { type: 'number', description: '工作区文件总量安全上限（字节），默认 2 GiB。' },
      },
      additionalProperties: false,
    },
    output: JSON_OUTPUT,
    async execute(args) {
      return await packWorkspace(ctx, config, {
        cwd: args.cwd ? resolvePath(args.cwd) : undefined,
        title: args.title,
        workspaceKey: args.workspaceKey,
        outputPath: args.outputPath ? resolvePath(args.outputPath) : undefined,
        includeTasks: args.includeTasks !== false,
        maxPackageBytes: args.maxPackageBytes,
      })
    },
  }

  const inspectInstallTool = {
    name: 'cloudsync_install_inspect',
    description: '读取安装包内容（不修改任何数据），显示工作区键、文件/会话/附件数量与将安装到的目标路径。',
    parameters: {
      type: 'object',
      properties: {
        inputPath: { type: 'string', description: '安装包路径。' },
        targetRoot: { type: 'string', description: 'B 机上的安装目标目录；省略则使用配置中的 installRoot 或默认目录。' },
      },
      required: ['inputPath'],
      additionalProperties: false,
    },
    output: JSON_OUTPUT,
    async execute(args) {
      return await inspectPackage(config, resolvePath(args.inputPath), args.targetRoot ? resolvePath(args.targetRoot) : undefined)
    },
  }

  const installTool = {
    name: 'cloudsync_install',
    description: '在 B 机安装 A 机传来的工作区安装包：恢复工作区文件、重建工作区注册、导入会话与附件。已存在的会话保留不覆盖。',
    parameters: {
      type: 'object',
      properties: {
        inputPath: { type: 'string', description: '安装包路径。' },
        targetRoot: { type: 'string', description: 'B 机上的安装目标目录；省略则使用配置中的 installRoot。' },
      },
      required: ['inputPath'],
      additionalProperties: false,
    },
    output: JSON_OUTPUT,
    async execute(args) {
      return await installPackage(ctx, config, {
        inputPath: resolvePath(args.inputPath),
        targetRoot: args.targetRoot ? resolvePath(args.targetRoot) : undefined,
      })
    },
  }

  const exportTool = {
    name: 'cloudsync_export',
    description: '导出本机全部会话与成果为一个加密同步包（手动搬运到另一台电脑）。仅按需执行，不做实时同步。',
    parameters: {
      type: 'object',
      properties: {
        outputPath: { type: 'string', description: '同步包输出绝对路径；省略则写到配置中的 bundleDir。' },
      },
      additionalProperties: false,
    },
    output: JSON_OUTPUT,
    async execute(args) {
      const outputPath = args.outputPath
        ? resolvePath(args.outputPath)
        : join(resolvePath(config.bundleDir), `dsh-cloudsync-${config.deviceId || 'device'}-${Date.now()}.dshcs`)
      return await buildExport(ctx, config, outputPath)
    },
  }

  const planTool = {
    name: 'cloudsync_plan',
    description: '读取加密同步包，与本机会话比对并给出导入计划（add / fast-forward / local-ahead / conflict）。只报告，不修改本地数据。',
    parameters: {
      type: 'object',
      properties: { inputPath: { type: 'string', description: '同步包绝对路径。' } },
      required: ['inputPath'],
      additionalProperties: false,
    },
    output: JSON_OUTPUT,
    async execute(args) { return await buildImportPlan(ctx, config, resolvePath(args.inputPath)) },
  }

  const importTool = {
    name: 'cloudsync_import',
    description: '按导入计划应用同步包：只新增本地不存在的会话或做严格前缀追加；分叉冲突与本地更新一律保留双方并报告，不自动合并。',
    parameters: {
      type: 'object',
      properties: {
        inputPath: { type: 'string', description: '同步包绝对路径。' },
        restoreAttachments: { type: 'boolean', description: '是否恢复同步包中本地缺失的附件，默认 true。' },
      },
      required: ['inputPath'],
      additionalProperties: false,
    },
    output: JSON_OUTPUT,
    async execute(args) {
      return await applyImportPlan(ctx, config, resolvePath(args.inputPath), {
        restoreAttachments: args.restoreAttachments !== false,
      })
    },
  }

  const syncTool = {
    name: 'cloudsync_sync',
    description: '一键同步：从共享网盘文件夹拉取其他电脑的会话与附件（只新增/前缀追加，冲突保留双方并报告），再把本机会话与附件推送到共享文件夹。默认只需说“一键同步”。',
    parameters: {
      type: 'object',
      properties: {
        sharedDir: { type: 'string', description: '两台机器共享的网盘文件夹路径；省略则使用配置中的 sharedDir。' },
        deviceId: { type: 'string', description: '本机设备标识（作为共享文件夹中的包名）；省略则使用配置中的 deviceId 或主机名。' },
        pushOnly: { type: 'boolean', description: '仅推送本机、不拉取，默认 false。' },
        pullOnly: { type: 'boolean', description: '仅拉取、不推送，默认 false。' },
      },
      additionalProperties: false,
    },
    output: JSON_OUTPUT,
    async execute(args) {
      const sharedDir = args.sharedDir ? resolvePath(args.sharedDir) : (config.sharedDir ? resolvePath(config.sharedDir) : undefined)
      const deviceId = args.deviceId || config.deviceId || defaultDeviceId()
      if (args.pushOnly && args.pullOnly) throw new Error('pushOnly 与 pullOnly 不能同时为 true')
      return await oneClickSync(ctx, config, { sharedDir, deviceId, pushOnly: args.pushOnly === true, pullOnly: args.pullOnly === true })
    },
  }

  const statusTool = {
    name: 'cloudsync_status',
    description: '报告同步配置：口令环境变量、pathMap、附件开关、同步包目录与安装目录。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: JSON_OUTPUT,
    async execute() {
      return {
        bundleDir: resolvePath(config.bundleDir),
        installRoot: config.installRoot ? resolvePath(config.installRoot) : '',
        passphraseFile: config.passphraseFile || '',
        passphraseConfiguredFromFile: Boolean(config.passphraseFile && (() => {
          try { return Boolean(readFileSync(config.passphraseFile, 'utf8').trim()) } catch { return false }
        })()),
        passphraseEnv: config.passphraseEnv,
        passphraseConfigured: Boolean(process.env[config.passphraseEnv]),
        includeAttachments: config.includeAttachments,
        maxPackageBytes: config.maxPackageBytes,
        deviceId: config.deviceId,
        pathMap: config.pathMap,
        sessionFilter: config.sessionFilter,
        sharedDir: config.sharedDir ? resolvePath(config.sharedDir) : '',
      }
    },
  }

  ctx.effect(() => {
    const disposers = [packTool, inspectInstallTool, installTool, syncTool, exportTool, planTool, importTool, statusTool]
      .map(tool => ctx.tools.register(tool))
    return () => disposers.forEach(d => d())
  }, 'cloudsync.tools')
}
