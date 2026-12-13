# 工作区安装包同步（A 机打包 → 复制到 B 机 → 安装）

> 版本要求：`engines.dsh: ^0.3.0-rc.1`（适配 DSH 0.3.0-rc.1 及之后的 0.3.x）。
> 插件只用稳定的持久化/工作区/附件服务 API，0.2.x → 0.3.0 的升级指南里没有它依赖的破坏性变更。

这是最省事的两机同步方式：在 A 机把某个 DSH 工作区打成一个加密安装包，手动复制这一个文件到 B 机，在 B 机安装即可。安装后 B 机拥有同样的文件、会话记录与成果附件。

## 一键用法

### A 机：打包

对 Agent 说：

> 把当前工作区打成安装包

Agent 调用 `cloudsync_pack`：

- `cwd`：要打包的工作区（省略则用当前工作区）
- `workspaceKey`：跨机识别用的逻辑键（两台机器保持一致即可）
- `outputPath`：生成的 `.dshwsp` 安装包路径

包内包含：

- 工作区里的文件（自动跳过 node_modules、.git、.cache 等；总量超过 `maxPackageBytes` 会拒绝，默认 2 GiB）
- 该工作区下的全部会话及其完整事件日志（保持原始 seq 顺序）
- 会话中引用的图片/文件附件
- 与该工作区相关的任务板条目（仅随包携带供查看，安装时**不写入** B 机任务板）

### 复制到 B 机

U 盘、微信、邮件、网盘都可以——只有一个文件。

### B 机：安装

先看一眼包内容（可选）：

> 看看这个安装包里有什么

Agent 调用 `cloudsync_install_inspect`，显示工作区键、文件/会话/附件数量、将要安装到的目录。

然后说：

> 安装这个工作区包

Agent 调用 `cloudsync_install`：

- 把文件恢复到目标目录（默认 `installRoot`，也可传 `targetRoot`）
- 通过 `workspaceRegistry` 在 B 机重建工作区注册
- 通过 `sessionPersistence` 导入会话（已存在的会话保留，不覆盖）
- 恢复本地缺失的附件

## 为什么不需要 pathMap 了

安装包用**逻辑键 + 相对路径**描述工作区，不依赖 A 机的绝对路径。B 机安装到自己的目录即可，会话头里的 cwd 会在导入时改写成 B 机的实际路径。因此这版不要求两台机器的工作区路径一致。

## 配置示例（cordis.patch.yml）

```yaml
config:
  bundleDir: 'F:/DSH数据/dsh-cloudsync-packets'   # A 机生成安装包的位置
  installRoot: 'C:/Users/me/DSH工作区'            # B 机默认安装位置
  maxPackageBytes: 2147483648                    # 2 GiB 安全上限
  passphraseFile: 'C:/Users/me/.dsh-cloudsync-passphrase'
  passphraseEnv: DSH_CLOUDSYNC_PASSPHRASE
  includeAttachments: true
```

密钥：两台机器设置**同一个**环境变量 `DSH_CLOUDSYNC_PASSPHRASE`（桌面端重启后生效），或各放一份相同内容的 `passphraseFile`。密钥不进包、不写进配置文件。

## 工具清单

| 工具 | 用途 |
|---|---|
| `cloudsync_pack` | A 机：把指定工作区打成安装包 |
| `cloudsync_install_inspect` | B 机：只读查看包内容与安装目标 |
| `cloudsync_install` | B 机：安装工作区包（文件 + 工作区 + 会话 + 附件） |
| `cloudsync_export` / `cloudsync_plan` / `cloudsync_import` | 旧版：仅会话的加密同步包（保留兼容） |
| `cloudsync_sync` | 旧版：共享文件夹一键同步（保留兼容） |
| `cloudsync_status` | 查看当前配置 |

## 限制

- 安装包是加密的，口令丢失无法恢复。
- 工作区文件总量默认上限 2 GiB；超过请先用 Git/网盘同步大文件，或调高 `maxPackageBytes`。
- 安装只新增会话，不覆盖已有会话；若两边同一会话都改过，B 机保留自己的版本，包内的版本不导入（报告在结果里）。
- 任务板数据只随包携带供查看，安装时不会写入 B 机的任务板（避免破坏运行中内存状态）。跨机任务同步请继续用 GitHub 集成。
- 安装包的解密、文件写入与会话导入都在本机完成，不经过任何第三方服务。
