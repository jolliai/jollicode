# Jolli 第三阶段端到端验证计划

日期：2026-12-03。计划制定基于 [PR #92](https://github.com/jolliai/jollicode/pull/92) 的 `80dece667f`；本轮实际执行基线、结果和产物 SHA-256 见[验证记录](./jolli-login-e2e-results.md)。

本计划验证“登录 → 原生凭据持久化 → 目录发布 → 首次流式对话 → 刷新/换账号/退出 → 重启或回退”这条链路。依据为[第三阶段交接](../../../specs/v2/jolli-login.md)、[凭据与兼容镜像契约](../../../specs/v2/jolli-credential-bridge.md)和[第二阶段交接](../../../specs/v2/jolli-domain.md)。

## 1. 验收分层与范围

| 层级              | 验证对象                                      | 完成标准                                                                 |
| ----------------- | --------------------------------------------- | ------------------------------------------------------------------------ |
| A：代码交接复核   | 现有编译产物 smoke、关键包内回归、SDK 消费者  | 当前提交全部通过，可继续阶段 4；真实账号和跨平台待验不阻塞接口消费       |
| B：端到端证据补强 | 下文列出的迁入、故障、并发、协议和终端分支    | 与阶段 4 并行推进；发布前逐项提供证据，不能把包内测试写成编译 E2E 已通过 |
| C：产品验收       | 真实 SSO/网关、原生平台、指定旧版和新 Desktop | 对应产品能力发布前通过；阶段 8 的 Desktop 接线完成后再验收其共享身份     |

第三阶段已经完成代码交接。本计划列出的待补自动化不会自动把阶段 4 重新阻塞；复测发现身份串用、秘密泄漏或数据损坏等实际缺陷时，按影响阻止相关代码交接或发布。

固定以下边界：

- 不支持 v1/v2 同时写凭据。旧锁心跳可以拒绝操作，镜像指纹可以发现已落库的差异，两者都不能证明跨版本互斥。
- 全新用户首次登录自动初始化；有旧数据时，在同一次登录中备份并确认。没有额外的接管或交还维护入口。
- 原生 Credential 是权威；旧表用于回退镜像。换学生使用再次 `auth login jolli`，不把通用 `auth switch` 当作 Jolli 多账号切换。
- 阶段 3 没有 CLI 切组织命令。组织作用域与 Desktop 策略使用宿主集成验证；课程绑定、Session 准入、MCP/群聊及完整 Jolli 路由不在本计划范围。
- 当前使用本地合成 integration 配置，不依赖尚无契约的 jolliedu 远端配置端点。

## 2. 制定计划时的验证资产与缺口

本节保留计划制定时的覆盖范围；新增验证入口及实际通过项以[验证记录](./jolli-login-e2e-results.md)为准。

| 资产                                                                                                                                                                                                    | 已有覆盖                                                                                                                                                       | 仍需补齐                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| [编译认证 smoke](../script/jolli-auth-smoke.ts)                                                                                                                                                         | 9 个里程碑：冷态保护、新库 loopback 登录、六秒冷目录、Chat Completions 流式对话、安全视图/导入导出、SDK 完整 URL 提交、取消、CLI 默认策略覆盖、跨重启登录/退出 | 真实旧库交互、刷新故障及双进程、其余三协议完整流式、TTY 按键和真实跨机                                                       |
| [编译服务 smoke](../script/service-smoke.ts)                                                                                                                                                            | 服务选主、注册、私有认证、WebUI、MCP WebSocket、插件加载与退出清理                                                                                             | 不代表真实 Jolli SSO 或旧客户端验收                                                                                          |
| [CLI 目录等待](../test/plugin-startup.test.ts)、[run 目录回归](../test/run/catalog.test.ts)、[Session 选择](../test/session-target.test.ts)                                                             | 四种目录状态、等待预算、目标 Location、失败前不 fork/create/prompt                                                                                             | 多目录及等待中 generation 变化尚未接到真实编译服务；认证 smoke 只覆盖单目录的 granted、revoked、empty、failed 与持续 loading |
| [Core 凭据策略](../../core/test/plugin/jolli/credential-policy.test.ts)、[受管凭据](../../core/test/managed-credential.test.ts)、[刷新](../../core/test/credential-refresh.test.ts)                     | 真实 SQLite、WAL 备份、事务/CAS、迟到结果及生命周期                                                                                                            | 编译进程间的完整链路                                                                                                         |
| [原生 provider 构造](../../core/test/plugin/jolli/provider-config.test.ts)、[provider 发布](../../core/test/plugin/provider-jolli.test.ts)、[transport](../../core/test/plugin/jolli/transport.test.ts) | 四协议请求构造、过滤及身份边界                                                                                                                                 | 四协议的合法流式响应和用户可见结果；请求构造测试不能代替成功对话                                                             |
| [Packed SDK 验证](../../sdk/script/verify-package.ts)                                                                                                                                                   | 13 包独立 npm 安装、Bun/Node/Workerd 入口、Wrangler dry-run、实际 Workerd 启动                                                                                 | 不代表真实账号或 Desktop 已接入                                                                                              |

## 3. 环境、数据与观测

### 执行环境

- 使用仓库锁定的 Bun 版本，安装依赖及当前平台原生包；认证 smoke 还需要 OpenSSL，且 `jolli-local.me` 解析为 `127.0.0.1`。
- 使用完整编译 CLI 与内嵌 WebUI。两个 smoke 使用同一份产物，执行期间不重建；运行前后记录 SHA-256。
- smoke 自行创建隔离数据库、配置、XDG 目录和后台服务。新增 harness 沿用此隔离方式，不连接开发者正在使用的服务。
- 使用 HTTPS fixture 和独立 CA，通过子进程信任链注入 CA。保留 TLS 校验，不通过关闭校验使测试通过。
- Windows/macOS/Linux 产品验收使用各自原生环境；WSL 结果单独记录，不能替代 Windows 原生结论。

### 测试数据

准备学生 A/B、两个 tenant、组织 O1/O2、允许与拒绝的模型、过期/长效/可轮换 token。全部使用合成身份；fixture 保存 token 匹配结果和请求次数，公开报告不保存 token 原值。

旧库使用[真实旧结构 fixture](../../core/test/fixture/jolli-legacy.ts)的 `credential` 与 `admission` 两个检查点，分别验证 Windows 0.0.1 结构和后续结构。另准备空库、null 活动指针占位行、孤立凭据、脏库、多余旧行以及损坏的接管 KV。产品回退另需指定版本安装包和获准使用的脱敏整库。

### 断言来源

- **CLI**：退出码、stdout/stderr、确认提示、模型列表和流式结果。
- **公开 API**：integration 连接及 `experimental.modelCatalog`、凭据策略、配置、provider/model 和事件。
- **私有存储**：在 fixture 内用真实 SQLite 连接读取原生凭据、旧镜像、活动指针和两个保留 KV；报告只写条数、相等性和代次变化。
- **HTTP fixture**：请求顺序、refresh 次数、目标地址、Bearer 匹配、tenant/org、upstream model 和不允许的请求数。
- **副作用**：失败前后的 Session/消息写入、备份完整性、服务注册文件及子进程退出。

异步分支用“请求已到达/允许响应”的屏障控制，不靠任意 sleep 制造竞争。六秒冷目录、20 秒可选预算和 60 秒必需预算保留真实计时；调度允许少量误差，但不能因重复轮询、目录数量或 generation 变化重置预算。

## 4. A 层：立即可执行的复核

先在仓库根目录执行静态检查：

```sh
bun run check
bun run typecheck:tsc
```

另在 `packages/client` 与 `packages/protocol` 分别执行 `bun run check:generated`。若验收修复改变公开 Protocol 或 Server `HttpApi`，先从 `packages/client` 执行 `bun run generate`；核对全部实际生成产物，包括 Protocol 生成流程会重写的 Core API skill，不能只检查 Client diff。

在 `packages/cli` 执行编译与 smoke，串行使用同一份产物：

```sh
bun run build --single --skip-install
bun run script/jolli-auth-smoke.ts
bun run script/service-smoke.ts
```

脚本默认使用当前平台的 `dist/cli-<platform>-<arch>/bin/jollicode[.exe]`；也可给两个脚本传 `--binary=<绝对产物路径>`。认证脚本的 `--keep` 会保留含私有测试数据的目录，仅用于本地诊断。

在 `packages/cli` 复核现有关键回归：

```sh
bun run test \
  test/auth.test.ts test/plugin-startup.test.ts \
  test/run/catalog.test.ts test/session-target.test.ts
```

在 `packages/core` 执行：

```sh
bun run test \
  test/database-jolli-migration.test.ts test/credential.test.ts \
  test/managed-credential.test.ts test/credential-refresh.test.ts \
  test/integration-refresh.test.ts test/plugin/jolli/credential-policy.test.ts \
  test/plugin/jolli/oauth.test.ts test/plugin/jolli/host.test.ts \
  test/plugin/jolli/transport.test.ts test/plugin/jolli/provider-config.test.ts \
  test/plugin/provider-jolli.test.ts test/plugin/jolli/lifecycle-http.test.ts \
  test/config/host.test.ts
```

在 `packages/server` 执行：

```sh
bun run test test/managed-credential.test.ts test/flag-channel.test.ts test/flag.test.ts
```

在 `packages/sdk` 执行：

```sh
bun run verify:package
```

SDK 验证需要 Node/npm 及依赖下载网络，临时改写包清单后恢复，须与其他构建/打包串行运行。记录运行前后 Git 状态；包清单应完全恢复。Wrangler/Workerd 验证在本地运行，不部署云服务。

上述包内测试是配套集成/回归证据，报告须与编译 E2E 分开。当前 CI 已有服务 smoke 和 packed SDK 步骤，尚未接入 `jolli-auth-smoke.ts`；不能仅凭 PR 绿灯省略认证 smoke。后续将其接入使用同一构建产物的 CI 作业。

## 5. B 层：补齐关键端到端分支

以下为计划验收项，当前证据类型见第 2 节。优先扩展现有认证 fixture；需要 PTY 的交互用独立终端 harness。宿主专有接口使用集成 harness，不为测试增加公开 Jolli 路由。

### 登录、迁入与回退

**B01 新用户与空库边界**

- 操作：分别以空库、空旧表、仅 null 活动指针占位行运行 `auth login jolli --method oauth`，完成授权并重启。
- 预期：无需维护参数或迁入确认；同一事务完成初始化，最终仅一条原生账号，镜像与指纹一致；重启仍可对话。

**B02 有旧数据的首次登录**

- 操作：两个旧结构分别准备活动账号及已提交、未 checkpoint 的 WAL 记录。运行交互登录，先拒绝确认，再重新执行并确认。另以无 TTY 模式分别不传和传 `--confirm-migration`。
- 预期：展示可打开的真实备份路径，备份包含 WAL 已提交记录；拒绝时不导入、不启动 OAuth。无 TTY 未确认时明确退出；显式确认才迁入活动账号。保留旧 cacheIdentity，普通 integration 和历史正文不受损。孤立旧行不被任意选中。

**B03 确认失效与持久状态损坏**

- 操作：取得备份 challenge 后修改旧表或原生状态，再确认；单独等待 challenge 超过五分钟。分别移除、损坏或改版本 `jolli.credential.takeover.v1` / `jolli.credential.mirror.v1`。
- 预期：失效 challenge 不迁入，要求重新预检；损坏状态屏蔽原生身份，普通认证读取不静默修复，显式登录可重新预检恢复。保留 key 不进入插件 Storage 命名空间。

**B04 旧端活动与镜像分歧**

- 操作：准备有效旧刷新锁心跳，分别触发预检和存储账号请求。另在两代服务都停止后，模拟旧端修改活动 token/指针、登出或修改非活动旧行，再启动 v2 请求。
- 预期：活动心跳时拒绝操作；指纹分歧时清原生身份并换代，保留外部镜像及完成标记，要求重新登录，不把旧账号重新导入。无心跳不能证明旧端已停；首次旧数据迁入按 B02 展示停机确认，后续仍按支持策略停机交接。

**B05 回退与整库恢复**

- 操作：v2 登录并刷新后完全停止 v2；先用旧结构读取器验证镜像，再在 C 层用指定旧客户端登录使用。旧端刷新/换账号/退出后完全停止旧端，返回 v2。分别恢复升级前备份与迁入后备份。
- 预期：旧端读到最近提交的镜像；返回 v2 后发现差异并要求重登。升级前备份无完成标记，重新走首次登录确认；恢复后的 token 若已被轮换，实际刷新拒绝后进入 SignedOut。恢复结果以快照当时状态为准，不另设“跳过导入”或交还状态机。

### 刷新、身份与缓存

**B06 两个 v2 进程刷新同一账号**

- 操作：以两个独立进程/数据库连接共享隔离库，使用不同监听地址，确认不是客户端连接了同一个选主服务。同时触发即将到期 token 的请求，fixture 挂起并释放 refresh；再强制旧响应迟到。
- 预期：正常竞争不重复消费同一个 refresh token；陈旧结果不能覆盖胜出的 token。原生凭据、镜像、活动指针与指纹提交一致；普通 rotation 不改变账号/cacheIdentity，不清有效离线快照。

**B07 退出或换账号期间的迟到结果**

- 操作：分别挂起 A 的 refresh、OAuth 或目录请求，随后退出，或重新 `auth login jolli` 登录 B，再释放旧结果；覆盖另一个 v2 进程发起退出的情形。
- 预期：退出不等待被挂起的刷新网络；A 不能复活或覆盖 B。后续认证发送/401 重试不能借用 B 的身份，旧目录不能发布或落盘。本进程退出同步失效账号内存和缓存；另一进程在下次受保护的请求/缓存校验发现持久 generation 变化后失效。已经发出的网络请求无法撤回，不以此作为失败判据。

**B08 认证拒绝与暂时故障**

- 操作：fixture 分别返回明确 refresh 拒绝、断网、超时、5xx；组合已过期和仍有效的 access token。再验证“无 refresh 且已过期”与“无 refresh 且 expires=0”。
- 预期：明确拒绝或无 refresh 的到期 token 进入 SignedOut；暂时故障且已过期时为 Unavailable，保留账号；未到期可使用现有 token。长效 token 不因显式刷新联网。刷新省略 refreshToken/baseUrl 时保留原值。

**B09 401 恢复和请求目的地**

- 操作：同一身份的第一次模型请求返回 401，refresh 返回不同 token；再覆盖连续 401、相同 token、换账号、流 body、非允许目标地址及重定向。
- 预期：可重放请求最多重试一次，且必须同身份、不同 token；流 body 不重放。refresh 暂时失败时请求报可重试的 Unavailable；之后的重试在 refresh 成功前只请求新 token，不再发送被拒 token。错误目的地及跳转目标收到的秘密请求数为零；vendor API-key header 被清除，不只检查错误文本。

**B10 开发覆盖边界**

- 操作：已有数据库账号 A 时，以 canonical `JOLLICODE_JOLLI_TOKEN` / `JOLLICODE_JOLLI_BASE_URL` 启动隔离服务，成功请求后模拟覆盖 token 被拒绝；随后停止服务、移除覆盖并以同一数据库重启。环境变量设置在服务进程，不只修改 CLI 子进程。
- 预期：覆盖优先且只读；拒绝不刷新、不回退、不清数据库 A。移除后 A 的持久状态仍完整；公开视图和日志不含覆盖 token。

### 目录、授权与模型对话

**B11 目录状态与总预算**

- 操作：通过 `integration.get/list` 观察 `experimental.modelCatalog` 的 `providerIDs`、`generation`、`status` 和可选 `error`。分别制造 loading → ready、empty、failed、持续 loading；加入多个目录及等待中的 generation 变化。
- 预期：CLI 区分四种状态；empty 正常完成目录等待但不产生虚构模型。显式参数、配置或 agent 选择的 provider 目录 failed 时明确失败；列出全部模型及没有指定模型的默认运行将 failed 视为可选目录已结束，继续使用可用的其他 provider，仍等待其他 loading 目录。目录持续 loading 时，`models` 在预算用完后跳过它并以 0 退出；显式选择该目录模型的 `run` 等待 Server 在其 45 秒刷新期限后报 failed，Server 不再应答时 60 秒后报 "Timed out waiting for model catalog" 并以 1 退出。`models`/`run` 的可选目录每次调用共享 20 秒预算，必需目录各自至多 60 秒，均不按 generation 重置。认证 integration 激活使用独立的至多五秒等待，不等待模型目录；Server 仍立即返回当前加载结果。

**B12 目录未就绪时的 Session 零写入**

- 操作：分别用新会话、`--continue` 和现有 Session 的 `--fork` 执行 `run`，在该 Session 的实际 Location 让目录失败或超时；另一 Location 保持 ready。
- 预期：返回错误，失败前后无新 Session、fork、消息或 prompt 写入，父 Session 不变。不能因另一 Location 就绪绕过等待；ready 后重试才允许创建和执行。

**B13 grants、默认与 fallback**

- 操作：目录组合允许/拒绝 grant、inactive 模型、未知协议、空目录和 grant 收缩；分别请求合法显式模型、非法/撤销模型及默认模型。
- 预期：provider/model 发布前完成过滤，合法显式选择保留。默认/fallback 只能来自过滤后可运行候选；无候选时为空或明确不可用，不能恢复未授权 provider。重新认证后的旧目录不能覆盖新 generation。

**B14 四种原生协议完成流式对话**

对下表每行通过编译 CLI `run --model <provider>/<fixture-model> --format json` 发起一次对话。fixture 返回该协议的最小合法流式响应；断言 CLI 最终文本、真实 upstream model、Bearer 和 tenant，并记录实际请求路径。

| 协议                    | Provider                  | 预期路径                                              |
| ----------------------- | ------------------------- | ----------------------------------------------------- |
| Anthropic               | `jolli-anthropic`         | `/api/v1/messages`                                    |
| OpenAI Responses        | `jolli-openai`            | `/api/v1/responses`                                   |
| Google                  | `jolli-google`            | `/api/v1beta/models/<upstream>:streamGenerateContent` |
| OpenAI Chat Completions | `jolli-openai-compatible` | `/api/v1/chat/completions`                            |

制定计划时只有最后一行有编译流式证据；本轮四协议结果见验证记录。另验证请求通过私有 HTTP transport，配置 WebSocket 或非 chat 媒体模型不能绕过身份校验；chat 图片输入按目录 modalities 验证，不把全部图片输入误判为禁止。

### 秘密、远程终端与宿主接口

**B15 受管凭据保护持续有效**

- 操作：在 flag 开/关、插件冷态/失败/reload 下查询策略；执行公开 create、显式 `auth export jolli`、全量 export、纯 Jolli import、普通凭据在前的混合 import；再对已接管空库/脏库重复 `auth logout jolli`；未接管/损坏标记的数据分别通过 integration 和 Credential ID 删除。
- 预期：受管 create/import/export 始终受限；混合 import 在任何写入前拒绝，全量 export 排除 Jolli。登出幂等且不依赖公开 Credential ID；普通 integration 原有行为保持。扫描 API、CLI、配置、事件和诊断日志，无 access/refresh token 或服务密码。

**B16 真实终端与远程完整 URL 回调**

- 操作：先用 PTY + fixture 验证提示和输入，再在 C 层用机器 A 的服务、机器 B 的 CLI/浏览器执行 `auth login jolli --method oauth --server <A>`。B 不访问 A 的 loopback listener，把浏览器跳转的完整 URL 粘贴到 CLI；先提交错误 URL/state，再提交正确值。
- 预期：错误输入可重试，正确提交完成；本地 loopback 与粘贴任一路成功均只提交一次。取消、过期、重放和迟到回调不能覆盖账号，listener 清理。非 loopback `--server` 且无 TTY 时明确提示使用交互粘贴或 SDK，不无限等待。

现有 SDK `integration.oauth.complete({code: <完整 URL>, ...})` 用例只算协议级证据，不能替代本项的终端及跨机验收。

**B17 组织作用域与阶段 4 接口交接（宿主集成）**

- 操作：通过宿主 harness 分别调用 `JolliAuth.current()`、`localRequest(scope?)` 和 `request(scope?)`，传 O1/O2，并以相同 scope 配置私有 transport 发出真实 fixture 请求；捕获身份后换账号，再执行 `assertCurrent` 和缓存发布。
- 预期：`current()` / `localRequest(scope?)` 不迁入、不刷新、不联网；`request(scope?)` 可检查受管状态并刷新 token。实际发送时验证身份，组织请求具有正确 `x-tenant-slug` / `x-org-slug`，不串组织或账号。生命周期失效可被阶段 4 消费。此项记录为宿主集成证据，不声称存在 CLI 切组织入口。

**B18 开关与宿主模式（编译及宿主集成）**

- 操作：检查 `GET /api/experimental/flag` 的服务端实际值；验证仅 local/dev 默认开启，latest、beta、分支 preview 等其他渠道默认关闭，以及显式 `JOLLICODE_FLAGS=jolli_login` / `-jolli_login`。认证 smoke 会显式启用开关，不能用于证明默认开启。分别用 CLI 默认模式及宿主 API `ServerOptions.experimental.jolli.mode: "desktop"` 装配服务，尝试用户策略覆盖。
- 预期：新 OAuth/provider 接线服从开关，全局保护不降级。CLI 默认范围可被明确用户策略覆盖；Desktop 模式策略上限不能被普通配置放宽，组织受管策略仍优先。Desktop 模式没有对应 CLI 参数；新版 Desktop 的服务复用留待 C05。

## 6. C 层：发布前产品验收

| ID                 | 依赖与责任角色                                            | 操作与必需证据                                                                                                                                      |
| ------------------ | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| C01 真实服务       | Jolli 后端/验收负责人提供受控账号、tenant、组织及模型权限 | 浏览器 SSO、拒绝授权、真实 refresh rotation、退出重登、一次真实流式对话；记录环境和脱敏服务请求 ID。四协议按实际产品承诺分别验证，不以 fixture 代替 |
| C02 平台           | 各平台发布负责人提供原生 Windows/macOS/Linux 环境         | 每平台至少复跑登录、目录/对话、粘贴/取消、重启/退出、旧库备份路径和锁；记录 OS/架构及产物 hash，WSL 单列                                            |
| C03 指定旧版与恢复 | 迁移负责人确认支持范围、安装包和脱敏旧库                  | 按 B02/B05 验证历史保留、镜像回读、停机回退及整库恢复；Windows 0.0.1 必须使用原版，不假定可以给已安装客户端补丁                                     |
| C04 实际跨机       | 验收负责人提供两台机器及正常认证的服务连接                | 按 B16 验证 B 浏览器无法到达 A loopback 时仍能粘贴完成；包含非交互明确失败，不以同机 SDK 模拟替代                                                   |
| C05 新 Desktop     | 阶段 8 负责人完成新版宿主接线                             | 验证先 CLI 后 Desktop、反向顺序、共享登录/退出与缓存失效、已有服务复用的模式/策略规则；不能直接把 CLI 服务视为已有 Desktop 上限                     |

目前这些依赖尚未全部就绪，状态保持“待验收”。责任人需在执行登记中指定姓名；待外部条件不等于通过，也不阻塞阶段 4 继续使用已交付接口。未采用的远端配置端点不列为本阶段门槛，未来启用时单独验收其契约。

## 7. 执行顺序与结果登记

1. 固定提交和产物，完成 A 层；先区分环境失败与产品失败。
2. 补齐 B01–B05、B15 的数据/秘密边界，再执行 B06–B10 的刷新与身份竞争。
3. 执行 B11–B14 的目录和四协议链路，再完成 B16–B18 的终端/宿主验证。fixture 调度可复现后再接 CI；CI 有明确总时限，不自动重试掩盖失败。
4. 外部条件齐备后执行 C01–C04；阶段 8 完成接线后执行 C05。相关能力发布前关闭失败和待验项。

每个用例登记：ID、实际提交、产物 hash/渠道、OS/架构、执行人、时间、测试层级、步骤或命令、预期/实际、结果、脱敏证据路径及缺陷链接。结果使用“通过 / 失败 / 待执行 / 外部条件未就绪”；未运行的条目保持待执行。

执行结束清理 fixture 子进程、临时注册和测试目录，确认没有遗留持有数据库的服务。失败保留经过脱敏的日志和必要私有现场，修复后复跑受影响链路；产物发生变化时重新建立 A 层基线。

本计划交付物为用例记录和对应验证证据。计划条目本身不构成通过证据；实际执行、装配修正与待验边界单独登记在验证记录中。

## 本轮审查补强与发布依赖

- 未接管 logout 必须拒绝且零写入；随后首次登录仍须生成备份并确认。纯新库 logout 不产生 marker。native-only 重复/损坏数据同样需要备份确认；单条坏 native 不能覆盖有效旧账号。
- 插件公开 `connection.resolve` 在 OAuth 刷新前拒绝受管秘密；冷插件、flag 关闭、过期与未过期 token 都覆盖，普通凭据与可信宿主模型请求仍正常。
- assistant-choices 首次 5xx、连续失败、缓存重启、旧版 partial 空快照及恢复成功分别验证；未知授权不能扩大模型集合，已验证的缓存授权与明确无限制授权保留原语义。
- 目录认证失败、账号切换和端点拒绝不重试；网络、429、5xx、暂时刷新失败按有界策略重试。401 后刷新暂时失败须保留账号并关闭已放弃响应体。
- Rust/TS 远程非交互粘贴登录应立即报错并取消 attempt；无 target 的 auth list/MCP 不依赖 Jolli 注册。拼错 target 在冷注册预算结束后报告 Integration not found。
- **发布依赖：PKCE 尚未实现。** jolliedu 的授权码签发与 `cli-exchange` 必须支持并强制校验 S256 challenge/verifier，客户端须配套接线并通过错误 verifier、缺失 verifier、码重用和回调拦截验收。本 PR 不修改后端；完成配套前不得把当前粘贴授权流程视为可正式发布的完整安全方案。
- 模型目录当前没有 context/output 上限字段，客户端继承通用 200k/32k fallback。已核对本地 jolliedu 源码的输出上限裁剪，尚无证据证明该 fallback 导致所述 400；不能据此承诺客户端上下文预算正确。发布验收必须用实际 gateway 的最小上下文/输出模型验证预算与裁剪，后续目录契约应提供真实上限，不能把默认值宣称为模型能力。
