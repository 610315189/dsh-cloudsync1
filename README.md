# dsh-cloudsync

DSH 工作区加密安装包同步插件：把 A 机的 DSH 工作区（文件 + 会话 + 附件）打成一个加密安装包，手动复制到 B 机后一键安装，两台机器拥有同样的工作区内容与会话记录。

## 适用场景

- 两台电脑之间搬运 DSH 工作区（不依赖网盘实时同步）
- 工作区换机迁移、备份整段工作成果
- 会话历史、产出附件随文件一起带走

不适用于：实时双向同步（本插件只做"按需打包 → 搬运 → 安装"，不做实时同步）；超大工作区（单包上限约 375 MB 原始文件，见下方限制）。

## 工作方式

```
A 机                          B 机
─────────────────────────    ─────────────────────────
cloudsync_pack 打包 ──► 复制一个 .dshwsp 文件 ──► cloudsync_install 安装
（文件+会话+附件）      U盘/微信/网盘均可         （恢复文件、重建工作区、
                                                  导入会话与附件）
```

安装包用**逻辑键 + 相对路径**描述工作区，不依赖 A 机的绝对路径——B 机装到自己的目录即可，会话头里的 cwd 在导入时自动改写成 B 机实际路径。两台机器的工作区路径不需要一致，也不需要 pathMap。

## 安装

1. 把插件目录加入 profile 的 `package.json` 依赖（`link:` 本地路径或发布后的包名），并列入 `dsh.profile.bundles`
2. 两台机器设置**同一个**口令：环境变量 `DSH_CLOUDSYNC_PASSPHRASE`，或各放一份相同内容的 `passphraseFile`
3. 重启 DSH

## 配置（cordis.patch.yml）

```yaml
config:
  bundleDir: 'F:/DSH数据/dsh-cloudsync-packets'   # A 机生成安装包的位置
  installRoot: 'C:/Users/me/DSH工作区'            # B 机默认安装位置
  maxPackageBytes: 2147483648                    # 工作区文件总量安全上限，默认 2 GiB
  passphraseFile: 'C:/Users/me/.dsh-cloudsync-passphrase'
  passphraseEnv: DSH_CLOUDSYNC_PASSPHRASE
  includeAttachments: true
```

口令不进包、不写进配置文件。桌面端修改环境变量后需重启生效。

## 工具清单

| 工具 | 用途 |
|---|---|
| `cloudsync_pack` | A 机：把指定工作区打成加密安装包 |
| `cloudsync_install_inspect` | B 机：只读查看包内容（文件/会话/附件数量、安装目标） |
| `cloudsync_install` | B 机：安装工作区包（文件 + 工作区注册 + 会话 + 附件） |
| `cloudsync_export` | 仅会话的加密同步包（兼容保留） |
| `cloudsync_plan` / `cloudsync_import` | 仅会话导入计划与导入（兼容保留） |
| `cloudsync_sync` | 共享文件夹一键同步（兼容保留） |
| `cloudsync_status` | 查看当前配置 |

## 使用示例

A 机打包：

> 把当前工作区打成安装包

Agent 调用 `cloudsync_pack`（`cwd` 省略则用当前工作区；`workspaceKey` 两台机器保持一致即可，默认用工作区名）。

B 机安装：

> 安装这个工作区包

Agent 先调 `cloudsync_install_inspect` 看内容，再调 `cloudsync_install` 安装。

## 包内包含

- 工作区文件（自动跳过 `node_modules`、`.git`、`.cache` 等目录）
- 该工作区的全部会话及完整事件日志（保持原始 seq 顺序）
- 会话引用的图片/文件附件
- 相关任务板条目（只随包携带供查看，**安装时不写入** B 机任务板）

## 安全

- 安装包整体加密（AES-256-GCM），口令丢失无法恢复
- 解密、解压、写入与会话导入全部在本机完成，不经过任何第三方服务

## 限制

- 单包实际容量受运行时字符串上限约束，约 **375 MB 原始文件**；超过请先用 Git/网盘同步大文件
- `maxPackageBytes` 默认 2 GiB（安全闸门），实际以运行时上限为准
- 安装只新增会话，不覆盖已有会话；若两边同一会话都改过，B 机保留自己的版本，包内版本不导入（结果中有报告）
- 任务板数据不跨机写入，跨机任务同步请用 GitHub 集成
- 大目录被进程占用时无法打包（打包器跳过不了锁定的目录），先关闭占用程序

## 兼容性

- `engines.dsh: ^0.3.0-rc.1`（适配 DSH 0.3.0-rc.1 及之后的 0.3.x）
- 只用稳定的持久化/工作区/附件服务 API：`ctx.sessionPersistence`、`ctx.workspaceRegistry`、`ctx.attachments`，0.2.x → 0.3.0 的升级指南中没有它依赖的破坏性变更
