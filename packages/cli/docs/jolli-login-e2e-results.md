# Jolli 第三阶段端到端验证记录

日期：2026-12-03，时区 Asia/Shanghai。对应[验证计划](./jolli-login-e2e.md)。

本轮本地验证通过：46 个 Jolli 编译 E2E 检查点、126 项不同的定向回归，以及独立服务、生成一致性、全仓检查与 packed SDK 验证。未发现需要修改产品实现的缺陷；B 层剩余矩阵与 C 层外部验收按下文保留边界。

## 基线与证据

- 产品代码提交：`9a660a467bb035ecfc943b8ce38f5b05bdb8afd9`。本轮在此提交上新增/扩展测试与文档，未修改产品运行时代码或公开 API。
- 环境：WSL2 Linux x64，Bun 1.4.4、Node 24.22.1、OpenSSL；不是 Windows 原生或独立 Linux 主机验收。
- 构建：`OPENCODE_CHANNEL=beta bun run build --single --skip-install`，包含完整 WebUI。
- 固定产物 SHA-256：`10f90596b57be47b19286a06f2a31968e7cc5da525475b03b5d974bc1e7ffba3`。
- 本机证据目录：`/var/tmp/jolli-login-e2e.XZGZl7`，含完整命令输出、基线、包清单校验及产物校验。该临时目录不作为仓库长期存档。

所有编译验证使用该目录的 `artifact/jollicode`，测试各自创建私有数据和服务，不连接正在使用的服务。下文只将实际执行结果记为通过；集成证据与编译 E2E 分开登记。

## A 层复核

| 检查                                                              | 结果                                                                           | 证据文件                                                                                                                                                        |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 根目录 `bun run check`                                            | 最终 38/38 任务通过                                                            | `check-final.log`                                                                                                                                               |
| 根目录 `bun run typecheck:tsc`                                    | 最终 35/35 任务通过                                                            | `typecheck-tsc-final.log`                                                                                                                                       |
| Client / Protocol `check:generated`                               | 均通过，无生成漂移                                                             | `client-generated.log`、`protocol-generated.log`                                                                                                                |
| Core API skill 一致性                                             | 1/1 通过                                                                       | `api-skill.log`                                                                                                                                                 |
| CLI auth、目录、Session 定向回归                                  | 39/39 通过                                                                     | `catalog-auth.log`、`catalog-existing.log`                                                                                                                      |
| Core 凭据、迁移、OAuth、provider、transport、组织 HTTP 与宿主策略 | 77/77 通过；challenge TTL 新用例额外连续 10 次通过                             | `migration-core-final.log`、`migration-database.log`、`migration-expiry-repeat.log`、`lifecycle-core.log`、`lifecycle-oauth.log`、`lifecycle-http-verified.log` |
| Server 受管凭据、channel、flag 真实路由                           | 9/9 通过                                                                       | `lifecycle-server.log`、`lifecycle-server-flag.log`                                                                                                             |
| 编译服务生命周期与 WebUI                                          | 退出码 0                                                                       | `service-compiled.log`                                                                                                                                          |
| 编译认证、四协议、目录与终端                                      | 18/18 检查点通过，退出码 0                                                     | `catalog-compiled-latest.log`                                                                                                                                   |
| 编译旧库迁入与恢复                                                | 20/20 检查点通过，含真实 PTY 拒绝与确认                                        | `migration-compiled-pty.log`                                                                                                                                    |
| 编译双进程认证生命周期                                            | 8/8 检查点通过，退出码 0                                                       | `lifecycle-compiled-final.log`                                                                                                                                  |
| 13 包 packed SDK 消费者                                           | 独立 npm 安装、Bun/Node/Workerd 入口、Wrangler dry-run 和实际 Workerd 启动通过 | `sdk-package-final.log`                                                                                                                                         |

Server 的 Jolli flag 合约由 `test/flag.test.ts` 覆盖；`flag-channel.test.ts` 另验证 channel 行为，本次两者均执行。

新增编译验证可从 `packages/cli` 复跑，三个入口均支持 `--binary=<绝对产物路径>`：

```sh
bun run script/jolli-auth-smoke.ts
bun run script/jolli-migration-smoke.ts
bun run script/jolli-lifecycle-smoke.ts
```

[认证脚本](../script/jolli-auth-smoke.ts)调用[终端验证 helper](../script/jolli-remote-smoke.ts)；[迁入脚本](../script/jolli-migration-smoke.ts)和[生命周期脚本](../script/jolli-lifecycle-smoke.ts)各自隔离服务及数据库。新增[宿主 HTTP 测试](../../core/test/plugin/jolli/lifecycle-http.test.ts)及[challenge TTL 回归](../../core/test/plugin/jolli/credential-policy.test.ts)从 Core 包运行。

## B 层逐项记录

| ID  | 已执行并通过的部分                                                                                                                                         | 证据层级与剩余边界                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| B01 | 空旧表、null 活动指针占位行直接完整登录，无维护参数；原生身份跨重启                                                                                        | 编译 E2E                                                                         |
| B02 | 两种旧结构的非交互拒绝、真实 WAL 备份、`--confirm-migration` 完整登录；历史及 cacheIdentity 保留；真实 PTY 默认拒绝不导入/不启动 OAuth，明确确认后完整登录 | 编译 E2E                                                                         |
| B03 | 旧表变化使 challenge 失效；损坏镜像 KV 后显式修复；五分钟 TTL 过期拒绝                                                                                     | 编译子集 + TestClock 集成；未把所有 key 缺失/版本错误组合写成编译覆盖            |
| B04 | 有效旧心跳拒绝预检；停止 v2 修改旧镜像后重启，原生失效且不自动重导入                                                                                       | 编译 E2E + 凭据策略集成；不证明跨版本互斥                                        |
| B05 | 升级前、迁入后整库快照恢复；恢复状态遵循快照中的标记和身份                                                                                                 | 编译 E2E；旧表修改使用真实 SQLite 模拟，原版旧客户端仍待 C03                     |
| B06 | 两个独立 PID、不同监听地址共享数据库，同时 401 只消费一次 refresh，原生与镜像 token 一致                                                                   | 编译 E2E                                                                         |
| B07 | A 刷新被挂起时跨进程退出、登录 B；释放 A 响应不能复活或替换 B                                                                                              | 编译 E2E；缓存发布及 OAuth 迟到边界另有 Core 集成证据                            |
| B08 | 明确 refresh 拒绝清身份；503 保留仍有效的账号；真实 HTTP 401/503 与有效/到期 token 的状态分类                                                              | 编译子集 + 新增宿主 HTTP 集成                                                    |
| B09 | 编译服务的连续 401 恰好一次 refresh 和一次 HTTP 重试；503 时原 token 不重复发送，refresh 恢复后先换 token 再发送                                           | 编译 stateless Generate E2E；目标地址和流 body 边界为 Core transport 集成证据    |
| B10 | 开发覆盖的服务进程重启、拒绝后不刷新/不回退，数据库账号保留且移除覆盖后仍可用                                                                              | 编译 E2E                                                                         |
| B11 | loading→ready、empty、failed；真实持续 loading 时 `models` 用完 20 秒预算后跳过该目录并以 0 退出，显式 Jolli 模型的 `run` 报超时                           | 编译 E2E；多目录/generation 不重置预算由 CLI 集成验证                            |
| B12 | failed/loading 下，新建、continue、fork 均无 Session/message/part/inbox 增量                                                                               | 编译 E2E；父 Session 的 Location 差异由 CLI 集成验证                             |
| B13 | inactive/未知协议不发布；assistant grant 只允许 Google 时列表和默认模型均只选 Google，撤销至无候选后为空                                                   | 编译 E2E；未声称同一身份下的实时 grant 撤销刷新已完成                            |
| B14 | 四协议均经编译 CLI → 原生 SDK → HTTPS fixture 完成流式文本，校验 Bearer、tenant、upstream model 与路径                                                     | 编译 E2E；非 chat/WebSocket 绕过边界为 Core 集成证据，真实服务见 C01             |
| B15 | flag 关闭仍禁止公开 create/import/export；混合 import 零写入；安全视图和重复退出                                                                           | 编译 E2E + Core/Server 集成；不声称所有插件失败/reload 组合均有编译场景          |
| B16 | POSIX 真 PTY 完整 URL 粘贴、错误 state 后重试、Ctrl+C、listener 关闭；非 TTY 的非 loopback 主机分类明确失败                                                | 同机编译 E2E；服务地址改为本地解析的 `jolli-local.me`，真实跨机仍待 C04          |
| B17 | `current/localRequest` 只读；O1/O2 经真实 HTTP 私有 transport 各自带正确 tenant/org                                                                        | 新增宿主 HTTP 集成；换身份拒绝旧快照另见既有 transport 集成，没有 CLI 切组织入口 |
| B18 | beta 产物默认关闭登录但仍保护凭据/支持退出；dev/latest flag 合约、CLI 可覆盖默认层、Desktop 策略上限及组织策略优先级                                       | 编译 + Server/宿主集成；新版 Desktop 服务复用待 C05                              |

仍未扩成完整编译矩阵的细项包括全部 KV 损坏组合、旧心跳下的实际认证请求、断网/超时组合、流 body 不重放、恶意跳转目标零请求，以及全部缓存落盘竞争。表中的包内证据不能升级为这些场景的编译验收；后续补测继续沿用相同 ID。

## 本轮测试装配修正

保留失败日志，不将调通后的结果覆盖为“首跑即通过”。

1. 新迁入/生命周期 harness 最初只给子进程设置 `NO_PROXY`，父进程 SDK 健康请求走继承代理，导致启动等待超时。补齐父进程精确 loopback 旁路；同一产物的原认证和服务 smoke 已通过，不是产品启动失败。
2. 新宿主 HTTP 测试同样受到继承代理影响。用 `withEnv` 隔离并恢复代理环境后，4 项新 HTTP 测试及 3 项宿主策略测试通过。
3. TLS fixture 默认十秒 idle timeout 会干扰产品的十五/二十秒边界。仅将 fixture 的 `idleTimeout` 设为 0，保持产品超时不变；最终编译认证脚本通过。
4. 生命周期脚本最初把 CLI 场景的两次模型 HTTP 发送（`2 != 1`）都当作一次逻辑请求。追加 marker、Session、系统提示分类和请求体 SHA-256 后，确认是一次主对话和一次标题生成：两者 body 不同，第二条含生产标题提示，各发送一次。证据见 `lifecycle-cli-attribution.log`。另以编译服务 stateless Generate 验证单请求的 503 一次发送及连续 401 一次 refresh/一次重试；常规脚本保留两类断言。新 helper 的参数/返回类型装配按生成 SDK 修正，失败日志保留；未修改产品重试逻辑。

5. Packed SDK 首次在独立 npm 安装处因全局 `npm` 链接指向已移除的 Node 版本而失败。13 份包清单确认恢复后，仅给复跑命令增加现有 Node 24.22.1 的 bin 路径；未修改全局 npm 安装。最终复跑通过，结果见 A 层。

SDK 消费者在 Node 24.22.1 安装时产生 `@opentui/core` 声明 Node `>=26.4.0` 的 engine 警告；安装及计划中的入口/Workerd 冒烟均成功。本次不据此承诺该依赖全部 Node 功能的兼容性。

收尾核对通过：13 份包清单与运行前 SHA-256 一致，固定产物 hash 未变，SDK 临时包和测试私有目录已清理，无遗留 fixture 服务进程。最终文档链接、格式及 `git diff --check` 通过；改动文件校验登记在证据目录的 `final-files.json`。

## 真实账号登录补验

2026-12-03 在同一 WSL2 环境，使用上述 beta 编译产物、新建隔离数据库和 Chromium，连接生产 `https://auth.jolli.ai`。账号由用户提供，密码只通过关闭回显的 stdin 进入测试进程内存，不写入脚本、命令参数、仓库或验证记录。

已通过：

- 浏览器真实邮箱/密码登录，`POST /auth/sign-in/email` 返回 200。
- 生产租户完成 Jolli Code 授权，真实 `/api/auth/cli-token` 返回 200，本地 loopback callback 返回 200。
- 编译服务原生 OAuth 状态为 `complete`，integration 有一条凭据连接，真实 `experimental.modelCatalog.status` 为 `ready`。
- 编译 CLI `models` 返回码为 0。完全停止并重启隔离服务后，仍有一条原生凭据连接，目录恢复为 `ready`，CLI 再次成功列出模型。
- 验证结束执行 integration 登出，关闭浏览器及服务，删除含真实 token 的临时数据库；没有将凭据提交到 Git。

本次授权发起使用真实编译服务的原生 OAuth API，浏览器实际输入和授权；真实 CLI 验证了模型枚举，未将其写成实际执行过 `auth login` 终端命令。未执行真实模型付费请求、强制 refresh rotation、拒绝授权或跨机回调。

模型枚举先后观察到 34、45、34 个结果。此处只据实际结果确认登录与目录可访问，不断言目录数量稳定或所有 provider 已在同一时刻投影完成；快照与投影时序的真实服务一致性仍待单独核实。

脱敏后端排查标识：邮箱登录 `45880f51f2a2f78f3f7b350bda441691-b4fe766ef6ca8517`，CLI 授权 `607d6a19a86071f11a76ce12d7165fd7-ca1b12d9b10160d9`。不保存授权 code、state、cookie 或 access/refresh token。

## 提交压缩与第二阶段基线对齐

上述编译产物、46 个检查点、126 项定向回归和真实账号登录均对应 `9a660a467b` 的历史产品代码。之后按用户要求将第三阶段整理为一个提交，并基于当前 `jolli-domain` 的 `f8606285b6ec58155e9d3966475c8e221845f012`，保留新版第二阶段修复。

对齐中 `cache.ts` 和 `gateway-auth.ts` 自动合并；凭据桥接文档保留第三阶段的原生权威方案，同时说明第二阶段带类型的领域错误接缝。对齐后 Core 125 项、Jolli 412 项、整仓检查 38 个任务和官方 TypeScript 35 个任务均通过，分别见 `squash-core.log`、`squash-jolli.log`、`squash-check.log` 和 `squash-typecheck-tsc.log`。本节不把历史产物 hash 视为对齐后源码的重新编译证据。

## 再次 rebase 到最新 jolli-domain

基线更新为 `f63284074556384f9baf1ea5d84f381af3f4bc48`。保留新版缓存跨进程 epoch、文件锁和代次 Effect 接口；合入第三阶段的请求身份校验及 `clearCatalogCache({wait:false})`，避免认证失效回调等待自身刷新。配置冲突保留 overlay 的 project scope，以及受管策略、Desktop 上限和 CLI 默认层的顺序。

Client、Protocol 和 Core API skill 重新生成后无额外差异。Core 配置/缓存/身份定向 151 项、Jolli 全套 420 项、整仓检查 38 个任务和官方 TypeScript 35 个任务均通过。日志位于 `/var/tmp/jolli-rebase-f6328407.yJ8kPI`。

重新编译 beta CLI，专门验证后端认证链路，使用 `--skip-web-ui`，本轮不重验 WebUI。该产物 SHA-256 为 `60c9995c2a73e5a90785b9b792f35dc3fb22f0a1916851a4138d31e12d7c3603`。认证 18 项、迁入 20 项、生命周期 8 项共 46 个编译检查点通过，分别见 `auth-smoke-serial.log`、`migration-smoke-final.log`、`lifecycle-smoke-serial.log`。

首轮 fixture 仍使用 `/auth/login`，而新版 `jolliAuthOrigin` 只返回 origin，导致授权 URL 等待失败；仅调整 fixture、匹配规则和 `JOLLI_URL` 为 origin + `/login`，未放宽产品地址校验。并行执行类型检查和编译冒烟时另有前台服务启动/PTY 等待超时；类型检查结束后单独复跑两组均通过，未提高超时，原始失败日志保留。

## Rebase 到远程 opencode-v2

第二阶段 #89 已合入 `opencode-v2`，远端 `jolli-domain` 已删除。第三阶段直接 rebase 到 `origin/opencode-v2` 的 `ed415274e3f1f718495fa916b54c61f858000f2c`，只迁移第三阶段提交，不重复带入旧版第二阶段。Rebase 无冲突，更新文档前的 `git range-diff` 确认功能补丁完全一致；上游单独改动的 17 个文件也与新基线完全一致。

本轮日志位于 `/var/tmp/jolli-rebase-opencode-v2.L8jxN5`。数据库迁移/凭据/缓存相关 Core 137 项与 Jolli 全套 423 项通过。新编译的 beta CLI SHA-256 为 `ffa87e1ba8a514f635cc612102538db9287779c7b891d241de0a8109f7c8afb9`，串行复跑认证 18、迁入 20、生命周期 8，共 46 个检查点均通过；构建使用 `--skip-web-ui`，不将其记为本轮 WebUI 验证。

Core 和 CLI 的 `typecheck:tsc` 均通过；仓库完整 `bun run check` 由本次 pre-push 钩子执行，记录于同目录 `push.log`。本轮没有修改运行时代码，除基线说明与验证记录外，第三阶段功能补丁保持原样。

## C 层待完成项

- C01：真实生产账号登录、授权及跨重启持久化已补验；拒绝授权、真实 refresh rotation、一次真实网关对话及目录投影一致性仍待完成，不能把此项整体记为通过。
- C02：本轮只有 WSL2 环境，没有 Windows/macOS 原生及独立 Linux 平台认证记录。
- C03：未取得确认支持范围的原版旧 CLI/Desktop 安装包与脱敏整库，未实际启动旧客户端。
- C04：未使用两台独立机器，POSIX PTY 和 SDK 路径均是同机验证。
- C05：新版 Desktop 尚属阶段 8 的接线与共享身份验收。

这些项目分别保持部分通过或外部条件未就绪，不整体记为通过，不阻塞阶段 4 消费已交付接口；相关产品能力发布前须完成。

## 2026-12-04 审查修复回归

本轮修改产品运行时，修复接管前凭据删除、插件 token 导出、迁入选择、native-only 备份确认、可选目录失败、未知 grants 和重试分类问题。只修改 PR #92；PKCE 仍需 jolliedu 与客户端配套，是明确的正式发布依赖。

- 固定 Linux Beta 产物 SHA-256：`71f6a1e1214ec0c47754a1fdf195c557ed9883f6eb0bcb0d2ddc8e9e3013bd02`，使用 Bun 1.4.4 和 `--single --skip-install --skip-web-ui` 重建；本轮没有重验 WebUI。
- 同一产物串行完成认证 19 项、迁移回退 24 项、生命周期 8 项，共 51 个编译检查点。合入前补充的生命周期第 9 项（B09 refresh 恢复后先换 token）没有在编译产物上运行，没有对应日志。B11 的显式模型 `run` 之后改为等待 Server 的目录结论（必需目录至多 60 秒），新的 smoke 断言同样尚未在编译产物上运行。新增接管前与损坏标记 logout 保留数据、Jolli 登出后普通 provider 的列表与默认模型可用；显式 Jolli 目录失败时会话仍零写入。
- Core 定向回归 1,500 次、CLI 目录 180 次、Server 真实路由 40 次随机重复通过。普通 OAuth 解析/刷新、受管可信模型调用、有效缓存授权与明确无限制授权均有保留行为覆盖。Server 用例均构建真实路由与 SQLite，部分激活插件及 loopback listener，测试预算为 10 秒；未放宽产品超时。
- 本地整仓 `bun run check`（含实际 pre-push）38/38、官方 TypeScript 35/35、workspace clippy 通过；Rust 目录 6 项及远程非交互粘贴单元测试通过。Client、Protocol 与 Rust 生成流程均已执行，包含 Protocol 调用的 Core API skill；实际 OpenAPI 登出说明随本轮提交。
- 证据在 `/var/tmp/jolli-all-fixes/round2-*-verified.log`、`round2-core-repeated.log`、`round2-pristine-repeated.log`、`round2-ordinary-oauth-repeated.log`、`round2-cli-repeated.log`、`round2-server-repeated-validated.log`、`round2-official-tsc-serial.log`、`round2-rust-clippy-final.log`。临时日志是本机证据，不作为仓库长期存档。

最终 amended 提交的 CI 以 [PR #92 检查](https://github.com/jolliai/jollicode/pull/92/checks) 为准。此处的 fixture 结果不新增真实账号登录、原生三平台认证或真实旧客户端验收结论；前述产品验收边界继续保留。
