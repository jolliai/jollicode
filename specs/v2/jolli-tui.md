# Jolli 第七阶段：TUI 插件

实现基线为阶段六 `994f864e61`，v1 行为比对源为 `ad2f687848`（v1 TUI 的上游分叉点为 v1.18.31 `a74c472ffb`），上游仍为 v2.4.3。本阶段把 v1 TUI 中的 Jolli 功能做成内置 TUI 插件，调用阶段 3–6 的接口，不改 Server 路由与生成客户端。

## 插件与开关

内置插件 `jolli.tui` 位于 `packages/tui/src/feature-plugins/jolli/`，在 `plugin/builtins.ts` 注册，可用配置 `plugins: ["-jolli.tui"]` 禁用。插件需要宿主内部能力（签名通道、`DialogIntegration`、`DialogSelect`），所以不做成外部包。新代码只用 Schema、生成 Client 与 `@opencode/jolli`，不新增对 Core 的引用。

插件在 `app` 槽位的渲染函数里取得宿主 hooks；`setup` 和命令回调没有 Solid owner，不能直接调用 `useClient()`。宿主 client 以 getter 读取，托管服务重连后不会过期（`plugin/api.tsx` 的 `client` 也改为 getter）。

命令与槽位都注册，用 `data.location.flag()` 响应式控制：`jolli_login` 关闭时全部隐藏；`jolli_session` 关闭时只保留登录与登出。`jolli_session` 在发布构建中默认关闭且是 opt-in；`jolli_login` 在发布构建和受管服务中始终开启（`Isolation.locked`），只在 local/dev 构建可关闭。客户端能读到它们，是因为阶段四已把两者列入 `ConfigFlag.ui`；本阶段不改 `flag.ts`。开关按当前 Location 读取，与 Core 的课程准入和阶段六的开聊端点一致；两个开关做了 memo，Location 或 flag 刷新而结果不变时不会重读目录。

| 命令                | 斜杠                          | 条件                         |
| ------------------- | ----------------------------- | ---------------------------- |
| `jolli.course`      | `/course`                     | `jolli_session`              |
| `jolli.assistant`   | `/assistant`                  | `jolli_session`              |
| `jolli.assignments` | `/assignments`、`/assignment` | `jolli_session` 且有签名通道 |
| `jolli.logout`      | `/logout`、`/signout`         | `jolli_login`                |
| `jolli.activity`    | 无（仅命令面板 “Course activity report”） | `jolli_session` 且已登录 |

课程会话打开时和其中每次开始运行时，插件在后台读取学校活动通知；待确认时以对话框显示，只有确认按钮算看过，并以读取时的 `signIn` 确认。`jolli.activity` 再次显示待确认或已关闭的通知，没有时显示学校开启后会上报什么。登出对话框附带同一段账户说明（TUI 没有账户菜单）。登录变化时丢弃已读取和已显示的通知。

快捷键在 `config/keybind.ts` 登记（默认 `none`），并已同步重新生成 `cli-rs` 的快捷键与配置文件，v1 的 `jolli_course`、`jolli_assistant`、`jolli_assignment`、`provider_logout` 在 `config/v1/keybind.ts` 映射到新命令。`/connect`（别名 `/login`、`/auth`）在 `jolli_login` 打开且 Jolli integration 存在时直接打开 Jolli 登录，已登录时提示用 `/logout` 切换账号。首次启动、尚无任何连接时先弹一次确认框，再打开浏览器。

## 课程目录与门禁

课程 store 只从 `experimental.jolli.course.list` 读目录，按账号记住上次的课程（最多 8 个账号），只在自动选课时读取记忆，避免另一个 TUI 实例实时改动本实例的草稿。只有一门可开课程时直接选中；有真实选择时自动打开选课，但只在首页且没有其他对话框时打开，并且只在“需要选课”由否变是时打开一次，目录重新加载不会重新挂载选课框；之后发送消息仍会提示按 `/course`。助手可用时段到点后，草稿改到仍开放的助手。`integration.updated` 没有 payload，收到后重读目录，以返回的 `account` 判断换号。会话内的课程绑定从 `metadata.jolli` 沿 `parentID` 读取。

门禁在提示词的模型检查之前执行：

1. `jolli_session` 关闭或 shell 模式：不拦；
2. 当前模型的 provider 不属于 Jolli integration（学生显式选了其他模型）：不拦；
3. 没有签名通道（显式 `--server`、attach、`dev:live`）：说明课程会话需要本机完整终端；
4. 未登录：“Signed out. Press /login to sign in again.”；
5. 新会话未选课、目录未加载、无课、无开放助手：沿用 v1 文案；目录不可达或无课时，若在首页且没有其他对话框，打开门禁对话框（Check again / Use a different account）。“Check again”等这次重读结束：有课可开时门禁关闭，若出现真实的选课选择则直接换成选课框（自动打开选课在门禁打开时会跳过）；仍不可达或仍无课时保留对话框并提示。“需要门禁”做了 memo：学生关掉门禁后，目录重新加载或助手时段边界不会再把它打开。“Use a different account”先确认登出，等 integration 报告凭据已移除后再打开 Jolli 登录（首启提示只出现一次，否则登出后没有入口；过早打开会落到刚移除账号的管理页）。目录不可达时，发送消息的提示是“Can't reach Jolli for your courses — check your connection, then press /course.”，不再误报“请登录”。

登录状态或开关变化时目录先置为未加载，避免刚登录时用登录前的 `unreachable` 结果闪出门禁。未登录时 `/course` 提示先 `/login`。

v1 的“有课但无 provider 时 `dispose + bootstrap` 自愈”不迁移，目录由 integration 事件驱动。

## 开聊与模型

课程开聊不走乐观创建。原因：乐观登记、发送等待创建、失败回滚都在 `client/src/solid/data.ts` 内部，换掉请求会失去它们。首页、有草稿、`jolli_session` 打开、有签名通道且所选模型属于 Jolli 时，提示词在 `move.getDirectory()` 之后调用宿主扩展点 `sessionStart`：

- 只为键盘发送的 normal 模式提示开课：shell 命令、`--prompt` 启动提交等不能证明是学生本人输入的提交走原生创建；有待定的工作树移动时不走空输入开聊；
- 重试 ID 以课程、助手和 Location 为键，键变化即作废且不归还命令行 ID（持有它的那次尝试可能已为旧绑定创建了会话，Core 在认领失败等情况下仍返回 `unreachable`）；`--session-id` 作为首个 ID，开课被拒（`refused`、`ForbiddenError`、`LocationNotFoundError`）时归还，`InvalidRequestError` 表示该 ID 已属于其他会话，不归还，否则之后每次开课都会取回它再失败；会话已在数据层时不等待回声；
- 开课失败时，为本次尝试新建的工作树成为目标目录，重试复用它，输入框不会停在“创建中”；
- 调用前订阅该 ID 的 `session.created`，`started` 后有界等待回声（2 秒）再 `data.session.remember()`，避免会话页的消息读取与实时事件竞争；
- `refused` 刷新目录并提示原因；`unreachable` 与传输失败保留 ID；`InvalidRequestError`、`ForbiddenError`、`LocationNotFoundError` 作废 ID（以生成客户端的 `is*Error` 守卫按 `_tag` 判断）；
- 开聊期间输入框旁显示 “Starting the chat…”，开场助手显示 “The agent is writing…”；
- 助手 `opensConversation` 时，首页空输入 Enter 只开聊并进入会话，有文字时提示先清空；空 Enter 开聊同样只接受学生本人按键，并使用 `--session-id`。

服务端可能在拒绝前已创建本地会话，该会话视为服务端状态，客户端不删除。held lines 不迁移：开聊完成后才发送学生文本，顺序已有保证。

模型对话框、收藏、最近只列助手授权的模型（`allowedModelIds` 为空表示不限制）；新会话的选择顺序为：学生在本 Location/agent/助手下的手动选择、`--model` 以外的助手 `modelId`、agent 默认、其余兜底。手动选择经宿主扩展点 `modelSelectionScope` 按课程与助手分开记忆：在课程 A 手动选的模型不会盖掉课程 B 助手的默认模型，回到 A 时恢复；`models()[0]` 兜底也经过滤。备用模型由 Core 以 `interactive-required` 权限 `jolli.model-switch` 让学生确认，确认后数据层应用 `session.model.selected`；TUI 只补标题 “Switch course model” 并把模型键解析成名称。未登录且没有模型时，模型芯片显示 “Jolli / Sign in with /login”。

## 会话展示

| 内容                  | 槽位                                  | 说明                                                                                             |
| --------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 课程 · 助手、开聊进度 | `prompt.footer.status`                | 32 字符截断                                                                                      |
| 首页 Brief            | `home.footer`                         | 一行，按终端宽度截断                                                                             |
| 会话 Brief 与开场白   | `experimental.session.header`（新增） | 固定在会话记录上方，Brief 一行、开场白最多两行；开场白读 `session.get`（Server 路由，不依赖 Core 插件加载），含 v1 `jolliOpener` 回退，读取失败或断线时仍在读取的，重连后重读 |
| 任务头                | `session.composer.top`                | 签名 `get` + `tasks`；会话由忙碌转为空闲时刷新（读数据层的会话状态，它由 `session.execution.*` 事件维护，重连后重新同步），空闲期间每 30 秒刷新（`get` 返回 null 判定非任务会话后停止）；读取失败（含 Core 的 `{ error }` 回复）保留上次结果；任务不可再做时提示只读，暂不可用（助手关闭、未授权模型、顺序等待）时另行提示 |
| 引用来源              | `experimental.session.answer`（新增） | 课程会话中，除非目录明确说该助手不显示引用（Core 只为 `showCitations` 助手选择并保存来源，所以目录读不到或已不再列出该助手时仍显示已保存的来源）；插件级共享 store：同一时刻挂载的页脚按会话合并为一次 `jolli.course-sources/answers`（每次最多 100 条），全插件只订阅一次事件；本轮 `settled` 时只重读该页脚；读取失败（如冷 Location 上 Core 插件尚未加载）后在 `plugin.updated` 时重读；重连后重读所有尚未选好的页脚（含读取中，断线期间的 `settled` 会丢失）；重读失败时保留已显示的来源 |

开场白与 v1 不同：v1 画在会话记录最上方。v2 的会话滚动区在分页加载时依赖子节点只有消息行，多放一个节点（哪怕高度为 0）就会让 8 项历史分页测试失败，所以改为固定头部。

## 作业

`/assignments` 从 `app.tsx` 迁入插件，对话框移到 `feature-plugins/jolli/dialog-assignments.tsx`。作业行显示课程、截止时间与进度；任务行显示状态（Submitted、Handed in、No longer needed、Do this task on the web、Waiting、In progress、Started on another computer、Not started，可选任务加 `Optional ·`，等待前置任务显示 en/es 顺序文案）；参与型任务带本机会话时可 “Restart … · Start a new practice session”。不能开始的任务列在对话框底部说明区，不作为禁用行，因为 v2 的 `DialogSelect` 会隐藏禁用行。会话在其他目录时 v1 提示的 “Open jollicode there” 不迁移：v2 的会话标签可跨 Location 打开。

Core 的 `jolli.course-task.tasks` 为此新增可选字段：每个可选任务带 `standing`（由 `@opencode/jolli/assignment-actions` 的 `taskStandingOf` 决定）与 `restartable`，另返回 `unavailable` 列表（标题、`partId`、`standing`、`readOnly`）。`readOnly` 表示任务已不能再做（已提交、不再需要、在网页完成、作业已上交、课程已结束）；为假时只是暂不可用（助手关闭、未授权模型、顺序等待），任务头据此区分“只读”与“暂不可用”，不再由“不在可选列表中”反推。旧客户端忽略这些字段。已有本机会话、之后被加了顺序要求的任务仍可继续，作为可选任务返回（与 `taskActionsOf.canContinue` 一致）。`standing.kind` 是封闭枚举，新增取值需同时更新解码它的客户端；课程任务 RPC 只经本机签名通道调用，而兼容的较新 patch 服务可以被较旧客户端复用；新增字段须保持可选并由客户端按支持范围处理，不能假定客户端与服务端版本总是相同。

## 引用来源接口（Core）

`jolli.course-sources` 新增：

- `answers({ sessionID, messageIDs })`：一次读一个会话的多个页脚（最多 `MAX_ANSWERS` = 100 条），会话、绑定、账号与归属只校验一次。对每个消息先在其文本部分里找已存结果；找不到时沿“本轮终止消息 → 答案位置”的指针（键含账号指纹）找到更早的答案，返回 `[{ messageID, answer: { messageID, part, sources } | null }]`。本轮最后一步没有文字时，答案在更早的消息上，而客户端的页脚在终止消息下。不把结果写进消息投影：那会让来源选择（异步、可失败、按账号归属）进入持久会话事件，违背“持久事件只记不可约事实”；批量接口已消除逐行请求；
- 无候选时也持久化空结果，“没有来源”与“还没选好”可以区分；
- 选择结束（有来源、无来源或失败）后发 `settled { sessionID, messageID }`，`messageID` 为本轮终止消息，由 Service 的 PubSub 桥接到插件 RPC，订阅立即启动；
- 子代理来源查询失败时不写空结果，“没有来源”只表示确实没有候选。

这是阶段六“阶段七、八不再改 server”承诺的例外：只改 Jolli 自有的 Core 文件与 RPC，不涉及 HTTP 路由与 OpenAPI。阶段八 App 可直接复用。

引用来源的结果与“终止消息 → 答案位置”指针的 KV 键以 Session ID 开头（`jolli:course-sources:<sessionID>:…`、`jolli:course-sources-turn:<sessionID>:…`），删除会话时由 `JolliSessionBinding.removeSessionKeys` 一并清除；会话存续期间保留。键格式变更前写入的结果不再读取，只影响开发期数据。

## 品牌

终端标题 `Jolli Code` / `JC | 标题`、退出提示 `jollicode -s`、侧栏引导（提供 Jolli integration 时为学校账号与 `/login`，否则为品牌化后的上游文案）、统计页标题、权限输入提示、更新对话框、排障提示词、设置说明与统计页域名改为引用 `Brand`。崩溃页改为复制“版本、系统、终端、错误、完整堆栈”并提示邮件发往 `Brand.supportEmail`。默认主题 `jollicode` 是 `opencode-classic` 的别名（v1 配色），旧配置 `theme: "jollicode"` 继续可用；未知或损坏的主题、mini 模式的默认值同样指向它。`script/rebrand.ts --check` 登记了这些文件，防止上游同步时改回。

以下保留：上游 Go/Console 计费推广只在使用上游 `opencode` provider 时出现，CLI 默认只开放 Jolli provider，不可达；编辑器集成已接入 Jolli VS Code 扩展，使用 `JOLLICODE_EDITOR_PORT` 与仅发往该端口的 `JOLLICODE_EDITOR_AUTH_TOKEN`；旧 Claude/OpenCode 端口保留兼容且不附 Jolli token，clientInfo 沿用现有协议；代码注释与上游 provider 显示名不改。

## 连接模式

| 模式                                | 课程功能                                                   |
| ----------------------------------- | ---------------------------------------------------------- |
| 默认后台服务 `jollicode`            | 完整可用（POSIX socket / Windows DPAPI 签名通道）          |
| `--standalone`                      | 完整可用                                                   |
| 显式 `--server`、attach、`dev:live` | 课程开聊与门禁提示不可用原因；作业命令不出现；任务头不显示 |
| `--prompt` 启动提交                 | 走普通 API，课程模型只接受键盘发送的可信学生输入           |
| `jollicode mini`（本机 TTY）        | 完整可用，见下节                                           |
| `mini --server`                     | 不能开课或续接课程会话，在 Start 前说明原因                |
| `run`、ACP、GitHub Action           | 不支持课程会话，在 Start 或创建会话前拒绝（D1 方案 A）     |

没有签名通道时，`/course`、`/assistant` 只提示原因，不打开选课框；选课框与门禁对话框也不自动弹出。

## mini 课程入口

v2 mini 前端没有 TUI 插件，课程入口分两半：CLI（`packages/cli/src/course-entry.ts`、`mini.ts` 的 `createMiniTargets`）决定打开或续接哪个会话，移植 v1 `run/course-session.ts`；mini 前端（`packages/tui/src/mini`）负责选课框、开场白、模型授权过滤和可信提交。两个开关都打开（与 Start 路由相同）才进入课程模式；关闭时 mini 行为不变，`--course`/`--assistant` 只说明课程会话未开启，不读目录。

- **可信提交：** mini 在 stdin 与 stdout 都是终端时向 `ServerConnection.resolve` 请求交互通道，只有页脚键盘提交（`RunPrompt.interactive`）经 `interactivePrompt`/`interactiveCommand` 发送，命令带 `experimental.messageID`；`--prompt`、管道输入等启动提交始终走普通 API。没有通道（`--server`、非终端 stdin）时：`--course` 与续接课程会话拒绝，新会话为普通会话，`/course` 只提示原因。
- **新会话：** 一律经 `experimental.jolli.session.start` 开聊（与 TUI、Desktop 一致），会话 ID 由客户端生成，未获应答（传输失败、5xx、`unreachable`）时用同一 ID 重试一次；4xx 与 `refused` 是应答，`refused` 按 `startRefusalMessage` 说明。`--course` 按 id 或代码（不区分大小写）匹配，`--assistant` 按 id 或名称；未给 `--course` 时，只有一门可开课程直接用其默认助手，有真实选择时打开选课框，关闭选课框则不开会话。
- **模型：** `--model` 必须属于 Jolli provider 且在助手授权内，否则在 Start 前拒绝；未给时依次取当前模型（`/new`）、助手默认、授权首个，均须通过同一判定。首个提示使用 Start 返回的会话实际模型。模型选择器按授权过滤：授权为空不限制，读不到授权（`null`）只列当前模型；这只是显示过滤，网关仍强制。
- **续接：** `--continue` 选最新的**带课程**根会话，没有时拒绝；`--session` 续接的会话（或其祖先）没有课程时拒绝。续接只用新目录校验 `--model`，不因课程已关闭而拒绝；读不到目录且没有 `--model` 时授权记为 `null`。`--course`/`--assistant` 不能与 `--continue`/`--session` 同用，`--assistant` 需要 `--course`。
- **`/new` 与 `/course`：** `/new` 每次用新目录从离开的会话重新解析课程，`prefer` 为当前模型。`/course`（别名 `/assistant`、命令面板 “Switch course”）打开页脚选课框，行按课程分组，每行一个当前可开的助手；选中后以该课程与助手开新会话。
- **开场白：** Start 记录在会话上，不是消息；mini 在首个提示前以助手文本显示一次，重放不会画出。
- **学校活动通知：** 课程会话打开或续接时、以及每次提示时，mini 在后台读取通知；仍待确认时把服务端原文打印进终端滚动区，再以读取时的 `signIn` 确认（mini 只在终端中运行）。续接时在重放重置清屏之后才读取，避免通知未被看到就被确认。读取或确认失败不阻塞提示，下次再查。非交互的 `run` 在创建前拒绝课程会话，因此没有通知。

v1 `open` 的“`session.create` 带绑定返回 400 时用新目录重选并改走 Start”不迁移：v2 没有带绑定的普通创建，Start 是唯一的开课路径，且开课前刚读过新目录。

## 上游接缝登记

| 文件                                                      | 接缝                                                                            |
| --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| tui/src/context/host-extension.tsx（新增）                | 宿主内部扩展点：开聊、空提交、门禁、模型过滤与首选、空模型标签、`/connect` 目标 |
| tui/src/context/client.tsx                                | 扩展点注册表挂在 Client 上下文，导出 `useHostExtension`                         |
| tui/src/component/prompt/index.tsx                        | 新会话分支的开聊、门禁、空提交                                                  |
| tui/src/context/local.tsx                                 | 模型过滤、首选、空模型标签                                                      |
| tui/src/component/dialog-model.tsx                        | 模型过滤                                                                        |
| tui/src/app.tsx                                           | `/connect` 目标、品牌字串、删除阶段四的作业命令块                               |
| tui/src/routes/session/index.tsx                          | `experimental.session.header` 与 `experimental.session.answer` 挂载点           |
| tui/src/routes/session/permission.tsx、util/permission.ts | 备用模型确认的标题与模型名                                                      |
| plugin/src/tui/context.ts                                 | `SlotMap` 新增两个槽位                                                          |
| tui/src/plugin/api.tsx                                    | `client` 改为 getter                                                            |
| tui/src/plugin/builtins.ts、storybook/index.tsx           | 注册插件与故事                                                                  |
| tui/src/config/keybind.ts、config/v1/keybind.ts           | Jolli 命令快捷键与 v1 映射                                                      |
| tui/src/context/theme.tsx                                 | 默认主题与 `jollicode` 别名                                                     |
| tui/src/component/error-component.tsx                     | 复制堆栈                                                                        |
| tui/src/ui/dialog-prompt.tsx                              | 描述区限高可滚动，矮终端上输入框与提交按钮始终可见（Jolli 登录链接约 265 字符） |
| cli/script/build.ts（调用新增的 opentui-native.ts）        | 编译产物必须嵌入目标平台的 OpenTUI 原生库，否则构建失败                         |
| tui/src/mini/runtime.ts、runtime.queue.ts                 | 选课、开场白、授权过滤；键盘提交标记为可信                                      |
| tui/src/mini/footer.ts、footer.view.tsx 等                | 页脚选课框与 `/course`、`/assistant`                                            |
| tui/src/mini/stream-v2.transport.ts                       | 可信提交走交互通道                                                              |
| cli/src/mini.ts、session-target.ts                        | mini 课程选项、交互通道、`--continue` 只选课程会话                              |
| cli/src/run/run.ts、acp/service.ts                        | 拒绝课程会话                                                                    |

不要对上游 TUI 文件运行 Prettier：这些文件本身不符合本地配置，格式化会重排大量无关行。

## 不迁移与可接受损失

- v1 KV `jolli_last_course`、`jolli_sign_in_prompted` 不迁移：升级后首次需重新选课，登录提示多出现一次；
- v1 任务会话不能继续：签名 `get` 需要阶段四的 KV 证明，v1 只有 `metadata.jolliTask`；作业选择器为同一任务开新会话；
- 课程技能斜杠入口：阶段四改为模型经 skill 工具调用，学生不再用 `/<skillId>` 直接触发，待产品确认；
- v1 `DialogSelect` 的 `showDisabled`、`descriptionBelow` 不移植，改用说明区；
- 会话分享与群聊界面不在 TUI。启用 `jolli_group_chat` 时，作业对话框的组任务行可在浏览器中打开该组的任务群聊（首次打开即创建），只打开 `https` 且主机为允许的 Jolli 域的地址。

已知的后续项：

- 速度选择（`speeds()`、`speed.set`）不经课程模型允许列表过滤。Jolli provider 目前不提供 `experimental.speed`，暂时触发不到；provider 一旦提供速度档位就须补上过滤。

## 验证

本地验证记录（2026-12-05，工作树 `jolli-tui`，基于 `994f864e61`）：

| 检查                                                       | 结果                                                                                                                                                                         |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TUI 全量                                                   | 审查修复后 1840 项：1835 项通过，3 项为主题兜底改为默认经典配色后的旧断言，更新后通过                                                                                        |
| Jolli TUI 新增测试                                         | 课程 store 20、开聊 10、任务头与文案 5、引用来源 2 与其组件 2（失败后在 `plugin.updated` 时重读、只按本回答的 `settled` 重读）、应用级插件 10（含首启登录、开聊链路、模型授权与手动换模型、非 Jolli 模型绕过门禁、`/logout`、无签名通道、选课框不被目录重载重开或覆盖其他对话框），重复 3–5 轮稳定 |
| Core Jolli 插件                                            | 710 项通过（含任务状态 3 项，引用来源 `answers` 经终止消息指针找到更早答案与 `settled` 断言）                                                                                 |
| Schema / Server flag / Plugin                              | 105 / 7 / 38 项通过                                                                                                                                                          |
| 类型检查                                                   | TUI、Core、Schema、Plugin、Server、CLI、App 的 `bun typecheck` 与 Schema、Plugin、TUI、Core、Server 的官方 `typecheck:tsc` 均通过                                            |
| 根目录 lint、`rebrand.ts --check`                          | 通过                                                                                                                                                                         |
| Linux x64 编译产物                                         | 伪终端冒烟：标题 Jolli Code、首启登录确认出现且界面可响应、Ctrl+C 退出；启动中与空闲时退出均无 AbortError                                                                    |
| 编译 API 冒烟（`jolli-api-smoke.ts`）                      | 15 组通过                                                                                                                                                                    |
| 编译作业提交冒烟（`jolli-auth-smoke.ts --course-hand-in`） | 13 个里程碑全部完成；最后的“夹具无意外请求”断言因阶段五 MCP 配置请求失败，阶段六产物结果相同，属既有问题                                                                     |

编译冒烟首次发现一个只在“打开 Jolli 登录、未登录、无任何连接”时出现的卡死：首启确认在追踪型 effect 里打开对话框，而“已提示”标记异步写盘，对话框状态又被这个 effect 追踪，导致无限重开。已改为显式依赖、只在插件就绪后的空闲首页弹出一次，并补了应用级回归测试。

本机环境注意：设置了 `HTTP_PROXY` 等代理变量时，Core 群聊 feed 的回环 fixture 会超时（132 项），清除代理变量后全部通过；本机 bun 配置的镜像会被非 frozen 的 `bun install` 写进 `bun.lock`，提交前须只保留实际依赖变化。

代码审查（三名独立审查，2026-12-05）修复：首页手动选的模型被助手默认模型覆盖；新建工作树后开课失败使输入框卡在“创建中”；两个终端互写课程记忆；本轮最后一步无文字时引用来源不显示；已开始的任务被新顺序要求挡成只读；`cli-rs` 生成文件未更新；以及刚登录时闪出门禁、门禁覆盖其他对话框、shell 与非键盘提交触发开课、`--session-id` 被吞、重试白等回声、钩子按模型重复合并、主题兜底与 mini 默认不一致、侧栏文案不看开关、`rebrand.ts` 漏登记、新槽位未加实验前缀和若干测试空断言、竞态与按帧计时。`cli-rs` 其余生成文件在前几个阶段已与源脱节，且 `plugin-types-luau` 生成器因阶段六的 Jolli 类型名冲突报错（2026-12-06 已在本阶段修复，见下）。

代码审查（2026-12-06，三名独立审查，基于 `jolli-api` `b5e4664e9f` 变基后）修复：选课框在目录重新加载时重新挂载并覆盖其他对话框；引用来源首次读取失败后不再重读；门禁“Check again”失败时无提示且发送提示误报“请登录”；开关未 memo 导致无关刷新重读目录；开聊遇到 `LocationNotFoundError` 时保留注定失败的 ID；自定义的同名 `opencode-classic` 主题损坏时崩溃（改为回退到内置经典配色，同一损坏主题只报一次错）；mini 与完整 TUI 对未知主题的回退配色不一致；终端面板漏改的品牌文案（已加入 `rebrand.ts` 检查）；引用来源 KV 无清理（改为按会话的键，删除会话时清除）；以及本节开关描述不实、重复导入、品牌替换处缺 `JOLLI:` 注释。修复复核又发现一处回归并已修复：门禁“Check again”找到多门课程时，门禁关闭而选课框不再打开。新增测试覆盖：选课框不被目录重载重开或覆盖其他对话框、门禁换成选课框、`refresh()` 在加载落地（成功、失败、被取代、已关闭）时返回、引用来源组件的两种重读、损坏主题回退与只报一次、Core 的子会话无证据时写入空结果、子会话查询失败时不写入但仍发 `settled`、`settled` 经插件桥接为 RPC 事件、删除会话时清除引用来源键。

代码审查（2026-12-06，PR #98 复审）修复：学生关掉的门禁在目录重载或时段边界时重新弹出（门禁条件 memo）；门禁“Use a different account”只登出、不再提供登录；引用来源逐行请求与逐行订阅全部事件、重连后漏读（改为批量 `answers` 与插件级共享 store）；任务头把暂不可用误报为只读、读取失败时消失、非任务会话持续轮询（Core 增加 `readOnly`）；手动选的模型跨课程覆盖助手默认模型（按课程与助手记忆）；进入会话时记忆写入会话原助手而非实际草稿；开课错误改用生成客户端守卫；权限标题复用 `Lookup.parseModelKey`；快捷键描述与侧栏改用 `Brand` 和共享的 `JOLLI_INTEGRATION`。复核后不改：子会话的父会话由会话标题链接（`ui/session-link.ts`）加载，课程绑定可沿 `parentID` 找到；测试中的墙钟轮询符合 `tui-tests` 技能对请求类状态的要求。修复的独立复审又发现并修复：键变化时归还命令行 ID 会把可能已为旧绑定创建会话的 ID 交给新课程（改回直接作废）；Core 对网关失败返回 `{ error }`，任务头曾把它当成“非任务会话”而清空标题并停止轮询（现在 `get` 解码为 null 才算非任务，无法解码的回复按读取失败处理）；重连时也重读仍在进行中的读取；重读失败时保留已显示的来源；显式 `/logout` 清除未完成的换号标记；`--session-id` 已属于其他会话时开课被 `InvalidRequestError` 拒绝后不再归还该 ID（原先归还会使之后每次开课取回它再失败）。新增测试覆盖以上每项修复，并逐项撤销修复确认测试失败。

外部审查（2026-12-06，9 项）核实：两次 Enter 不会开两次课（所有提交都经过同一个 `submitting` 防重入，它保持到空 Enter 开聊结束），不改；开场白读取失败后不再重读成立，但原因不是 Core 插件未加载（`session.get` 是 Server 路由），而是断线时的传输失败，改为重连后重读；引用来源随目录隐藏成立，改为只在目录明确说不显示时隐藏（Brief 只来自目录，助手不再列出时没有 Brief 属预期）；空 Enter 开聊未校验学生按键、忽略 `--session-id` 成立，已修；`/connect` 只打开 Jolli 是本 spec 的设计（CLI 默认只开放 Jolli provider），不改；`answers` 逐条读取约每条三到五次本机 SQLite 查询，最多 100 条，量级为几十毫秒，不改；从未有结果的页脚在重连时重读成立，合并后每个会话每次重连一次请求，不改；去掉了可由推断得到的内部返回类型标注（导出函数与需要字面量类型的保留）。修复的独立复审未发现阻塞问题，据其建议补了“目录明确不显示引用时不显示”“已读到的开场白重连不重读”两个测试，开场白在重连时也重读断线时仍在进行的读取。另修 CI（`check-cli-rs`）：斜杠命令对齐测试把 `/course`、`/assistant`、`/logout` 列为 Rust 客户端例外（`parity/deviations/jolli-tui-plugin.md`，Rust 客户端不运行 TUI 插件）；阶段六遗留的 `check:drift` 失败一并修复：群聊结果 schema 的 OpenAPI 名改为 `Jolli.GroupChatResult`（线上 JSON 不变，TS 客户端的 `JolliGroupChatAnswer2` 随之改名），之后重新生成阶段五、六以来未同步的 `cli-rs` API 类型、Luau 插件类型与 parity 快照（含本阶段新增的 Jolli 快捷键）。

产品验收问题（2026-12-06）处理：
- 真实课程 Skill 调用失败：根因在网关。v2 的 `skill` 工具沿用上游，参数为 `id`（v1 为 `name`），网关只读 `toolInput.name`，找不到调用即回 404；Gemini 课程另因网关合成的工具调用 ID 与客户端不同而失败。网关改动另提 PR：同时接受 `id` 与 `name`；引用新增可选字段 `clientToolCallId`，`toolCallId` 保持网关自己的 ID（网关的读取、恢复、复刻与 v1 的复刻配对都按它匹配）；为“会话不存在”的 404 补 `code: "session_not_found"`。三项对 v1 均兼容：v1 发 `name`，新字段会被 v1 与 v2 的非严格解码忽略，v1 遇到任何 404 都回退。客户端配套已在本阶段实现：`Jolli.CourseSkillReference` 增加可选的 `clientToolCallId`，调用时的 ID 检查和历史绑定改用 `clientToolCallId ?? toolCallId`；网关复刻返回的副本若不带该字段，沿用原引用的值。网关上线前行为不变。客户端不放宽无 `code` 的 404 回退：它也包括课程已不可达，回退会列出学生已无权访问的课程技能。客户端只在把失败映射为统一文案前记录目录、调用与调用 ID 不符的原因。
- Windows TUI 缺 OpenTUI 原生库：验收用的 Windows 包以手工暂存原生包构建，`@opentui/core-win32-x64` 走了不嵌入 dll 的入口。须用标准构建脚本重出包；构建现在检查产物是否嵌入目标平台的 OpenTUI 库。
- 窄屏 OAuth 输入框与提交按钮不可见：见上表 `dialog-prompt.tsx`。

PR #98 再审（`c65e4bf69d`，7 项小问题）核实：任务头忙碌时也每 30 秒轮询（两次 RPC，一次到网关），改为只在空闲时轮询；修复复审另发现任务头监听的 `session.status` 事件在 v2 中没有任何发布者，“转为空闲时刷新”从未生效，改为读数据层的会话状态，由忙转闲时刷新；作业对话框“不可开始的任务”说明区无高度上限，改为每个任务一行（超长截断），最多占终端四分之一高度，放不下的计数并提示到网页查看全部任务（不用滚动区：焦点在选项列表上，键盘无法滚动它）；空 Enter 开聊未检查模型可用性，插件改为复用宿主的 `local.model.available`，不可用时给出与打字发送相同的提示（首页模型选择本身只挑可用模型，此路径只在记住的速度档位不在课程授权内时可达，Jolli provider 目前无速度档位）；`app.tsx` 中称 “JC” 来自 Brand 的注释不实，改为说明 `JC | ` 是固定前缀、由 `rebrand.ts` 防止改回。不改：旧格式引用结果 KV 只存在于未发布的开发数据；侧栏登录提示与 `/login` 一致（Core 在 release 构建和受管服务中总是注册 Jolli integration，只有 local/dev 构建才按当前 Location 的 `jolli_login` 决定是否注册）；mini 模式 system 主题无终端配色时的回退与完整 TUI 一致（同为 opencode 配色）。

待产品验收：真实账号与课程的登录、选课、提问、工具调用与作业提交；流式回答中退出的 AbortError；Windows Terminal、WSL 与 macOS 终端；共享服务（POSIX socket、Windows DPAPI）下的签名确认；开场白固定头部、作业不可开始任务的说明区、课程技能斜杠入口与界面语言（Core 中文错误文案）。
