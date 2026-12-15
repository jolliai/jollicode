# 阶段 9A：运行时与功能交接

当前源码与评审入口为 [PR #107](https://github.com/jolliai/jollicode/pull/107)，基于已合入 `opencode-v2` 的阶段八 PR #102。阶段九使用独立的 `jolli-release` 分支与 worktree。9B 发布工程尚未开始，CLI/Desktop 的真实更新源保持关闭。

本文登记当前契约和验证边界。历史机器目录、临时 PID/端口、未提交的复现脚本和 rebase 前提交号不作为可交接入口；可重复验证使用仓库中的测试及脚本。本文的功能测试不代表已签名安装包、真实账号或正式安装源验收。

## 通道和版本

| 范围 | 当前契约 |
| --- | --- |
| Jolli 开发覆盖 | 只有原始通道恰为 `local` 或 `dev` 才允许开发凭据、gateway、JOLLI_URL 和用户策略覆盖；其他值均严格，包括 `pr`、分支名、`detached`、空字符串和未知值 |
| GUI 通道映射 | 映射仅用于应用身份，不能将未知原始通道变成可覆盖的 dev 构建 |
| 服务版本 | Desktop、显式 replace 和 service start/restart 使用共享 ServiceVersion；同 major/minor 的兼容较新 patch 可复用，可比较且较旧的 owner 可以升级；较新或不可比较的 owner 不可由旧客户端停止替换；注册的受管状态与调用方不同时任何一方都不替换、不在超时恢复时终止（见 jolli-login.md） |
| CLI 初连 | 完整 TUI 与 mini 仅 local 使用 `ignore`，其余通道使用 `replace` 和 ServiceVersion 矩阵；api、run 依赖默认 `ignore`。初连、重连和私有交互传输沿用所选策略。显式 URL 警告后继续，不自动替换 |
| 独立版本 | Desktop 使用 OPENCODE_VERSION，CLI pin 使用 JOLLICODE_CLI_VERSION；不得用 Desktop 版本隐式选择 CLI |
| 资源 | 二进制仍为 opencode-cli / opencode-cli.exe，旁文件为 jollicode-cli.version。所有 Desktop 打包（含 dev）要求显式 CLI pin，并验证旁文件与 pin 一致 |

日常源码运行默认为 local；日常编译显式设置 OPENCODE_CHANNEL=dev。清除通道和版本覆盖后的分支构建用于验证严格模式，不能把其开发覆盖失效当作故障。

## 数据库、登记和生命周期

| 通道 | 默认数据库 | 登记 | 默认端口 |
| --- | --- | --- | --- |
| latest / prod / dev / beta / next | jollicode.db | service.json | 0xC0E0 |
| local | jollicode-local.db | service-local.json | 0xC0E1 |
| pr / 分支 / detached 等 | jollicode-通道.db | service-通道.json | 通道哈希 |

Windows 将共享与 local 端口分别映射为 0x70E0 / 0x70E1。显式 DB 覆盖或不同 XDG state 不能让两个托管/前台服务打开同一物理库：这两种服务模式在监听前持有规范化数据库路径的租约，监听失败释放租约。stdio 独立客户端保留上游共享 SQLite 访问和各自的 stdin 生命周期；ACP、--standalone、disabled 配置不再因已有后台服务被一律阻断。stdio 不安装注册服务的重启恢复扫库；此边界不是多进程 Session 执行的集群所有权或 exactly-once 保证。

所有 Flock 租约维护心跳。processBound 租约中，已记录身份的同主机活进程不因休眠或同步迁移期间心跳过期而失锁；PID 已死或操作系统启动身份确认复用时可恢复。身份未写入时，只有确认该 PID 的进程晚于租约创建才使用默认 60 秒心跳回收。读取不到足够的进程信息时保留同机活 PID 的租约。Windows 使用系统进程启动时间，沿用已有身份格式，PowerShell 作为后备。macOS 的 ps 统一使用 UTC，并用创建时间兼容旧本地时区记录。外部主机/无有效元数据同样使用心跳兜底。普通心跳模式与 processBound 的真实崩溃恢复分别验证。

旧 prod 登记与已标记的共享副本一致，且记录的进程身份仍匹配时，客户端跳过重复迁入。副本缺少身份时重新探测，验证健康响应与进程身份后补写。更新已有副本时原子替换，首次迁入用独占写并保留并发登记的赢家。新版的共享登记迁入、清理和写入使用同一把锁。阶段 9A 基线 `6894f34a13` 清理旧 `service-prod.json` 时仍使用旧文件自己的锁。更早版本也有独立的登记写入路径。升级或回退时，先停止由旧 CLI 或 Desktop 内置旧 CLI 启动的服务，再用新版本管理登记。

共享通道的托管启动继续检查旧 prod 登记和共享副本。一次性命令依次对当前登记、旧 prod 登记和可归属本通道的旧哈希登记执行只读探测。文件库遇到替换中的登记或仍在启动、停止的相关服务时提示重试。选中 `:memory:` 的一次性命令无法复用就绪服务时，可直接启动独立内存库。

显式 `--standalone`、服务配置为 disabled 和 `run` 自动回退在打开文件库前都会检查本通道和相关共享登记。新版托管服务把实际打开的规范化数据库路径写入私有登记。路径比较覆盖符号链接和硬链接。可验证为不同的库时允许独立启动。同库或无法确认库已分离的旧服务须先停止。通道默认值可帮助诊断，配置里的 DB 值、401 或健康探测超时均无法证明旧服务实际使用了哪个库。正常就绪的现代服务保留现有 stdio 共享行为。SQL 迁移继续由 SQLite 写事务串行化。

文件或父目录尚未创建时，解析已有的上级目录及符号链接，再比较数据库最终会打开的路径。确认路径分离后可创建私有库。读取登记路径遇到权限不足时报告错误。已验证进程身份的现代服务若未提供可用的健康响应，独立启动提示等待响应，持续失败时可用对应通道的 `jollicode service stop` 停止服务后再试。

旧进程确认已退出或记录的操作系统进程身份确认 PID 已复用时，持锁清理未变化的登记。活进程的登记保留，错误给出 PID、文件路径及停止或重试步骤。身份未验证且无法自动清理时，先通过系统进程管理器确认登记的服务已停止，并确认没有服务在用该库，再移走过期登记重试。卸载继续处理其他登记和安装文件，为可能仍在运行的服务保留缓存，并以非零状态报告部分失败。活双 owner 阻止普通连接自动迁入。status、stop、heap-dump 使用只读选择，优先活的当前 owner，其次可归属本通道的活旧 owner。分支通道不会因版本号相同而选中正式共享服务。损坏配置须保留，诊断和停止可独立执行。

显式 service restart 默认清理持久终端；用户主动触发的 TUI “Restart service” 请求 handoff；自动重连使用 `ensure({ reconnect: true })`。不能替换较新 owner 时继续保留服务，同时 CLI 在 stderr 说明未重启。Desktop 退出停服读取已解析元数据，不重新哈希或复制 CLI；没有缓存元数据时拒绝停止未知 owner；受管服务不在 Desktop 退出时停止。

## CLI updater、Desktop 和 WSL

Jolli 的 Desktop 与 Web 只记录已见版本，暂不请求发布亮点。App 的 What's New 回归测试覆盖本品牌启动行为，独立组件测试覆盖弹窗翻页、焦点和关闭后续提示，更新器状态机测试覆盖亮点请求失败后的重试条件。

CLI updater 使用 Jolli 的包名与安装参数。本地 fixture 覆盖 registry、确切版本、安装器参数、失败退出和版本核对；任何显式 upgrade 仍受真实 feed 关闭开关约束。Desktop 下载、资源写入和 WSL 本地安装均使用独立 CLI pin，WSL 安装与查找使用 Jolli 路径。真实安装源、WSL 实机、签名和自更新留待后续验收。

## VS Code 与文件引用

扩展身份为 Jolli.jollicode，保留终端打开/复用、新终端及附文件命令。Windows npm .cmd shim 通过 cmd 启动，原生 executable 直接启动；不保留没有 CLI 读取方的 caller 标识。

文件引用使用 JOLLICODE_EDITOR_PORT 与独立认证 token，经初始化队列追加到真实 TUI 输入，保留已有文字、行号且不提交。禁止借用会自动提交的 --prompt 参数。Jolli token 只发送到明确的 Jolli 端口，旧 Claude/OpenCode 端口不带该 token；共享子进程环境与 Rust 对等实现均过滤 token，bridge 使用常量时间比较。

扩展锁文件使用默认 npm registry，下载源规范化不改变依赖版本、完整性或依赖关系。市场旧包加本地 VSIX 的升级验证不需要写正式 publisher；Remote SSH/WSL 与市场升级仍待实机验收。

## Action 首次实现

Action 尚无正式发行 tag 或浮动 latest。CLI 版本是必填确切输入，运行时不查 latest。缓存和 PATH 候选核对真实版本，只接受绝对 PATH、排除消费方 checkout 及其符号链接目标；安装器在临时 HOME 安装后复制到版本缓存，不覆盖已登录用户的 CLI。

| 事件 | 允许的活动与触发 |
| --- | --- |
| issue_comment / pull_request_review_comment | 仅 created，要求有边界的配置 mention 和 actor 写权限 |
| issues / pull_request | 仅 opened / reopened，使用配置 prompt 或 body，要求 actor 写权限 |
| schedule | 显式 prompt，workflow 本身为触发来源 |
| workflow_dispatch | 显式 prompt 与 actor 写权限 |

编辑、删除、标签、分配、关闭与 PR synchronize 不启动任务。mention 按字面量和命令边界解析，不把邮箱当命令。配置 prompt 不遮掉触发评论；最多收集 5 页、500 条评论，非可信上下文最多 16,384 字符并标注截断，实际请求另占最多 16,384 字符，超限明确失败。

Runner 调用 run --format json --auto，传 PermissionParams.auto，不设置 yolo。无文本、error 事件或取消均不冒充成功；诊断行不遮掉有效 JSON 事件。实际 write/shell 的允许及 deny 分别通过产物脚本验证。

仓库 token 与模型身份分离。模型/普通 git 使用环境白名单，保留 OS、用户、shell、XDG、代理和 CA 设置，排除 runtime/OIDC/仓库 token、任意 workflow secret、Action 输入与注入变量。模型身份来自预先登录的 self-hosted OS profile；临时 hosted runner 自动注册没有确定契约。Git 元数据检查只反映核对时的状态。Action 要求使用受信任的 runner 账号，同一账号下的其他进程仍能并发修改文件。

消费方 checkout 禁用持久 HTTP 凭据。普通 git 无仓库 token，禁用 hook/fsmonitor/helper，只信任准确 checkout 路径；认证 fetch/push 使用独立临时 bare 仓库、固定 GitHub HTTPS URL、作用域认证头并禁用重定向。同库 SSH origin 可接受，但不作为认证传输目标。非 PR 从远端默认分支起步，同库 PR 使用 pull ref。fork PR 和机器人事件在检出前跳过；模型自己提交后工作树干净也会发布草稿后续 PR。错误与取消清理 reaction/临时安装目录，重跑不覆盖前次分支。

9B 才冻结默认 CLI、建立不可变 github-v* 引用、发布并验证远端 uses 链。

## 任务开始与界面

开始任务由插件级状态机保存重试 ID，关闭对话框不取消已经提交的操作。pending 重开不能重复启动；失败或超时在关闭后仍可 toast 提示，晚到结果不切走学生当前页面。列表尚未确认成功结果时复用 started ID；列表确认后转回保留 ID 的 idle，之后会话消失会重新调用 Core。列表先于回执确认也保留该事实，不被晚到回执重新写成长期成功缓存。Core 同 ID 重试幂等，Session 删除后可按该 ID 重建。账号、位置、组及显式练习重启维度保留。

Recent Sessions 空文案与标题起点对齐，并使用会话行的字号和行高。

## 最新附件 18 项处理状态

| # | 当前处理 |
| --- | --- |
| 1 | 保持 git/token 环境隔离、临时 bare 发布与固定目标保护 |
| 2 | 租约限定托管/前台服务；stdio/ACP 共存、独立退出和共享持久会话有真实 CLI 回归 |
| 3 | 保持启动身份、心跳和 60 秒兜底，活同机进程不超时失锁 |
| 4 | 保持默认 ignore 与 one-off 的所选策略，不硬编码 error |
| 5 | 保持临时 HOME 安装，保留用户 CLI |
| 6 | 保持 HEAD 比较，发布模型自行提交的改动 |
| 7 | 明确活动白名单与 mention 边界 |
| 8 | 退出只读缓存版本元数据，不再验证二进制 |
| 9 | 诊断/停止不执行阻塞迁入，并保留通道归属和活 owner 选择 |
| 10 | 显式 restart 清理终端，复用较新 owner 明确提示；用户主动的 TUI restart 使用 handoff，自动重连使用 ensure |
| 11 | 列表确认成功后收敛缓存，覆盖确认先于回执的顺序 |
| 12 | 默认 registry，版本/integrity/依赖内容保持不变 |
| 13 | 本文改为可移植的当前交接记录，移除机器信息与无效复现入口 |
| 14 | 同步 login / app / session / tui / foundation 的旧描述 |
| 15 | 分别覆盖普通 heartbeat 与 processBound 的跨进程崩溃恢复 |
| 16 | 保持 const/提前返回；同步 process.kill 的异常边界不扩大为功能重构 |
| 17 | token 限 Jolli 端口，子进程过滤与常量时间比较保留 |
| 18 | 包含 dev 在内的打包比对独立 CLI pin 与版本旁文件 |

## 本轮验证与待验边界

涉及运行时的 fixture 使用独立 HOME/XDG、仓库、数据库和回环端口；模型交互使用本地样本服务，未接真实模型账号，测试进程由各自 fixture 清理。重任务限制为两个 CPU 核心，不操作用户活服务。

2026-12-11 的追加修改限于共享 Stories 框架、组件和 TUI 用例，未重复修改 8C 的 App/Desktop 业务实现。下表的 CLI、Server、Action、Desktop 和 Flock 结果保留自前轮相同运行时代码的验证；组件压力测试、全仓检查和变更文件 lint 为本轮复验结果。

| 检查 | 结果 |
| --- | --- |
| Action runner | 12 项、104 个断言通过；重新生成的已提交 bundle 配合固定本地 CLI，write/shell 允许和 deny 两组冒烟通过 |
| Client 服务防降级与 restart | Effect / Promise 共 10 项通过 |
| Flock 与数据库所有权 | 17 项通过，分别覆盖 heartbeat / processBound 崩溃恢复 |
| Desktop 配置、独立 pin 与退出缓存 | 36 项通过 |
| 任务开始状态机 | 4 项通过，包含列表确认先于 RPC 回复 |
| 真实作业对话框 | 8 场景 × 10 次，双 worker 共 80 次通过，零重试、零跳过；保留前轮撤掉列表确认逻辑后两个业务回归均失败的验证 |
| 浏览器 fixture 就绪与暂停 | 先等待初始 Alpha 登记，再驱动 Beta；暂停后以无指针事件的插件调用验证唤醒。3 场景 × 10 次，双 worker 共 30 次全部通过 |
| 浏览器确认计时 | 页面就绪后暂停虚拟时钟，保留 4.9 秒可见与 5.1 秒关闭断言；双 worker 重复 10/10 通过 |
| 浏览器设置与负载冒烟 | 设置整组 12/12 通过；4× CPU 节流下双 worker 的隔离挂载/真实对话框用例 2/2 通过，临时节流代码已移除 |
| 共享组件完整冷回归 | Session UI 247 项通过、1 项原有预期失败，零意外失败、零重试、零跳过、零 flaky；App 的 390 个唯一用例经 10 个互斥冷启动批次完整覆盖：389 通过、1 项上游 Lab 基线失败；零重试、零跳过、零 flaky，用例 ID 无重复、无遗漏，不宣称整套全绿 |
| TUI 编辑器与粘贴 | 通过 Turbo 复验完整 232 个文件：1,884 通过、2 项原有跳过、0 失败；整组 12 场景 × 10 次与全量并发，120/120 通过。模拟目录响应延迟时再重复整组 120/120 通过 |
| CLI 全量（两批） | 同一 71 个文件、531 项测试：522 通过、9 跳过、0 失败；1,992 个断言 |
| Server 完整测试 | 274 项通过、1 项跳过、0 失败；7,626 个断言 |
| CLI 官方 TypeScript 检查 | typecheck:tsc 通过 |
| 最终全仓检查 | 最新源码 bun run check 38/38 通过（35 项命中缓存，TUI/CLI/cli-rs 三项重新执行）。GUI 变更文件 lint 0 问题 / 28 文件 |

CLI 全量分为服务/ACP 24 个文件（184 通过）和其余 47 个文件（338 通过、9 跳过）；文件集合互斥且完整覆盖 71 个文件。未修改测试断言、时间预算、重试或跳过条件。托管服务/两个 ACP 共存、冲突诊断/停止、配置并发与三个服务启动/选举用例还分别定向通过。

最初单次完整 CLI 尝试中四项进程启动等待超时（失败服务登记删除、正常停服、并发选举、配置 worker 就绪），随后进程收到 SIGTERM，未得到最终总数，该次不计完整通过；随后上述两批全量均通过。这四项保持原时间预算单独复验均通过；新增 ACP 共存和登记诊断用例也通过。

最初的双 worker 挂载超时来自共享框架的冷加载：所有插件定义被提前载入，HTML 可用时公共模块仍未完成转换。修复后只加载目标插件，并在原有 120 秒服务启动预算内等待公共 frame、样式和 Session Preview 的静态模块就绪；预热每批最多 8 个请求，保留 30 秒挂载和 60 秒用例预算。恢复旧 eager 加载时，新增隔离回归在加载其他 15 个插件的清单断言处失败；Jolli 8 场景 × 10 次共 80 次通过。App 全量另暴露了 fixture 在初始 Alpha 登记前便切到 Beta 的竞态，已在共享 beforeEach 中等待初始登记完成，再执行测试动作；相关浏览器 3 场景 × 10 次共 30 次复验通过。两组均为双 worker，零重试、零跳过、零 flaky，没有修改生产插件的异步激活行为。另修正导入确认用例的虚拟时钟：页面就绪后暂停，再由 runFor 驱动计时，避免真实点击与断言耗时吞掉五秒窗口；原时间边界断言保留，重复 10/10 通过。

本机另观察到 Chromium 的 `ERR_NETWORK_CHANGED` 同时中止两个 worker 的模块请求，因此本轮将测试服务与浏览器放进同一个独立 Linux 网络命名空间。宿主机 swap 耗尽时的初始化超时轮次不计通过，按用户要求等待资源空闲，不中止其他项目检查。没有增加测试超时、重试或跳过条件；Session UI 完整冷回归 248 项均符合预期（247 通过、1 项原有预期失败），App 完整冷回归为 389 通过、1 项上游 Lab 基线失败（10 批覆盖全部 390 个唯一用例），不将该失败算作通过。

Lab 目录树冷启动超时另在未修改的原生 opencode v2.4.3（`4e517ca4987fd57daffef1b47dd16c31c165b114`）复现：同样为冷缓存、两个 CPU 核心、双 worker、零重试，`lab.spec.ts` 两项中一项通过、一项在目录树的 30 秒等待处失败。该项按上游基线失败登记，不算通过；未修改 Lab 生产代码或放宽断言，未保留无效的 Lab 预热实验。

2026-12-11 的 Linux CI 单元测试另暴露了编辑器 fixture 竞态：模拟服务返回的目录与进程 cwd 不同，启动时先到的文件通知会按 cwd 显示为绝对引用，而原断言只接受相对标签；随后目录同步不会重写既有标签。仅把等待从 20 帧换成真实时间仍可失败。本轮将该用例的文件路径、文件列表、Location 和 VCS 响应统一到进程 cwd，仍在初始化时立即发送通知，保留鉴权、空行范围、3–5 行、已有文本和不自动提交的全部断言；网络与编辑器状态按实际条件等待，单项测试整体仍为 30 秒。目录响应延迟的对照中，未统一目录的三个端口均失败，修复后整组 120/120 通过。临时把文件名条件改为永远不满足时，三个端口均按预期失败并打印实际文件引用所在的终端帧；原代码已恢复。完整 TUI 通过实际 Turbo 入口执行并正常退出，没有在本地复现 CI 末尾的 SIGSEGV；不据此宣称远端新一轮 CI 已通过。

Stories 原来没有独立 typecheck 脚本。用临时 App 路径配置扩展检查，旧源码有 10 个诊断，当前有 9 个；对照迁移文件名后没有新增诊断，消除了原插件 ID 的一项收窄诊断。其余既有 mock、catalog 和 story 类型问题不扩入本次修复，临时配置与诊断代码均已移除。

Action bundle SHA-256 为 `70bde481aa2bed38071622d767387b9db103c7333a0d0751983899abc908207a`。编译 CLI 的产物冒烟运行上述已提交 bundle，而非临时从源码 bundle；传入固定本地 CLI。该 CLI 是此前 Linux 验证输入，未按本轮源码重新编译，不将它当作最终源码原生构建证明。

剩余实机验收：Windows/macOS CLI/Desktop、真实 WSL/Remote SSH、真实 Jolli 账号、GitHub App OIDC exchange、市场旧扩展升级、正式安装源、签名/公证和真实更新。9B 不开始，更新源不开放。

## 2026-12-12 评审修正

本轮按当前代码核对 13 项，修正范围仍属于 9A。9B 不开始，真实更新源继续关闭，不查询或监控远端 CI。

| 项目 | 当前处理 |
| --- | --- |
| Windows npm shim | 探测使用 `windowsVerbatimArguments`，终端使用单个原样 `shellArgs` 字符串；保留对路径中不支持字符的拒绝 |
| Action 上下文 | 只投影标题、正文、作者及审查字段；触发审查优先，超限先移除最早评论，始终输出完整 JSON |
| restart 结果 | ensure 后重新核对登记 owner 与 endpoint，只有原 owner 被复用才回调；TUI 显示复用提示，不再同时报重启成功 |
| CLI 诊断 | 无事件类型的 JSON 原始值和对象均忽略，有效事件仍解析；错误事件与非零退出保留有界错误详情和 stderr |
| 兼容策略规格 | 完整 TUI 与 mini 仅 local 使用 ignore，其余通道 replace；api/run 默认 ignore。TUI 主动 restart 使用 handoff，自动重连使用 ensure |
| one-off 连接 | autostart=false 直接返回 discover 的 endpoint，不再次 ensure，交互传输使用同一个 endpoint |
| 文件锁 | EPERM 后仍核对可读取的进程身份。已记录身份但无法重读的 owner 保持保守保护。缺失身份的处理见下方复审记录。Windows 身份写入异步完成，release 等待该写入后清理 |
| 失败诊断 | 命令错误包含有界 stderr 和 CLI 错误事件详情，不再仅输出退出码 |
| PR 评论 | 同时读取 issue 讨论与 PR 行内审查评论，每路各最多五页，统一按时间保留较新的已取评论，并标记截断 |
| 手动任务 | workflow_dispatch 使用 Manual repository task；手动和定时仓库任务使用 chore 提交前缀 |
| Desktop 版本包装 | 移除忽略 channel/mode/isolated 的 serviceVersion，probe 直接使用共享 ServiceVersion.requirements；版本矩阵仍由 util 的共享契约测试负责 |
| WSL / SSH local | WSL 源码 binary 路径原本支持 local，已补本地安装实测；发布下载要求确切版本，SSH 不再尝试下载 local，明确源码与发布路径的区别 |
| 作业成功缓存 | 未被列表确认的成功结果再次 Continue 时，以相同 Session ID 让 Core 复核；等待中不能重复启动，失败时不打开失效标签 |

本地验证：全仓 `bun run check` 的 38 项成功，变更文件 lint、Action 类型检查及 bundle 重建、VS Code 类型检查与 lint 均通过。客户端服务 81 项、真实 CLI 7 项、文件锁完整 15 项及定向重复 30 项、Desktop 3 项、GUI 12 项、扩展 2 项通过；TUI 两种 restart 结果重复 20 次通过；作业组件 9 场景在双 worker 下重复 90 次通过，零重试、零跳过、零 flaky。两项真实 WSL 测试因当前平台不满足条件跳过。

另通过 Windows 原生 Node 24.18.0 验证含空格的 cmd 路径：原探测失败，修正探测与原样终端命令成功；文件锁验证后台 PowerShell 身份写入、过期心跳不能驱逐活 owner、PID 复用恢复与释放后无遗留。六组旧实现对照均按预期失败，随后恢复修复代码；没有将失败归因于超时并放宽预算。真实 VS Code Extension Host 内的 Windows node-pty、真实 WSL/SSH、账号与安装源验收仍按原待验清单跟踪。

## 2026-12-14 CI 与锁、服务选举评审修正

本次失败的 `check-cli-rs` 中，Rust 格式、clippy 和工作区测试已通过；失败项为生成物漂移：8C 已加入的 `jolli_coaching` 未同步到 Rust API 类型和 Luau 类型。通过既有生成器补齐两处字段后，再完整执行一次 `check:drift`，无文件变化。未修改发布流程，9B 不开始，真实更新源保持关闭；只读取本次失败日志，不持续监控 CI。

| 评审项 | 核实与处理 |
| --- | --- |
| macOS 进程身份 | `ps` 固定 `LC_ALL=C`、`TZ=UTC`；已有本地时区格式的身份以进程启动时间和锁创建时间辅助核对，避免格式切换驱逐仍存活的 owner |
| 身份缺失的租约 | 以进程启动时间核对 PID 是否复用，确认复用后才按 60 秒心跳回收。活 owner 或无法确认的同机 PID 不因心跳过期失锁 |
| mini 兼容策略 | 与完整 TUI 一致：local 使用 ignore，其他通道使用 replace 和共享版本矩阵；真实 PTY 用例确认旧服务被替换 |
| 并发启动让步 | HTTP 503 实际被探测为 waiting。过渡 owner 正常让步；内部 ensure 竞争进程遇到已登记 owner 时也让步，由父客户端继续判断状态、版本与替换策略。直接启动遇到真实 failed 仍明确报错；内部启动标记进入服务后即从环境移除 |
| 接管登记竞争 | 独占写入仅忽略 AlreadyExists，保留并发注册的胜者，其余文件错误继续上报 |
| 旧 prod 健康超时 | 无法确认健康的活 PID 阻止接管。启动数据库前再次检查旧 PID，覆盖已复制登记及前一次健康检查成功后超时的路径。普通客户端对一致登记保留快速读取路径 |
| 无写权限的 Action 触发 | 记录跳过信息并成功退出，不检出或修改仓库；认证 API 自身失败仍报错 |
| 空描述的 issue/PR | 未配置有效 prompt 时跳过。有正文时空白 prompt 不覆盖正文。定时与手动仓库任务仍要求显式 prompt |

本地验证补充：Rust API 类型测试 11 项通过、Rust 格式检查通过；客户端 Effect / Promise 服务测试 81 项通过。CLI 服务配置与真实 mini 各重复三轮，共 27 项通过；服务配置、mini、生命周期和运行时整组曾串行通过 17 项，新增失败 owner 的内部让步用例随后随配置和 mini 复验通过。Flock 重复三轮共 48 项通过、3 次 macOS 专属跳过；Action 重复三轮共 39 项通过。六组旧实现对照均按预期失败，恢复修复后通过。上一轮用 Windows 原生 Node 验证了无身份租约的心跳兜底，复审进一步限制了这一回收条件。macOS 专属用例已补，当前 Linux 主机无法执行，不将其算作实机验证。

最后一次运行时代码修改后，全仓 `bun run check` 38/38 通过，变更文件 lint 为 0 问题，所有本轮修改的 TypeScript 文件格式检查通过。重任务继续限制为两个 CPU 核心并串行执行；早先与生成器、Rust 编译重叠的局部超时不计通过，没有据此放宽已有等待预算。


## 2026-12-14 修复复审

复现了两个所有权边界。旧 prod 先通过接管的健康检查，随后发现请求超时，曾仍可另启服务。现在每次启动数据库前检查旧 PID，保留现有登记。身份未写入的活进程在心跳过期后也曾被夺锁。现在只有确认 PID 已复用后才为这类租约应用心跳过期，无法验证时保留锁。Windows 的进程启动时间优先通过系统 API 读取；旧 PowerShell 身份仍兼容。Action 的空白 prompt 也会回退到实际正文，手动和定时任务仍要求明确输入。

复审后全仓检查 38/38，通过 CLI 服务配置和真实 mini 9 项、Flock 16 项、Action 13 项。Windows 原生 Node 在 PowerShell 不可用时通过了身份记录、活 owner 保护和 PID 复用恢复验证。1 项 macOS 专属用例需要实机验证。


## 2026-12-14 workerd CI 与追加评审

Windows 锁身份查询的 FFI 库名在实际调用时生成，避免 SDK 在 workerd 加载阶段执行随机数操作。服务登记使用操作系统进程身份核对 PID 是否复用。新迁入的共享副本保存来源和已验证的进程身份。缺少身份的旧登记需先认证健康响应并确认 PID，文件修改时间不足以证明复用。收到 SIGTERM 后即使原登记已移除，也通过比较原进程身份判断能否升级为 SIGKILL。只有 prod 迁入旧 prod 配置。Action 固定 Git 工作目录并拒绝配置来源变化，评论收集仍保留最多 500 条，以额外一页确认是否截断。VS Code 和 TUI 各保留最近 32 条待发送引用。

本地复跑 CI 失败的 SDK 打包验证，workerd 成功启动并通过打包消费者检查。定向回归覆盖被复用的旧 PID、拒绝认证的旧服务、模型运行后 Git 配置变化、fork PR、机器人事件、分页边界和引用队列。另用隔离配置验证 beta 不迁入旧 prod 配置而 prod 正常迁入。

提交前在 Linux 本地复跑 PR 检查。官方 TypeScript 检查 35/35、受影响测试任务 35/35，CLI 529 项通过、9 项按条件跳过。编译适配器、Action 产物校验、codemode 和 workerd 打包、Client 与 OpenAPI 生成物检查均通过。Rust 格式、Clippy 和工作区测试通过，2,343 项通过、27 项按条件忽略。漂移检查未改变任何生成文件或 fixture。本机 Electron 使用隔离目录中的运行库，未调整测试断言、重试和跳过条件来应对环境缺库。
