# Jolli 第三阶段实现与交接

实施开始于 2026 年 12 月 2 日，验证更新于 12 月 4 日，分支为 `jolli-login`。历史交接基线先后为第二阶段 `bde1d597`、`6876d0df`、`51df81a7` 和 `f8606285`，包含 CI、Desktop/WSL 打包和测试修正。

第二阶段已通过 #89 合入 `opencode-v2`。当前第三阶段保持一个提交，直接基于远程 `origin/opencode-v2` 的 `ed415274e3f1f718495fa916b54c61f858000f2c`，保留第二阶段的配置 overlay、缓存跨进程 epoch、文件锁和数据库迁移修复。本记录区分历史编译产物验证、rebase 后验证和发布前产品验收，不改写第二阶段的交付事实。

## 实现范围

| 能力                                                | 主要落点                                                                                     |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 全局通用凭据保护、受控提交、同步生命周期            | `core/src/{credential-policy,managed-credential,credential,integration}.ts`                  |
| 首次登录迁入、备份、原生权威、旧镜像及指纹          | `core/src/plugin/jolli/credential-{identity,mirror,migration,policy}.ts`                     |
| 原生 OAuth、loopback、完整 URL 提交、刷新           | `core/src/plugin/jolli/oauth.ts`、`auth.ts`                                                  |
| 请求身份、Bearer/tenant/org、一次 401 恢复          | `core/src/plugin/jolli/gateway-auth.ts`、`transport.ts`                                      |
| 共享目录、账号内存和缓存失效                        | `core/src/plugin/jolli/host.ts`、`cache.ts`、`account-memory.ts`                             |
| 四协议 provider、grant、默认/备用模型、公开就绪状态 | `core/src/plugin/provider/jolli.ts`、`jolli/provider-config.ts`                              |
| 明确宿主模式、CLI 可覆盖默认层、Desktop 策略上限    | `core/src/config/host.ts`、`config.ts`，`server/src/options.ts`，`cli/src/server-process.ts` |
| 安全能力、登录预检、integration 登出                | Schema/Protocol、`server/src/handlers/credential.ts` 及生成 Client                           |
| CLI 登录、导入/导出/登出、目录等待与 fork 顺序      | `cli/src/commands/handlers/auth/`、`services/plugin-startup.ts`、`session-target.ts`         |
| 编译 CLI 的真实认证/目录/对话 fixture               | `cli/script/jolli-auth-smoke.ts`                                                             |

上表路径均相对 `packages/`。凭据权威、事务和回退边界详见 [原生凭据与兼容镜像](./jolli-credential-bridge.md)。

新产品接线使用 `jolli_login` flag（release 构建和受管服务强制开启，只有 local/dev 可关闭，见下文宿主模式），公开模型目录字段为 `Integration.Ref/Info.experimental.modelCatalog`。凭据保护不受该开关或插件加载状态影响。目录就绪复用此字段，不新增独立目录状态端点。全量模型列表和真正未指定模型的运行允许跳过失败的可选目录；显式或配置选择 Jolli 时仍要求其目录可用。

宿主模式在服务启动时通过 `ServerOptions.experimental.jolli.mode` 明确选择。CLI 的服务、独立和前台启动均传 `cli`，并按构建通道传 `release`：严格构建（原始通道不是 local/dev 的所有值）无条件安装不可被 flag、用户或项目策略覆盖的上限（只允许 Jolli provider，`integration.connect` 只允许 `jolli`，个人密钥和自定义登录 URL 由服务拒绝），无条件注册 Jolli integration 并保持 `jolli_login` 开启，不读取或拉取已保存的 wellknown 登录，并在启动时忽略 `JOLLICODE_JOLLI_TOKEN`、`JOLLICODE_JOLLI_BASE_URL` 与 `JOLLI_URL`（记一条警告）；`jolli_login` 只作为原始 local/dev 的开发开关，也只有原始 local/dev 的 Jolli 默认 provider 范围可由明确的用户策略覆盖；分支名、pr、detached、空字符串和未知值均严格处理。锁定构建的 `auth login` 不带目标或以 `jolli`/Jolli provider 为目标时登录 Jolli，URL 和其他 provider 在连接服务前拒绝。`desktop` 模式安装同一严格上限。组织受管策略仍优先于产品上限。Core 作为库使用时默认不安装产品默认层。阶段 8 起 Desktop 与 CLI 共用同一个服务，上限由运行中服务的构建通道决定，与谁启动服务无关（见 [jolli-app.md](./jolli-app.md)）。

受管启动器设置 `JOLLICODE_MANAGED_CLI=1`。CLI 在读取已保存的服务环境前读取它，作为 `experimental.jolli.managed` 冻结到实际启动的服务（后台、前台、独立），服务的 `Isolation` 增加启动原因 `managed-launcher`：同样执行上述产品锁定（local/dev 构建的受管服务仍读取 `JOLLICODE_JOLLI_TOKEN`、`JOLLICODE_JOLLI_BASE_URL` 与 `JOLLI_URL` 这些开发覆盖，只有 release 构建忽略它们），并把内置受管策略文档（产品上限及 `plugin.use * deny`）放在所有策略之后最后求值：组织受管策略的 allow 放不开它的 deny，它的 allow（Jolli provider、`integration.connect` 的 `jolli`）也放开组织的 deny（见 [provider-policy.md](./provider-policy.md)）。`GET /api/experimental/jolli/policy`（`experimental.jolli.policy.get`）返回服务启动时冻结的 `{ managed, policyVersion }`。受管启动器（TypeScript CLI 与 Rust 原生 CLI）在创建项目 Location 前读取它。自动替换前，已就绪的服务须报告匹配的受管策略版本。若无法确认，启动器保留原服务，并提示先结束会话、执行 `jollicode service stop` 再从启动器启动。对报告启动中或启动失败的服务，自动版本替换按注册文件的受管标记判断。重连和服务替换后重新检查策略。普通客户端可使用受管服务，但不能改变其状态。服务注册文件记录 `managed: true`。客户端确保服务运行时（CLI 与 Desktop 的 Effect 和 Promise 客户端、Rust 原生 CLI 相同），注册的受管状态与调用方不同就不替换、超时恢复时也不终止：普通客户端（包括 Desktop）遇到其他版本的受管服务时报错，受管启动器遇到未受管服务时同样报错，无论该服务就绪、仍在启动还是健康协议不兼容。重启（`service restart` 和 TUI 的重启）同样拒绝跨越这条边界；Desktop 退出时不停止受管服务；显式 `service stop` 不受此限制。会停止服务的 `service set`/`unset`（TypeScript 与 Rust 原生 CLI 相同）同样不跨越这条边界：普通客户端遇到仍在运行的受管服务时报错，配置不写入；受管启动器替换前核实就绪服务的策略，回答启动中或启动失败的服务按注册文件的受管标记处理，服务仍在运行却没有回答时报错并提示先结束会话、执行 `jollicode service stop` 再从启动器启动；`service set disabled true` 是主动停止，只检查受管边界（TypeScript CLI 另拒绝停止较新或不可比较版本的服务），不检查 Desktop pin。边界只保护仍在运行的 owner：已退出服务留下的注册文件不阻止配置变更或重启，按普通停止清理。服务预留替换（pending 注册）时就带上 `managed` 标记；运行中的服务发现注册文件的 `managed` 与自身不符时自行退出。受管标记只取自启动器自身的环境，保存的服务环境中的 `JOLLICODE_MANAGED_CLI`/`OPENCODE_MANAGED_CLI` 被忽略（Windows 上不分大小写），`service set env` 设置它们或 `XDG_STATE_HOME` 时直接拒绝，不停止服务。连接时以策略端点核实受管状态和版本。替换时先检查注册标记，再对该轮探测为已就绪的服务核实策略。Desktop 启动后台服务前清除继承的 `JOLLICODE_MANAGED_CLI`/`OPENCODE_MANAGED_CLI`，学生 shell 不能让 Desktop 启动的服务进入受管模式。受管服务的配置、指令、技能与批准规则见 [jolli-same-user-isolation.md](./jolli-same-user-isolation.md)。

Desktop 构建可经 electron-vite 在构建时写入 `JOLLICODE_GATEWAY_URL` 网关 pin。它不从运行时环境读取；Desktop 启动后台服务前清除继承的同名变量，以 `serve --service --jolli-gateway` 传给自己启动的服务，冻结为 `experimental.jolli.gatewayURL`。只接受无凭据、无 query 和 fragment 的 http(s) 地址（原文中也不能有 `?`、`#`、`\` 或空白，空的 query 或 fragment 同样拒绝），规范化为 origin 加路径并去掉末尾斜杠后比较和使用，空串和其他非法值都使服务启动失败，不按无 pin 处理（开发模式 `DESKTOP_CLI_DEV` 遇到非法构建 pin 同样直接失败）。所有 pin 的校验、规范化和比较都经 `GatewayPin`，任何报错都不写出 pin 的值（路径中可能带租户密钥）。任何本地进程都能执行 `serve --service`，所以服务只接受与其可执行文件构建时写入的 pin 相同的值：CLI 构建以同一 `JOLLICODE_GATEWAY_URL` 编译进 `JOLLICODE_GATEWAY_PIN`，带 pin 的 Desktop 构建必须在同一环境中编译其自带 CLI；官方 CLI 不带 pin，任何 `--jolli-gateway` 都使服务启动失败。CLI 构建把同一 pin 记入平台包 `package.json` 的 `jolliGatewayPin`，Desktop 构建复制 CLI 时比对它与自身的 `JOLLICODE_GATEWAY_URL`，不一致即构建失败（包括带 pin 的 Desktop 下载官方 CLI）；任一侧 pin 非法也使构建失败，不按无 pin 处理，CLI 构建同样拒绝非法 pin。开发模式（`DESKTOP_CLI_DEV`）运行源码 CLI 时以同一 pin 传 `--define=JOLLICODE_GATEWAY_PIN`。pin 以命令行参数传给后台服务，本机其他用户可经进程列表看到；它本已编译进安装包与 CLI，改用 stdin 或文件传递留待后续。受管服务、前台和独立服务忽略它；复用 CLI 先启动的服务时没有 pin。pin 只改变 Jolli provider 使用的网关，产品上限不变。

Desktop 启动的带 pin 服务在注册文件中记录布尔标记 `gatewayPinned: true`，不记录 pin 的 URL。现有服务仍在运行且注册带有此标记时，不携带 pin 的终端 CLI 拒绝自动替换、`service restart` 和会停止服务的 `service set`/`unset`（`service set disabled true` 除外）；pin owner 已退出时其注册文件照常清理。确认旧服务进程已经退出时，残留的 pin 标记不阻止重启。Desktop 可以用携带构建 pin 的命令替换服务，显式 `service stop` 仍可停止它。早期版本已运行的服务需要从 Desktop 重新启动一次才会写入标记。

原生模型解析只把占位认证交给使用私有 HTTP transport 的模型包，真实秘密在发送前注入。此类模型固定走 HTTP；配置 WebSocket 或非 chat 媒体模型不能绕过身份、端点和 tenant 检查。图片作为 chat 输入仍按目录 modalities 处理。

未采用尚无排期及契约的 jolliedu 远端配置端点，当前通过 `ConfigIntegration.make` 发布本地合成配置。没有把网络错误伪装成 404 回退。

## 阶段 4 可调用接口

- `JolliAuth.Service.current()` 与 `localRequest(scope?)` 只读；后者返回包含身份的请求快照，不刷新、不迁入、不联网。
- `request(scope?)` 返回 `AuthenticatedRequest`，含捕获的 `AccountIdentity` 和带组织作用域的 `GatewayRequest`；`assertCurrent(identity)` 在实际消费前验证。
- `refused({identity, token})` 仅在同一身份下恢复；开发覆盖被拒绝时不回退到数据库账号。
- `JolliHost.Service.cached()/load()` 返回共享目录与公开发布代次；目录原始快照继续保留组织地址、assistant grants、tier/vendor 和模型信息，阶段 4 可复用领域包的 `projectCatalog`。
- `ManagedCredential.onChange`、Host `invalidate()` 供生命周期失效；缓存代次通过 `yield* catalog.generation` 读取，组合本地代次和跨进程 epoch，MCP/egress 写回继续传请求开始时的代次。

持久账号 generation、缓存本地代次/跨进程 epoch 和公开目录 generation 各自独立，不能用 token、hash 或 Credential ID 替代。后续课程绑定、coding headers、egress 与 Session 准入仍归阶段 4；MCP/群聊和完整 Jolli HTTP 路由分别归阶段 5、6。

## 验证记录

验证使用 Bun 1.4.4 与 Effect 4.1.0。测试从包目录执行；临时目录使用磁盘上的 `TMPDIR`，避免共享 `/tmp` tmpfs 的空间限制。

已验证：Schema 103 项、Jolli 404 项，Protocol 17 项；Core 配置、模型和 provider 回归 353 项，凭据、刷新、integration、模型解析与 Generate 定向 115 项；Server 真实路由定向 6 项；CLI 原有 auth 13 项及目录、fork 与 run 用例。新增认证/provider/Host 用例验证真实 loopback、四协议构造、缓存落盘前身份检查、登出同步清理及目录自身失效不自等待。

编译 fixture 已实际完成新用户无维护参数登录、六秒冷目录、native SDK 流式对话、Bearer/tenant 检查、安全视图和导出、混合导入零写入、错误 state 后完整 URL 提交、取消，以及身份/登出跨重启。远程路径通过 SDK 提交完整 URL，未访问 loopback listener；不把该用例写成终端按键自动化。

整仓 `bun run check` 的 38 个任务和官方 `typecheck:tsc` 的 35 个任务通过；最后凭据修正另通过 Core 类型检查、官方声明构建及定向刷新回归。lint rules、rebrand、37 个浏览器入口及 Protocol/Client `check:generated` 均通过，Core API skill 一致性测试通过。Protocol 生成同时重建 API skill，本次该部分没有实际 diff。

Linux Beta 编译产物通过完整服务/WebUI 冒烟和认证 fixture 的 9 个里程碑，包含默认仅 Jolli 以及用户策略覆盖；验收快照与产物 SHA-256 均为 `cbe9a330fb246e240e92584bff18b79e0a2753fd217fe99654d2d318b98a6cdf`。该快照早于 `models` 将持续 loading 视为可选目录的改动；认证 smoke 的持续 loading 断言随之改为 `models` 以 0 退出、显式模型 `run` 失败。以修正后提交重新编译的 Linux 产物（SHA-256 `71f6a1e1214ec0c47754a1fdf195c557ed9883f6eb0bcb0d2ddc8e9e3013bd02`）串行复跑认证 19、迁移回退 24、生命周期 8 项，共 51 个编译检查点全部通过，证据见 [验收结果](../../packages/cli/docs/jolli-login-e2e-results.md)的“2026-12-04 审查修复回归”。合入前补充的生命周期第 9 项（B09 refresh 恢复后先换 token）只在源码中加入，尚无编译产物运行记录。

Packed SDK 的 `bun run verify:package` 覆盖独立 npm 安装、Bun/Node 入口、Wrangler dry-run 与实际 Workerd 启动。13 包的独立消费者验证已通过，最终 Core/Server/SDK 均重新构建；消费者和 tgz 临时目录已清理，13 份包清单的 SHA-256 完全恢复。远端 CI 的实时结果记录于关联 PR；正式代码交接仍要求这些检查通过。

## 发布安全依赖

**PKCE 需要 jolliedu 后端和客户端配套，尚未完成，是正式发布前的门槛。** 本次仅修改 PR #92，不提交后端改动。配套必须强制 S256 challenge/verifier，并验证缺失/错误 verifier、授权码重用和回调 URL 被读取的场景；在此之前不得宣称粘贴登录已满足正式发布的安全要求。

## 产品验收待办

可复跑入口、端到端补强场景及分层验收门槛见 [端到端验证计划](../../packages/cli/docs/jolli-login-e2e.md)，本轮基线与逐项结果见 [验证记录](../../packages/cli/docs/jolli-login-e2e-results.md)。计划中的待执行项目不改变本节已有验证事实。

| 项目                                                  | 责任角色                            | 状态与所需证据                                                             |
| ----------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------- |
| 真实 Jolli SSO、刷新轮换、拒绝授权及一次 gateway 对话 | Jolli 后端/发布验收负责人（待指定） | 待受控测试账号；fixture 不能代替真实服务记录                               |
| Windows、macOS、Linux 正式支持                        | 各平台发布验收负责人（待指定）      | 待原生 loopback/粘贴、路径、锁、凭据与 CLI 实测；当前仅 Linux 本地 fixture |
| 受支持旧 CLI/Desktop 回退及整库恢复                   | 迁移验收负责人（待指定）            | 待确认版本及脱敏库；保留停两代再交接的范围，不支持并发写                   |
| 新 Desktop 共用身份、严格宿主模式及启动顺序           | 阶段 8 负责人（待指定）             | 待新版 Desktop 接线；检查已有 CLI 服务复用时的模式与策略上限               |
| 远端 integration 配置                                 | Jolli 后端负责人（待指定）          | 当前未采用；启用前明确字段、来源、404 和错误语义并补端点验收               |

以上外部验收不阻塞阶段 4 使用代码接口，正式发布前必须收口。产品验收状态保持“待完成”。

## 12 月 4 日审查修复

本轮修复接管前删除、原生脏数据备份确认、坏单行阻断旧账号导入，以及插件公开 resolver 导出受管 token 的问题。可信模型调用继续使用私有 transport；普通 OAuth 的解析和刷新另有回归覆盖。

目录失败分为必需与可选：显式或配置选择的 Jolli 目录失败时阻断运行；这类目录等待 Server 的结论（Server 刷新最多 45 秒后报 `failed`），CLI 仅在 60 秒内没有任何结论时报超时，可选目录仍共享 20 秒预算，全量列表与未指定模型的运行可继续使用其他 provider；可选目录失败立即跳过，一直加载或未注册时在预算用完后跳过，不让命令失败。带 `--method` 的登录同时等待该方法注册，避免冷启动时读到其他插件尚未补全的 integration。未知 assistant grants 单独持久化，跨失败重试与缓存重启也不扩大授权；永久账号/端点错误不重试，账号没有可用端点时目录报 `failed`（`endpoint_unavailable`）而非 `empty`；刷新只把 401 或 400 `invalid_grant` 视为登出，401 后暂时刷新失败即使本地 token 未过期也报可重试的 Unavailable，并关闭已放弃响应体；刷新成功前重试只请求新 token，被拒 token 不再发送。TS/Rust 的非交互远程粘贴、无 target 认证列表及目标不存在错误保持一致。

本轮已有证据：Core 定向回归 1,500 次、CLI 目录回归 180 次、Server 公开路由回归 40 次随机重复执行通过；真实 Server/SQLite/插件及 loopback 的每项测试预算为 10 秒，不改变产品超时。Client 与 Rust 生成流程完成，实际生成结果无新增 diff；Protocol 生成同时重建 Core API skill，并同步 OpenAPI 的登出说明。整仓 `bun run check` 38 项已通过，后续以最终 amended 提交的重新检查及 [PR #92 CI](https://github.com/jolliai/jollicode/pull/92/checks) 为准。编译 fixture 继续使用隔离账号，不新增真实服务登录证据。
