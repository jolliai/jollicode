# Jolli App 与 Desktop（阶段 8）

阶段 8 把 v1 App 与 Desktop 的 Jolli 功能接到 v2 上：内置 GUI 插件 `jolli`（`packages/gui-plugins/src/jolli/`）加少量只给内置插件用的宿主契约。完整计划与决策依据见阶段 8 计划；本文记录已实现的行为与上游接缝。

## 宿主契约（8a0）

定义在 `packages/plugin/src/gui/builtin.ts`，宿主只读取随 App 发布的插件的贡献（`app/src/runtime/plugin/builtin-contracts.ts` 的 `builtinItem`）；无注册者时一律放行，上游行为不变。

| 契约 | 读取方 | 作用 |
| --- | --- | --- |
| `BuiltinComposerPolicy.metadata` | `new-session/composer-adapter.ts`（create） | 草稿建会话时写入的 metadata（课程绑定） |
| `BuiltinComposerPolicy.blocked` | `composer/model.ts`（提交前） | 拦截提交并给出原因（插件已本地化） |
| `BuiltinComposerPolicy.allows` / `preferred` | `composer/selection.ts`、`session/composer/region.tsx` | 模型列表、收藏、最近、选择的过滤；草稿首选模型（手动选择 → 首选 → agent 默认 → 配置 → 最近 → 兜底） |
| `BuiltinComposerPolicy.connect` | `composer/commands.tsx` | `/connect` 改为运行插件自己的动作（Jolli：未登录时为带预检的登录；已登录时不接管，仍打开宿主的 provider 对话框） |
| `BuiltinSessionScope` | `home/sessions/{controller,queries}.tsx`、`home/model.ts` | 首页会话的另一来源（`load` 返回 `{ data, next? }`）；实时合并经 `matches` 过滤；每页都带上开始读取时 `active` 给出的 scope key，中途换课也不会把两门课混在一起；与项目选择互斥 |
| 槽位 `draft.composer`、`sidebar.section`、`sidebar.footer`、`home.header` | `new-session/screen.tsx`、`shell/titlebar/titlebar.tsx`、`home/route.tsx` | 草稿上方、竖排侧栏会话列表上方（超过半个窗口高时滚动，已打开的标签始终有空间）、竖排侧栏底部（不随标签滚动）、首页顶部 |
| `BuiltinSessionLabel` | `session/session-identity-header.tsx`、`home/sessions/view.tsx`、`shell/titlebar/tab-nav.tsx` | 会话标题前的前缀（课程代号），显示为 `前缀 · 标题`；重命名时仍编辑原标题 |
| `builtinContext(ctx).projects(server)` | `runtime/plugin/host-apis.tsx` | 用户打开过的项目（与首页项目列表相同），不含服务自己的位置（如配置目录）；只给内置插件 |
| `BuiltinLayout.home({ server, directory? })` | `runtime/plugin/host-apis.tsx` | 打开首页并按项目筛选（侧栏项目行）；只对内置插件生效 |

草稿的 target 与 `draft.composer` 输入除 `directory`（选“新建工作树”时为 undefined）外，还带 `project`（项目根目录）：工作树建成之前，按项目的设置判断。
| `builtinContext(ctx).interactive(server)` | `runtime/plugin/host-apis.tsx` | 本机签名通道上的 `rpc.call`；不提供学生消息与权限回复；签名通道的 `allows()` 只放行作业 RPC |
| `BuiltinLayout.draft({ draftID })` | `runtime/plugin/host-apis.tsx` | 内置插件自定草稿 ID；同 ID 草稿已开时不重复开；第三方插件传入的 ID 被忽略 |
| `BuiltinLayout.completeDraft(draftID, sessionID)` | `runtime/plugin/host-apis.tsx` | 用已经创建的会话替换指定草稿，草稿在前台时直接打开该会话。只对内置插件生效 |

与 Jolli 无关的上游修复：草稿首条消息经签名通道发送（`createdSession.interactive`）；`data.session.create` 支持 `metadata`。品牌固定竖排：`Brand.tabLayout`，设置页隐藏布局切换。

## 插件行为（8a1）

- **服务器**：课程功能只在 Desktop 自己的服务（`ServerRef.builtin`）上运行，且需要签名通道；Web 版与远程、SSH、WSL 服务器显示“需要本机 App”的说明。
- **课程目录**：`experimental.jolli.course.list`，在 `integration.updated` 时重读，单次限时 30 秒（超时按“不可达”）；403 视为“未开启登录”，与“不可达”区分。已成功加载过目录后，一次刷新失败（超时、断线）保留上次的目录与账号，不清空草稿的课程，也不切到“无法连接”门禁；首次加载、登录状态变化后的加载与 403 照常显示。登录状态变化时旧的目录结果作废。服务重启或重新认证后（同一 ServerRef 的 `data` 换新），订阅与同步随之重建。可用时间窗由 `Lookup.watchBoundary` 驱动。
- **草稿课程**：按 draft ID 存绑定；有课程目录后自动选择一次（该账号上次的课程，或唯一可开始的课程；目录刷新与开放时段到点不会再选），已关闭的助手自动替换；登出或换号时清空课程草稿的未发送内容和绑定，保留原有项目与标签位置。记忆按账号存，最近的在后，最多 8 个，只在自动选择时读取。绑定只在内存中，最多保留最近 32 个草稿（插件看不到草稿关闭；Start 打开会话后立即清除该草稿的 Start 状态）：重载窗口后，仍开着的草稿按该账号上次的课程重新自动选择（插件 API 列不出仍开着的草稿，持久化后无法清理）。
- **开聊**：普通课程会话由草稿原生创建并带 `metadata.jolli`（工作树刚建好、其开关与 provider 尚未读到时，按项目根目录判断），首条消息经签名通道发出，gateway 在第一个课程请求时开会话。“助手先开口”由草稿里的 Start 按钮调 `session.start`，重试 ID 以课程、助手、目录为键；等待超过 3 分钟按“未答复”处理，可用同一 ID 重试；成功后打开会话标签并关闭草稿标签。显式选了非 Jolli 模型的草稿是普通会话；自动解析出的非 Jolli 模型被拦截。
- **门禁顺序**（`gate.ts`）：课程功能关或 shell 提交 → 放行。与 v1 一致，课程功能开启时每个会话都是课程会话：已有会话未关联课程时禁止发送（输入框上方的提示 “此会话未关联课程，无法发送消息。请新建会话并选择课程。”，点开可新建会话），已关联时检查登录与签名通道；草稿：未登录；无签名通道；Start 进行中；未选课时按目录状态（加载中、未开启、不可达、无课、无开放助手、无可开始课程、未选课）；模型不属于课程时拦截（不再把显式选定的非 Jolli 模型当普通会话放行）；助手先开口时要求用 Start（选了“新建工作树”时 Start 不可用，提示先选已有目录）。
- **登录**（`sign-in-machine.ts`）：先查受管凭据策略并预检；有旧账号数据时，确认“已关闭旧客户端”并显示备份路径后才迁入，拒绝则不迁入、不启动 OAuth；确认后旧数据再次变化则失败。随后用 integration 原生 OAuth：打开浏览器，轮询状态；粘贴模式时请学生粘贴代码；每次状态查询限时 15 秒，浏览器一步最多等 10 分钟，超时撤回本次尝试并提示；等待浏览器期间再次点登录会撤回旧尝试重新开始。完成后经主进程 Ipc `focusWindow` 激活发起登录的窗口。等待浏览器期间可取消，取消后撤回服务端的尝试，迟到的结果不再生效。
- **全屏登录门禁**（`cover.tsx`，参照 v1 Desktop 的 `onboarding.tsx`）：未登录、连不上 Jolli、没有使用 Jolli Code 的课程时，窗口被全屏遮住（`window.bottom` 槽位中的固定层，层级在应用之上、对话框与 toast 之下，登录过程中的确认框与报错显示在它上面）。未登录时为“Sign in with Jolli”，等待浏览器时显示提示与 Cancel；后两种为 “Check again”（绕过目录缓存）与 “Use a different account”。服务端尚未列出 Jolli integration、目录仍在加载或返回 403（登录未开启）时不遮挡，已登录的启动不会闪现门禁。文案与译文取自 v1 `desktop.jolli.*`。取代原先首次运行时的一次性登录提示。
- **默认位置的开关与 integration 同步**：`jolli_login` 与 integration 列表属于服务的默认位置，而数据层要等 `location.syncInfo()` 之后才知道它的真实目录（此前记为 `""`）。插件在连接后先 `syncInfo`，再按 `location.default()` 同步开关与 integration 列表；默认位置变化、重连或服务重启时重做。早先插件在 `syncInfo` 之前同步，全新服务首启时结果存在 `""` 下、之后再也读不到：没有全屏登录页、命令面板没有 `/login`，刷新后才出现（复测 F01）；`integration.updated` 也只刷新真实目录下的列表，重开后课程分区不能立即恢复。
- **登出**：确认后调用 `experimental.credential.logout`；“换个账号”在登出成功后直接开始登录。
- **会话内**：课程 `ComposerPill`（课程代号 · 助手）；标题行的 Brief 按钮显示 Brief 与开场白（`session.get`）。

## 侧栏与按课程查看会话（8a2）

- **侧栏分区**（`sidebar.section`，仅在登录、本机签名通道可用时显示，参照 v1 `app-sidebar.tsx`）：
  - **课程**：有课程时才显示。按组织分组的课程树，每门课一行：折叠箭头、课程色条（v1 的五种课程色，深浅色各一）、课程代号（悬停显示全名）；可开始的课程有 “+” 在该课开新草稿（用该课默认助手，`draft.bind`；不改变之后新草稿默认的课程，只有在草稿里选的课程才被记住），只是暂无开放助手的标 “not ready”（都不满足时列出全部课程）。展开后列出该课最近 5 个进行中的会话，没有时显示“这里还没有内容”；默认展开，折叠状态不持久化。点课程切换课程筛选，选中时展开。刷新绕过目录缓存。
  - **作业**：有未送审的作业时才显示（签名通道上的 `jolli.course-task` `list`）；点击在该作业处打开作业对话框。只在刷新、送审或开始任务、换号时重读，且要求 `jolli_session`。
  - **最近会话**：选了课程时读 `experimental.jolli.session.list`，否则读原生根会话列表；右侧有搜索（运行应用的 `sessions.search`）、筛选菜单（状态：进行中、已归档、全部；课程：全部或某门课，与课程树共用筛选）、新建会话（有课程筛选时在该课新建，否则新草稿自行选课）。根会话的事件后防抖 500 毫秒重读，子会话的事件不触发；结果按课程与状态标记，换课时不显示旧列表；读取失败时显示原因（按课程时提示重启）与 “Check again”。
  - 会话行与课程树中的会话显示为 `课程代号 · 标题`（经 `BuiltinSessionLabel`，会话页标题、首页与标签同样显示）。分区折叠与状态筛选存插件 store。
- **侧栏外壳**：`Brand.builtinSidebar` 为真时（Jolli 构建），内置分区显示期间（经 `BuiltinSidebar.active`，与分区、底栏同一条件：`jolli_login` 开、本地内置服务的可信通道可用、已登录），竖排侧栏不画上游的 Home、搜索、自动化、新会话行与已打开的标签列表，与 v1 一致，导航全部由内置分区提供；分区占满侧栏高度并可滚动。分区不显示时（`jolli_login` 关闭、网页版、远程/SSH/WSL 服务、内置服务连上之前）侧栏回到上游的行与标签列表，不会空白；布局仍固定为竖排。快捷键（如 Ctrl+B 回首页）不受影响。
- **侧栏底部**（`sidebar.footer`，参照 v1 `app-sidebar-account.tsx`）：“项目”分区列出用户打开过的项目（`builtinContext(ctx).projects`，每行带首字母图块），点项目经 `BuiltinLayout.home` 打开按该项目筛选的首页，右侧图标添加项目；最下方是账号行（首字母、姓名或邮箱、“…”），点开菜单：姓名与邮箱、Course activity report（只在 `jolli_session` 开启时）、设置、帮助（文档站）、退出登录。原先的标题栏账号项删除。
- **新草稿的目录**：当前会话的目录，否则服务器上最近用过的项目；都没有时提示先打开项目。草稿 ID 由插件生成，先绑定课程再经 `BuiltinLayout.draft` 打开。
- **课程筛选**（`scope.ts`）：不持久化；换号或登出时清除；已有筛选时打开别课的会话，筛选跟着切换（由所选课程与当前会话的课程派生，后发生者为准，`foldScope`）。经 `BuiltinSessionScope` 让首页改读按课程查询的结果，`matches` 只认根会话且课程相同；查询未返回时首页显示加载中；选项目时清除筛选，选课程时宿主清除项目选择。首页按课程按游标读到与上游首页索引相同的上限（`HOME_SESSION_PAGE_LIMIT`，500 条，Core 每页至多 200）。首页与上游一样只显示最新 64 条，搜索覆盖已读到的全部会话，不按上游首页的“每个目录最新 64 条加近 4 小时内至多 50 条”裁剪（复测 F07：第 200、499、500 条曾搜不到）；侧栏只列最新 30 条。
- **首页课程头**（`home.header`）：所选课程、回到全部会话、在该课开新会话。

## 作业、任务头与引用来源（8a3）

- **作业对话框**（`assignments.tsx`、`assignments-machine.ts`、`task.ts`、`task-copy.ts`）：由 App 的 `workspaces/course-assignments*` 迁入插件，App 的 `course.assignments` 命令与标题栏按钮删除。入口为命令 `/assignments` 与侧栏作业行（直接定位到该作业）。经签名通道调 `jolli.course-task`：`list`、`tasks`、`start`、`turnIn`。调用带上学生所在的位置（当前会话的目录，否则最近的项目，与新草稿同一规则），`/assignments` 与侧栏作业分区按该目录的 `jolli_session` 判断，任务会话建在这里，与原 App 命令和 TUI 一致；对话框每次调用都重新取签名通道。任务行写明进度（措辞同 TUI `task-copy.ts`）与 Start / Continue / Continue practicing；可重练的任务另有 “Restart”，用新会话 ID；可交多个聊天的任务（`standing.chatsHandedIn` 存在）对应的按钮是 “New chat”，继续按钮仍为 “Continue”，任务行另写已交的聊天数；启用 `jolli_group_chat` 时，组作业的 Jolli Code 任务另有 “Group chat”，经 `groupChat.openTask` 打开（首次即创建）该组的任务群聊并转到群聊页，失败留在该行并可重试；不能在此开始的任务（`unavailable`）列在下方并写明原因。开始任务由插件实例内的 `assignment-starts.ts` / `assignment-start-machine.ts` 共享管理，按账号、服务端、位置、课程、作业、任务、助手、模型、小组及原会话/重练意图隔离。关闭后重开同一任务时，进行中的开始按钮禁用；失败或超时重试沿用原会话 ID；重练或 “New chat” 成功后不再保留该 ID，回到旧聊天后再点会另开新会话；一次启动已完成但列表尚未读到成功结果时，再点 Continue 会以同一 Session ID 让 Core 复核；会话仍存在时复用，已删除时由 Core 以同一 ID 重建，不会因重开对话框另建一份。送审确认只认真实点击。送审或开始任务后侧栏作业分区重读。开始任务与送审不随对话框关闭而取消；开始请求还受插件生命周期及 30 秒超时约束。结果在关闭后才到时只刷新作业分区，不自动打开会话或抢占当前页面；对话框仍在时正常打开会话。后台提交失败或超时在对话框存活时显示内联错误，关闭后改用 toast；插件卸载后不再修改界面或提示。读取类调用仍随关闭取消且不产生取消 toast。
- **送审确认 ID**（Core `course-assignment-turn-in.ts`）：作业可送审时，`tasks` 返回确认 ID。任务头每 30 秒读取一次 `tasks`，其他窗口也可能读取。作业状态和账号未变时，读取沿用未到期的 ID 及原有有效期，已打开的预览可以跨轮询确认。有效期从首次发放起固定为十分钟。作业状态变更、切换账号或到期后，重新读取会发放新 ID，旧 ID 的确认被拒绝且不发往网关，学生须重新核对预览。Desktop 与 TUI 共用这一 Core 方法。
- **任务头**：会话输入区上方的 `ComposerPill`，显示 “进度 · 任务名”；任务只读或暂不开放时 pill 的提示说明原因；点击打开作业对话框。只读当前会话：先 `get` 再 `tasks`；会话从运行转为空闲时重读，空闲时每 30 秒重读；回答说不是任务的会话不再询问。
- **引用来源**：采用计划的方案 B。课程会话的侧区固定一个 “Sources” 标签，按轮列出每个回答引用的课程资料、作业记录与网页，用每轮的末条消息调 `jolli.course-sources` `answers`（每次最多 100 条）。每轮结束时只读一次；Core 尚未选定来源的，收到本会话该轮的 `settled` 事件、重连或读取失败后的 `plugin.updated` 时再读。助手在目录中写明不显示引用时不列该标签。方案 A（时间线行内 chip）需要改 session-ui 时间线投影，并按 App 规则跑 strobe 基准，留待以后。
- **自动批准**：带 `experimental.confirmation: "required"` 的权限请求（交任务、交聊天）在开启自动批准时也不自动回复，由 `app/e2e/regression/session-request-docks.spec.ts` 守护。

## 分享（8b）

- **入口**：根课程会话的标题行有 “Share”／“Sharing” 按钮（读 `experimental.jolli.share.readers`，有人可读时为 Sharing）；侧区 + 菜单的 “Share” 与命令 “Share this session” 打开同一个侧区标签。子会话（subagent）在 Jolli 上没有自己的对话，不显示。只在登录后显示。
- **面板**（`share-panel.tsx`，与作业对话框、Sources 一样在空闲时预加载，不占启动）：每次打开都用 `share.get` 重读（含课程名单）；列出拥有者与可读的人（个人或全班），可移除；从课程名单中搜索添加，教职员在前，“All staff” 逐个添加并在第一次未成功处停下（搜索时隐藏，否则只会加上搜索结果里的人），“All N students” 写全班授权（已有全班授权时不显示）；每组最多画 40 行，其余要搜索。未同步（首条消息尚未到达 Jolli）、不属于课程、名单读不到、课程里没有别人、人人已可读，各有说明。一次只进行一个写操作。
- **写操作**：写入记在发起时的会话下（面板随路由切换会话而不重新挂载，“All staff” 逐个添加途中切走也仍写原会话）；`share.add`、`share.remove` 的回答整体替换可读者列表（`share-rules.ts` 的 `applyWrite`，名单与班级人数沿用读到的）；`share.remove` 以 200 返回，拒绝写在 body 的 `status`，由 `writeRefusal` 转成说明。
- **分享给小组**（`share-to-group.ts`）：启用 `jolli_group_chat` 时，组作业 Jolli Code 任务上的会话在面板顶部多一栏 “Share with group”。目标只有一个：会话所绑定任务的小组任务群聊，没有目标列表。可分享条件同 v1 `groupShareTarget`：小组作业（`jolli.course-task` 的 `tasks` 带小组名和成员名）、任务带群聊字段（`groupChatID`，尚无人打开时为 null）、不是 participation、任务未交、作业未提交，并且没过它在截止时停收的截止时间；截止时间按时钟判断（到点、每次读取任务、窗口重新获得焦点时重算），点击时再查一次。确认对话框说明全组（含之后加入的人）可读整个会话直到提交、可在群聊中撤回。确认后先 `groupChat.openTask`（尚无群聊时），再以 `groupChat.post` 带 `sharedSessionId` 发卡。请求 ID 存在插件窗口存储 `groupShare.requests`，以 `{服务端}:{群聊}:{会话}` 为键、10 分钟有效、各窗口共用；发送前保存，只在网关回答已发出时释放，撤回不释放（网关对同一 ID 会回原卡片，即使已撤回）。发出后到任务被再次读到之前，本窗口把会话当作已分享（最多 10 分钟），Share 关闭，防止发出第二张 live 卡；读到 live 卡片或发出后才开始的读取到达后以读取为准。已分享时显示 “Shared with your group” 与 “Open group chat”；只剩冻结卡片时显示 “Shared as of …”，可 “Share again”。切换账号期间到达的结果不显示；拒绝按 `session_not_shareable`、网关说明、旧网关的 400（尚不支持）或通用失败提示。
- **超时**：分享面板与标题按钮的读取、侧栏会话列表、Sources 的回答读取各限 30 秒，超时显示错误并可重试。
- **缓存**：按账号与会话保存上次的回答，换号后不会显示上一个账号的结果；写操作同时更新面板与标题按钮。
- **Coaching**：8b 未迁入。拆分后的本地规则与显示条件见下方 Coaching notes。

## 品牌与语言文件（8a4）

- **语言文件中的产品名**：`script/rebrand.ts` 改写 App `runtime/i18n/*.ts`（含 `desktop-native.ts`）与内置插件 `browser`、`details`、`pairing`、`ssh`、`terminal`、`updater`、`wsl` 的语言文件，只改字符串值：`OpenCode` 改为 `Brand.name`，`opencode.json` 改为 `jollicode.json`，单独的 `opencode` 命令名改为 `Brand.bin`，`www.opencode.ai` 改为 `jolli.ai`。保留：上游 provider 产品名（OpenCode Go、Console、Zen、Free）、`provider.connect.opencode.name`、`provider.connect.console.*`（Jolli 策略锁定 provider，这些入口不可达）与 `settings.about.trademark`。同步上游后运行 `bun script/rebrand.ts --write`，`--check` 守护。
- **链接**：Help 菜单为 Documentation（`Brand.docsUrl`）、Contact Support（`mailto:` `Brand.supportEmail`）与 Export Logs，删去 Support Forum、Share Feedback、Report a Bug 及其文案；错误页、首页与侧栏帮助、设置页“帮助与反馈”都发往支持邮箱；About 的网站链接为 `Brand.url`；技能文档链接为 `Brand.docsUrl`；主题设置去掉“了解更多”（Jolli 文档没有主题页）；Web 通知图标用应用自带的 favicon。Go、Console、Zen 相关链接不改（不可达）；About 的上游贡献者链接保留。`rebrand.ts` 对这些文件禁止 opencode.ai、Discord 与上游 GitHub 链接回流。第三方许可沿用 About → Notices，不加菜单项。
- **新文案的译文**：`desktop.menu.contactSupport`、`error.page.report.email` 的各语言译文取自 v1；v1 没有希伯来语，`he` 用英文。
- **Logo**：v1 的 Jolli 品牌图形移入 `ui/src/components/jolli-brand.tsx`，是唯一绘制 logo 的地方。`ui/logo.tsx` 的 `Mark`、`Splash`、`Logo` 改画 Jolli 图形（启动画面、错误页、侧区空状态随之更换）；新会话页的大字改为 v1 的 “jolli Code” 主视觉（`JolliCodeWordmark`），上游基于 “opencode” 字形的小人、钉板与打砖块彩蛋一并去掉；Desktop 首启画面画同一个主视觉；About 页用 Jolli logo；Core 的 OAuth 回调页（`core/src/oauth/page.ts`）用 Jolli logo 与 `Brand.name`。`rebrand.ts` 禁止这些文件引回上游字形。
- **推广**：首页与新会话页不再显示 “Connect to 75+ providers” 提示（Jolli 策略只开放 Jolli 的 provider），`e2e/regression/new-session.spec.ts` 守护。
- **资源**：`ui/src/assets/favicon` 换为 v1 的 Jolli 图标（App `public` 链接到它们），`site.webmanifest` 名称为 Jolli Code，默认主题 `oc-2` 显示为 `Brand.name`。
- **插件译文**：Jolli 插件文案与 v1 意思相同处改用 v1 的英文原文；英文原文与 v1 完全相同的 key（现 157 个中的 100 个；复数 key 同时带上该语言的 few、many 等类别）取 v1 的 65 种语言译文，经 `builtinCatalog` 懒加载，占位符不一致的不取；其余 key 回退英文。译文由一次性脚本按“英文原文相同”匹配生成，不入库；新增文案的翻译另行安排。

## Desktop（8c）

- **宿主模式**：CLI 与 Desktop 共用一个后台服务。CLI 按构建通道向服务传 `experimental.jolli.release`（只有原始 local/dev 为假，其余值均为真）：正式版无条件安装 Jolli provider 上限（不随 `jolli_login`，不可被用户或项目策略覆盖，只允许连接 Jolli integration），并在启动时从环境中去掉 `JOLLICODE_JOLLI_TOKEN`、`JOLLICODE_JOLLI_BASE_URL`、`JOLLI_URL`（记一条警告）；只有原始 local/dev 保留可覆盖的默认层。组织受管策略仍优先；受管启动器启动的服务例外，其内置受管策略最后求值、拥有最终决定权。上限由运行中服务的构建通道决定，与谁启动服务无关；开发者混用 dev CLI 与正式版 Desktop 时以运行中的服务为准。见 `jolli-login.md` 与 CHANGELOG。
- **最低兼容服务版本**：初次探测、连接和重连共用 ServiceVersion 兼容矩阵。同 major/minor 且不低于内置 CLI pin 的兼容 patch 服务可复用；可比较且较旧的服务可以升级替换，但受管启动器启动的服务从不被 Desktop 替换、恢复或停止：替换和超时恢复时报错并提示从受管启动器操作，退出时静默跳过（见 [jolli-login.md](./jolli-login.md)）；较新的跨 minor/major、不同预览通道或不可比较版本不允许被旧客户端替换。源码字符串不再由 atLeast 无条件放行。退出停服读取已解析的 CLI 元数据，不再重新哈希暂存二进制；没有元数据时拒绝停止未知 owner。
- **v1 状态迁入**：取得单实例锁之后、任何代码读取设置之前，把 userData 中的 `jollicode.*` 文件复制为 `opencode.*`（设置文件及其中的 WSL 服务器列表、全局与窗口存储、草稿、更新器状态），v1 文件保留以便回退 v1；同名 `opencode.*` 已存在时不覆盖并记日志，该 v1 文件此后也不再补入，其中 v1 独有的键随之不迁入（v2 的文件已在冲突中胜出；复测 D04 的第二次启动即按此预期）；全部复制成功后写入标记文件 `jolli-v1-state.copied`，之后不再复制，有文件复制失败时不写标记，下次启动重试，启动不受影响。读取设置的平滑滚动开关因此移到取锁之后。v1 renderer 的主题 id 存在 localStorage，无法迁入；未知主题 id 回落到默认主题，与 v1 的 `jollicode` 主题同一套配色。
- **自动更新**：`electron-builder` 的 `publish` 改为 GitHub：prod 用 `jolliai/jollicode-releases`，其余通道用 `jollicode-releases-beta`；`script/pack.ts` 写入完整的 `publish`（含 owner、repo）到 `app-update.yml`。当前真实更新源仍关闭；此前 prod/beta 的更新适用范围只是后续发行目标，不表示 9A 已开放更新。更新请求的 User-Agent 用 `Brand.userAgent`。What's New 不再读取 OpenCode 的 changelog，更新后只记下已见版本。
- **WSL 与 SSH 安装**：安装源为 `${Brand.url}/install`，安装与查找路径为 `~/.jollicode/bin/jollicode`，SSH 的安装分支与查找同步修改；本地下载与 WSL 版本链已接到独立 CLI pin，使用确切版本安装参数；真实源安装与实机验收留待 9B。
- **品牌**：Desktop `package.json` 的 homepage 与 author 为 Jolli，导出的调试日志为 `jollicode-debug-*.zip`，系统通知图标取自 `Brand.url`。
- **留给阶段 9**：安装包文件名（`opencode-desktop-*`）与内置 CLI 二进制名（`opencode-cli*`）暂时保留；版本旁文件已在 9A 改成 `jollicode-cli.version`，与独立的 `JOLLICODE_CLI_VERSION` pin 比对。二进制和安装包改名仍与 `.github/release` 中的签名、发布、winget 脚本一并留待 9B；macOS、Windows 产物中 `app-update.yml` 的 CI 检查也随流水线加入。`package.json` 的 license 与 metainfo 的截图、许可待产品与法务确认。
- **未复现**：WSL 机器首启默认项目（第 39 项）需要 Windows 环境复现，暂未处理。

## 阶段 8 拆分后的 App 功能

### 群聊与引用预览（JOLLI-2879）

- 桌面内置服务启用 `jolli_login` 和 `jolli_group_chat` 后显示群聊入口。`jolli_group_chat` 在所有构建默认关闭。群聊页面由内置插件提供，App 宿主只提供通用页面路由和服务器传输。
- 列表按课程过滤。群聊成员可以发消息、提及成员和助手、添加课程资料和上传附件。成员、分享、锁定和只读权限以服务端返回的状态为准；任务群聊在已送审或网关拒绝写入时只读，按网关的拒绝码说明原因，进行中的语音随之停止。发送遇到未知结果时，同一消息及附件组合沿用原请求 ID。
- 群聊和普通会话按最后活动时间混排在课程目录和最近会话里，共用各自的行数上限。窗口复用已有事件流读取群聊目录。连接恢复时重新订阅、监听所选会话并重读。打开的群聊读取或监听失败时按 2 秒起、最长 60 秒的退避重试；参与者到 `writeRefreshAfterMs` 时重读，页面隐藏时推迟到再次显示。离开群聊页停止监听该群聊，侧栏保留列表订阅，账号变化或关闭功能时释放。撤销访问时移除该会话，切号时丢弃当前列表、草稿和打开的内容。离线快照只读。
- 引用以服务端返回的来源为准。文本资料在预览中直接显示，Markdown 使用受限渲染，外链打开前确认。PDF 和 Office 文件按需读取，Office 复用已安装的文件查看器。附件传输走现有群聊 API。语音只请求麦克风，发送 16 kHz 单声道 PCM WAV，按服务端返回的 `Retry-After` 查询转录结果。
- 点击引用在群聊右侧打开标签。同一来源复用标签，方向键可切换标签，关闭活动标签选相邻来源。拖动分隔条或用方向键调整宽度。预览区可展开，窄窗口以全宽显示，关闭最后一个标签后回到消息区。
- 任务群聊里，成员分享的会话以卡片显示（`group/cards.ts`、`group/session-card.tsx`）：标题、Live 或 “As of” 时间（冻结）、消息数；冻结后新增的消息数不在卡片上显示，只在 hand-in 预览中披露。撤回的卡片显示为一行说明。“Open” 在对话框中只读显示会话（`group/shared-session.tsx`，`groupChat.sharedSession.get`，不缓存，不建本地会话）；本人打开自己的冻结卡片时按冻结时间截断，与组员看到的一致；读取被拒只说明这张卡片读不到，群聊本身保留；有 `webBaseUrl` 时可在浏览器打开。本人的卡片在未撤回、非只读成员、群聊未因提交而锁定、群聊在线时显示 “Withdraw”，确认后调用 `groupChat.card.withdraw`，是否允许由网关判定（`card_not_withdrawable` 时说明原因）；撤回成功后重读该会话的任务，Share 栏随之更新。

### 学校活动通知

- 课程会话（本地服务的根会话、已登录、带课程绑定）打开时以及每次开始运行时，插件在后台读取 `toolActivity.notice.get`；从不阻挡发送，未确认只意味着不采集。
- 待确认的通知在没有其他对话框时以对话框显示服务端原文（与本构建翻译的英文相同时用译文），只有点 “Continue” 才算看过，并以读取时的 `signIn` 确认；以其他方式关闭则保持待确认，下次运行或账户菜单再显示。确认失败同样保持待确认。
- 账户菜单的 “Course activity report”（只在 `jolli_session` 开启时出现）显示待确认或已关闭的通知；没有时显示学校开启后会上报什么，这不算确认。登出或换号时丢弃已读取和已显示的通知。

### Coaching notes

- `jolli_coaching` 需要显式开启，默认关闭。只在课程根会话显示，笔记附在已成功结束的回答之后，读取该回答实际使用的模型和工具。沿用 v1 已实现的本地规则，未接生成式 writer。

## 开关作用域

- 账号、登录、目录：Desktop 服务默认位置的 `jolli_login`。
- 草稿选课、Start、提交门禁：草稿目录的 `jolli_session`，选“新建工作树”时为项目根目录的（草稿槽位在目录变化时同步该目录的开关）。

## 权限文案

备用模型切换与交任务的确认说明、以及无确认通道时的拒绝说明改为英文（`core/src/session/runner/llm.ts`、`core/src/tool/plugin/jolli-submit-task.ts`、`core/src/permission/constraints.ts`）。模型切换的说明写出目标模型的显示名（取自模型目录；目录里没有时写 “the course's backup model”），不含模型键；确认框的资源列表仍显示它。整份送审没有权限请求，走作业 RPC 自带的确认；其拒绝原因（`course-assignment-turn-in.ts`）、作业 RPC 的全部错误（`course-task-entry.ts`）与交任务工具的结果和失败说明（`jolli-submit-task.ts`）同样改为英文。

## 与计划不同之处

- 计划中“保留已打开的标签”改为按 v1：Jolli 构建的竖排侧栏不显示已打开的标签与上游导航行（产品决定，2026-12-08）。

- 计划中“显式选定的非 Jolli 模型走普通会话”改为按 v1：课程功能开启时没有普通会话，未关联课程的会话不能发送（产品决定，2026-12-08）。Coaching notes 从 8b 拆出，见上文独立实现。

- 签名通道访问器为通用 `rpc.call`，不命名作业 API：宿主代码不得点名插件，通道本身只放行作业 RPC。
- `BuiltinLayout.draft` 由插件传入 `draftID`，不靠返回值。
- 侧栏分区的折叠状态由插件保存。
- 登录不借宿主的连接对话框：它只在有输入框的页面注册，也不做预检。插件直接调用 integration OAuth 接口，`/connect` 也走这条登录。
- 课程门禁的其余情况（无开放助手、未选课、无签名通道等）以草稿槽位内的提示与按钮呈现；未登录、不可达、无课程按 v1 用全屏门禁。
- 引用来源放在侧区标签（方案 B），不在答案下方。
- 尚未实现：见 8c 的“留给阶段 9”。课程代号徽标、模型策略的 `scope` 与 `emptyLabel` 在需要时再加。

## 测试

- `gui-plugins/src/jolli/machines.test.ts`：门禁顺序、登录状态机（预检确认、旧数据变化、粘贴代码、迟到结果）、Start 重试 ID。
- `core/test/config/host.test.ts`：正式版上限不可被用户策略覆盖，无论 `jolli_login` 开关如何；受管策略仍优先；受管启动器的内置策略最后决定，组织和用户的 allow 都放不开它的 deny；只在正式版去掉开发覆盖。
- `desktop/src/main/service/cli-version.test.ts`、`storage/jolli-state.test.ts`、`electron-builder.config.test.ts`，`gui-plugins/src/updater/load-platform.test.ts`：最低服务版本、v1 状态复制、更新源、只在 prod 与 beta 打包构建启用更新。
- `gui-plugins/src/jolli/share-rules.test.ts`：可分享的人、搜索、写操作的合并与拒绝、选择器的三种“无人可加”（取自 v1 `session-share.test.ts`）。
- `gui-plugins/src/jolli/assignments-machine.test.ts`、`task.test.ts`：作业对话框状态、任务头读取（可做、只读、暂不开放、非任务、无法解读的回答、可否分享到小组任务群聊）、进度措辞。
- `gui-plugins/src/jolli/share-to-group.test.ts`、`group/cards.test.ts`：分享流程（尚无群聊时先打开、无回答后以同一请求重试、切号丢弃结果）、拒绝说明、卡片解读（撤回、旧网关无状态）、共享会话读取的拒绝与冻结截断。`app/component-tests/jolli-share-to-group.spec.ts` 用生产 Share 面板与群聊页验证：同一请求 ID 重试只得一张卡、重读前 Share 关闭、只读打开、读取被拒时群聊保留、撤回被拒与成功、提交冻结后无 Withdraw、重开后可再次分享。
- `gui-plugins/src/jolli/assignment-start-machine.test.ts`：同步认领开始操作、保留失败重试 ID、拒绝旧 attempt 的结果、以同一 ID 让 Core 复核已完成但尚未列出的启动。`app/component-tests/jolli-assignments.spec.ts` 通过生产对话框与受控 RPC 验证关闭后的失败/超时 toast、跨实例重试 ID、pending 禁止重复提交、成功不抢焦点、账号间隔离与正常重练仍创建新会话；真实网关持久化不由该 fixture 代替。
- `app/src/composer/selection.test.ts`、`app/src/runtime/plugin/builtin-contracts.test.ts`：模型过滤、只认内置插件。
- 界面行为（门禁、选课、开聊、Start）待 `app/e2e/regression/` keeper 补齐；`plugin-graph`、`plugin-host` component 测试在 CI 运行。
