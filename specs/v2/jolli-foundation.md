# Jolli Code v2 阶段一实施记录

实施底座为上游 v2.4.3 的 `4e517ca4987fd57daffef1b47dd16c31c165b114`，旧版比对点为 `ad2f687848f7fe117c27648d3f1e437d25e26b24`。两代产物分别使用各分支固定的 Bun 版本。阶段 0 的正式冻结点、支持版本矩阵和真实脱敏样本尚未交接。

## 上游补丁

| 范围 | 实施内容 |
| --- | --- |
| 品牌 | util 提供无依赖的 `Brand`。Client 内的本地服务默认值沿用相同的命令名、数据目录和 v2 认证用户名。CLI 可执行文件、数据目录、全局配置和 `.jollicode` 项目配置沿用旧 Jolli 名称。Jolli 默认创建 `jolli/<name>` 工作树分支，检查前缀冲突时忽略大小写。已有 `jolli` 或 `Jolli` 分支时改用 `jolli-<name>`。移除工作树会保留 Jolli 创建的分支和提交，重建时若同名分支仍在则分配带数字后缀的分支。确认已合并且无需保留后，可用 `git branch -d <分支名>` 清理。上游 v2 默认使用 detached HEAD，Jolli 在显式选定起始 ref 时也沿用此方式。 |
| 配置 | 全局按 `config.json`、`jollicode.json`、`jollicode.jsonc` 的顺序加载。全局写入优先沿用已有的 `jollicode.jsonc`、`jollicode.json`、`config.json`，都不存在时创建 `jollicode.jsonc`。清除 shell 设置会从当前提供该值的全局文件移除它，随后沿用下一层配置或默认值。原生 v1 归一化、子目录配置和重载继续生效。Desktop 根据服务端标记的配置目录来源选择 setup 位置，保留不返回来源的旧服务兼容路径。 |
| 环境变量 | `JOLLICODE_DB` 和 `JOLLICODE_CONFIG_DIR` 单独控制 Jolli 路径。其他兼容键先读 `JOLLICODE_*`，再读 `OPENCODE_*`，保留显式空值，前台启动、stdio 和显式 `--server` 连接会指出选中的空密码变量。开发凭据适配器读取 `JOLLICODE_JOLLI_TOKEN`，旧令牌名纳入子进程环境过滤。配置替换仍在服务端使用原环境。Shell（含工作树启动脚本）、PTY、MCP stdio、formatter、集成认证命令、Azure CLI 以及内置 Git、Mercurial 和本地搜索子进程过滤密码、认证和内联配置及 `JOLLI_TOKEN` 的敏感变量。显式配置的子进程变量和远程工作区自己的环境仍可按 v2 传入。环境过滤只限制直接继承，同一操作系统账号下仍可访问其有权限读取的进程和文件。 |
| 服务 | Basic Auth 沿用 v2 的用户名 `opencode`，同时接受已保存的 `jolli` 用户名，均须通过凭据校验。托管 SSH 与常规 WSL 的命令和安装目录使用 Jolli（~/.jollicode/bin/jollicode）；私有模式保留的上游归档与缓存命名不表示托管模式仍运行上游命令。连接已部署在远端的 Jolli 服务时，可填写该服务的 URL 和密码。WSL 开发构建单独安装到 Jolli 目录。WSL 就绪要求带正确密码收到 200 且匿名访问收到 401，收到其他明确的匿名 HTTP 响应会报告状态并停止进程。后台服务按兼容和防降级策略选举，且不跨越受管启动器边界替换服务，托管/前台服务持有数据库租约；stdio 独立客户端保留上游共享 SQLite 与独立退出生命周期。prod/latest/dev/beta/next 共用 service.json 和默认端口 0xC0E0（Windows 映射为 0x70E0），local 与分支等使用独立登记和默认数据库。默认端口为 49376，local 为 49377，Windows 上分别映射到 28896 和 28897。命名预览保留散列计算并偏移一个端口。显式配置的端口优先。浏览器跨域默认信任 Jolli 的 HTTPS 域名，同时保留 v2 的本地客户端与自定义来源配置。 |
| 数据库 | `JOLLICODE_DB` 选择活动数据库。v2 的 channel 分组和原地迁移仍适用。预览迁移在 Jolli 数据目录中寻找手动放入的 `opencode-next.db` 副本。原生迁移按实际 SQLite 连接判断内存库。旧版 `jollicode-next.db` 可作为显式活动库交给 v1 迁移。 |
| Desktop | 使用 Jolli Code 应用名、`ai.jolli.desktop` 应用 ID 和 `jollicode://` 协议。应用数据和日志导出使用 Jolli 目录。Console 登录继续使用 v2 的设备授权轮询，仅限 local/dev 构建：release 构建锁定为只连接 Jolli。 |
| 产物 | `jollicode` 是主命令和 Nix 补全名。签名与重打包脚本读取 `jollicode` 或 `jollicode.exe`。外层发布归档和 npm 名称沿用 v2。npm 和 Nix 提供 `opencode2` 兼容入口，Desktop 使用的 `install --jolli` 只在 Jolli 目录安装 `jollicode`，避免同名命令在 PATH 中互相遮蔽。受上游仓库条件控制的 Homebrew、AUR 和 WinGet 模板保留 `opencode` 入口，Jolli 的正式渠道命名待阶段 9 确认。Jolli 更新源接通前禁用 CLI 和 Desktop 更新。 |

`bun script/rebrand.ts --dry-run` 查看规则命中，`--write` 应用，`--check` 核对 HTML 标题、CLI 入口、默认命令、连接与配对提示及服务启动代码中的剩余标识和例外匹配次数。CLI 默认命令与服务连接按 SDK 导入和调用语法识别兼容例外。根级许可证、工作区软件包名、SDK 协议标识、迁移识别字符串、Rust 开发入口和旧版包装别名沿用上游命名。新增界面和多语言 README 的裁剪由阶段 0 清单决定。

## 隔离样本结果

从旧参考提交的 schema 和迁移记录建立 SQLite 样本，填入 `message`、`part`、`session_message`、活动 Jolli 凭据关系和 `session_egress`。原文件使用 WAL，升级前通过 SQLite backup API 创建一致性副本。样本中的账号和正文均为占位数据。

早期对照中，上游和 Jolli 编译产物都能读到 `message` 和 `part` 中的正文，读取仅存于旧 `session_message` 的投影消息时均返回 404。原地升级保留了活动账号关系、`session_egress` 与 `student_admission`。重启后迁移状态仍为 `completed`，行数稳定。按旧参考提交编译的 v1 CLI 服务入口从迁移后副本读到 Jolli 已连接。清除活动凭据关联后，通过同一入口读到未连接。另从升级前的备份启动 v1 CLI 并读回普通旧会话正文。

`session_message` 切换到 v2 前，旧投影会保留在 `_jolli_v1_session_message`。混合会话中，有归档位置的消息按旧 `seq` 保序，其余普通消息按创建时间插入。从同一条旧消息拆出的正文和合成行保持相邻。可解码的 `message` 和 `part` 决定同 ID 的转换结果，包括有意舍弃的摘要和子任务消息。普通记录无法解码时可从同 ID 的有效投影恢复正文。若目标会话已存在，保留其 v2 数据及事件，并留存旧投影。删除 v2 会话时，同一事务清理对应的旧投影，包含删除项目触发的级联删除。回归测试覆盖混合历史顺序、投影格式转换、中断后从游标续跑、四张扩展表保留、全新 v2 库跳过预览导入和删除回滚。

后台服务选主、HTTP、MCP WebSocket、插件热加载、停止清理和内嵌 Web UI 冒烟通过。样本启动中正确凭据收到 `503`，就绪后收到 `200`，错误或缺失凭据收到 `401`。Chromium 通过页面自身的认证流程读到旧会话。实际 shell 在会话环境和服务进程环境回退两种情况下都排除了敏感变量。配置启动和重载仍能解析占位凭据引用。

## 升级与回退边界

历史导入使用上游的一次性游标。迁移完成后，旧版继续写入的会话需要单独保留。升级前备份数据库和配置，包含已提交的 WAL 内容。回退时保存 v2 新写入的数据，再从升级前备份恢复旧会话。如果早期构建已在升级时删除旧投影，重启无法取回这些行。可在独立的升级前备份副本上使用修复版本迁移和核对历史。正式升级说明需要按受支持样本确认原地升级的历史边界。

如需导入上游 v2 预览会话，在首次升级已有 v1 `session` 表的活动库之前，用 SQLite 的 `.backup` 将上游 `opencode-next.db` 备份到 Jolli 数据目录并保留同名。默认路径为 `~/.local/share/jollicode/opencode-next.db`，设置 `XDG_DATA_HOME` 后为 `$XDG_DATA_HOME/jollicode/opencode-next.db`。上游迁移只读打开这份副本。全新 v2 库和已完成历史迁移的库均跳过预览导入。

阶段 3 使用阶段 1 保留的 `jolli_credential` 和 `jolli_credential_state` 验证活动账号兼容，并在兼容期同步写旧表。阶段 4 从 `session_egress`、`student_admission` 及 `message.pending_command_event`、`message.student_admission` 迁移本地 admission 数据。

进入阶段 2 前还需要用阶段 0 的真实脱敏库复测历史，确认支持的投影格式和 v2 预览库版本，按确认清单完成裁剪，并使用支持版本的旧 Desktop 和回滚 CLI 做真实活动账号正反对照。完整产品构建覆盖 Linux x64，Windows 和 macOS 包装需在目标平台验收。

## Windows 发布验收

Jolli CI 使用 Ubuntu runner。发布 Windows 产物前，在目标系统验证 CLI 单测、编译产物的服务冒烟、Desktop 安装与启动、浏览器 e2e，以及真实 WSL 连接。WSL 验收覆盖正确凭据返回 200、匿名请求返回 401，并确认拒绝不合规的 sidecar 时 Windows 和 WSL 侧的服务进程都退出。Linux 桩测试覆盖就绪判定和停止请求。

## 本地复测

使用 Bun 1.4.4 从仓库根目录运行 `bun install --frozen-lockfile`。从 `packages/cli` 构建和运行完整冒烟。

```sh
bun run build --single --skip-install
bun run script/service-smoke.ts
```

从各受影响包目录运行 `bun typecheck`，从仓库根目录运行 `bun run lint`。Core 的配置、迁移、worktree 和 shell 用例使用包内 runner。

```sh
bun run test -- test/config test/worktree.test.ts test/v1-migration.test.ts test/tool-shell.test.ts
```

旧 CLI 对照使用 Bun 1.4.2 在旧参考提交的 `packages/opencode` 运行 `bun run build --single --skip-install --skip-embed-web-ui`。复测时隔离 XDG 目录，清除环境令牌。通过旧 CLI 的 `/provider` 检查连接状态，通过其 `/session/:id/message` 检查备份可读。
