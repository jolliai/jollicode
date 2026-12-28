# Jolli Session 第四阶段实现记录

日期：2026 年 12 月 3 日。执行基线为第三阶段压缩后的 `42cf279b87aff95a48faaef877bb6a2a2db820bd`，工作分支为 `jolli-session`。执行和验证由 Codex 负责；人工评审、产品及后端验收负责人仍待项目指定。

4a 的宿主原语已经交付本地验证。4b 已在隔离环境验证课程主请求、压缩、技能、辅助请求、可信交互与作业送审，并完成四协议大媒体与峰值内存测试。默认仍关闭课程功能。正式代码交接及发布验收见文末。

第五阶段的课程 MCP、工具门禁、遥测与群聊 Core feed 见 [MCP 与群聊实施记录](./jolli-mcp.md)。课程 MCP 继续使用第四阶段的原请求身份、会话账号归属和实验开关。

## 接缝与实际落点

| 能力             | 本次实现                                                            | 边界                                                                                                                  |
| ---------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 原生输入事实     | `core/src/session/admission.ts`、Inbox/projector/sql                | origin、全局 AUTOINCREMENT、promotion 消息关系、fork 原序号继承；不在事务中回调 Jolli                                 |
| 请求信封         | `plugin/src/effect/session.ts`、`core/src/session/model-request.ts` | 同次调用的只读 requestID/kind/step/attempt/assistantMessageID/Session/source 投影；真实 HTTP fiber 内提供私有 Current |
| 类型化预检       | `experimental.request.admit`、`schema/src/session-request.ts`       | 仅此新钩子新增正常失败通道，拒绝映射 StepFailedError；原有变换钩子仍为 never                                          |
| 第二阶段权限约束 | `core/src/permission/constraints.ts`、`permission.ts`               | 在 mutable evaluate 与 unattended 结算之后收紧；普通插件 host 没有注册能力                                            |
| 执行上下文       | `core/src/codemode/fetch.ts`、`bun.ts`                              | 实际下一跳 method/url/header/body、Bun.file slice 和写入 bytes；不放入公开 permission metadata                        |
| 命令身份         | Protocol、CommandInvocation、原生命令展开                           | 可选 `experimental.messageID` 复用 prompt ID，不新造 invocation ID；不承诺准备阶段副作用恰好一次                      |
| Jolli 水位       | `plugin/jolli/sql.ts`、`egress-state.ts`                            | 单语句 UPSERT/MAX；first 保持首次值、seen/closed 不回退，未被接纳的序号不能闭锁                                       |

数据库变更通过 Core 现有 migration 机制生成。旧 student_admission、session_egress 和消息两列继续保留，不把两个序号空间虚构为可直接比较。详见 [可信准入记录](./jolli-admission.md)。

## 已冻结的兼容决议

原生 prompt 的真实语义是同 Session/type 下 **first admission wins**。重试 text、metadata 或 delivery 变化被忽略，并不是完整 payload 精确冲突检查。command 的 messageID 沿用该语义；跨 Session/type 冲突仍失败，无 ID 调用仍然独立。命令准备、副作用重试与完成通知领取是独立问题，尚未接通的部分留在 4b，不把异步 NoContent 当作模型完成。

可信来源能力绑定具体 message ID 和本地新准入事件，防止后台 fiber 继承身份以及 replay/import 伪造。4b 已为完整 TUI 和 Desktop 接通受信的本机交互通道。普通 API 仍为 unknown。TUI 的初连、重连与私有交互传输沿用同一次连接选择的兼容策略；完整 TUI 与 mini 在 local 通道使用 ignore，在其他通道使用 replace 并应用 ServiceVersion 矩阵；依赖默认策略的 api、run 使用 ignore，继续容忍兼容 V2 API 的版本字符串差异。Desktop 同样应用 ServiceVersion 矩阵；通道在建立连接前就不可用（socket 被清理、服务换成没有通道的版本）时，同一请求改走普通 API，课程会话照常拒绝这类未签名输入。已连上通道的请求失败时不再重发，避免重复准入。插件持有的 RPC client 和插件宿主的权限回复一律不算本机交互；工具答案证明只写入按会话和工具调用登记的私有接收器，不经过可按名称构造的 Context。

信封中的 source 只取实际请求历史与原生已晋升来源的交集。presence、role、metadata 本身都不是学生身份。公开钩子可观察只读信封，结构化请求与 bodyReplaced 仅在私有传输作用域内使用；不使用“Session 最新请求”全局 Map。

`interactive-required` 由最终权限约束处理。assertNotDenied/allows 拒绝；unattended 不创建无人处理的确认 pending；普通 reply once/always 与批量授权不能批准。Core 的 interaction 能力为不可序列化、一次性闭包，批准前重验当前约束与预览指纹；重验发现规则已拒绝、会话不存在或预览已变时直接结束该请求，工具得到拒绝或可重新发起的反馈，不会一直等待。人工批准经受信的本机交互通道提交。旧客户端保持阻断；App/TUI 自动批准跳过 required，CLI/ACP 不自动批准。

### 本机交互通道的信任边界

本机交互通道区分的是本机交互客户端与以下几类调用方：host 内的插件和钩子、远程或 Web 客户端、普通 API 与 SDK 调用方，以及其他系统用户的进程。服务注册文件（权限 `0600`）和 socket 目录（权限 `0700`）只对当前系统用户开放。

同一系统用户下的进程在边界之内，通道不防御它们。这类进程能读取服务注册文件中的 Basic 密码、socket 路径和 Windows 封装密钥，也能读取 SQLite 中以明文保存的 Jolli 访问令牌。网关依据客户端写入的 `x-jolli-input-text` 等请求头认定学生原文，因此这类进程可以绕开本机服务，直接以学生身份请求网关并自行声明学生文本；它们也能重启或替换本机服务。只加固交互通道（例如每请求签名、内存密钥或客户端配对）都无法改变这一点。

被提示注入的普通会话 AI 工具属于这一类风险，需要平台级隔离作为独立工作跟踪，不属于第四阶段：固定文件可写边界并拒绝机密读取，限制配置和宿主网络出口，批准宿主进程内的插件，再将 shell、MCP、格式化器等工具子进程统一放入沙箱。钥匙串不是防住 A1/A2 的必要前提，也不能依靠“只信任本应用”的程序身份替代访问隔离；凭据迁移推迟到兼容镜像退役时处理。分阶段计划及各 PR 审查检查点见[同用户进程隔离设计与实施状态](./jolli-same-user-isolation.md)。

同用户隔离 PR 1 已接入启动时冻结的策略、配置降权、敏感环境变量过滤、TUI 启动检查和旧 PTY 任务处理。`same_user_isolation` 开启不表示受保护路径、插件批准、宿主网络限制或沙箱已经交付，当前不能据此声称防住同用户 AI。后续沙箱即使先共享宿主网络，也仍需验证和关闭 TCP 执行代理路径，才能达到完整 A2 的发布门槛；Windows 目前不提供同用户 AI 隔离保证。

## 发布关闭与未完成门槛

`jolli_session` 为 opt-in-only，在 local、dev、release 和通配 all 下均默认关闭。Core 在插件激活前就会检查课程模型传输并关闭联网出口。Session 投影保留已有课程绑定，并在创建子会话及 fork 时继承绑定。绑定只决定课程策略适用范围，请求仍需通过当前账号的课程与助手授权。

课程请求支持文本和媒体混合输入。HTTP transport 复用阶段 3 的账号与目录校验，从会话绑定确定组织，检查 registry 模型 ID、协议和实际 wire 模型，然后写入保留的请求头。四个协议都从最终 HTTP 字节提取用户文本块，并与原生来源及 SQLite 中保存的学生文本核对。外层钩子替换 Request、http.body overlay、无法证明的文本合并和超出 32 MiB 的正文会在发送前被拒绝。大媒体快路径仅在核验视图中略过已知媒体位置上的长 base64 值。压缩声明仅带学生文本 hash，保留辅助请求的身份。

本地已接入共享服务和 Desktop 的可信交互、问答与权限反馈、命令参数声明和完成领取、首步技能目录、任务预览和回执。标题使用原生标题 fiber，引用从成功结算的答案异步选择。联网继续按发布关闭交付，仅 local/dev 可显式开启受控试验。

正式启用仍依赖旧版会话与真实账号的迁移验收、正式 gateway 的账号和课程契约、目标平台验证，以及候选提交的 CI 与人工评审。计划中的引用展示由阶段 6–8 接入，相关接口已记录在逐答案引用选择章节。

## 验证记录

使用锁定的 Bun 1.4.4；测试从各包目录执行。原生准入/Inbox/prompt/projector/command/config/goal 相关回归 169 项通过，合并迁移后升级与重新打开数据库的 15 项通过，Core migration --check 通过。Jolli 水位、关闭策略、provider HTTP 不变量及 flag 定向测试 24 项通过。

权限、codemode 以及请求信封/辅助请求的验证见各自测试与后续汇总；不将并行测试数量重复相加成一份全量结果。App 的既有 strobe 要求已尝试，origin/dev 的 v1 基线服务在 90 秒内未响应，未取得性能对比结论。

复验入口：

```sh
# packages/core
bun run test test/session-admission.test.ts test/session-model-request-hooks.test.ts test/permission.test.ts test/tool-execute.test.ts test/plugin/jolli/egress-state.test.ts test/plugin/jolli/session-gate.test.ts
bun script/migration.ts --check
bun typecheck

# packages/protocol，然后 packages/client
bun run generate

# 仓库根目录
bun run check
```

生成目录有本次预期差异，未提交时不能用“对 HEAD 无 diff”作为通过条件。复验应在生成前后比较内容，并检查 git status 的未跟踪文件；公开产物、Core schema/migration 与 API skill 必须一起交付，不手改生成文件。

请求原语的定向验证覆盖同一信封贯穿 context/admit/HTTP/私有 transport、并发 primary/helper 隔离、原生来源与此次历史的交集、pending/未知来源不升级、深层快照及信封属性不可替换、四种 kind 的类型化拒绝和后续回调短路，以及 Promise SDK 的拒绝映射。宿主改写请求必须使用 `Prepared.optionsFor(actual)`：重新预检、分配新 requestID，再把实际结构请求绑定到发送作用域；跨模型改写必须重新 resolve/prepare。generate 的 tool_choice 回退、compaction 的附加提示/nudge/缩减及 native 发送均已接入该路径。真实本地 HTTP fixture 验证了 tool_choice 首次被拒后，回退请求携带新增 system 提示、auto 选择及不同 requestID；重新预检被拒时不会发送回退。

截至本记录，请求 hooks/generate 定向回归 18 项、另一次包含 title 的回归 40 项通过；测试集合有重叠，不相加。清除本机 HTTP(S) 代理后，native/transport compaction 与请求 hooks 的 20 项通过；默认环境代理曾把本地端点转发成 502，未通过扩大超时掩盖。最后一次 Core `bun typecheck`（2,198 files）通过。`bodyReplaced: false` 只描述公开 HTTP 钩子保留 Request 对象，不证明协议文本未合并、http.body 未覆盖或学生哈希有效；4a 没有实现最终 wire 核验，也没有启用学生文本声明。

`optionsFor` 最后改动后，summary/native/transport compaction 和 Session step 四个文件的 72 项回归通过，Plugin `bun typecheck`（339 files）通过；Core 类型检查和上述 18 项 hooks/generate 回归也在该实现上通过。runner 仍只有一个显式 `llm.stream(request)` 调用点。此处均为定向验证，未冒充一次全仓测试运行。

## 本地整合验收

- 仓库根目录 `bun run check` 成功：lint 完成、38/38 包类型检查通过；最后请求改写及 gate 调整后，Core 定向类型检查再次通过（2,198 文件）。官方 TypeScript CI 尚未运行，不计为已通过。
- Protocol 全套 17 项、Server 的 import/admit-location/permission-saved 7 项，以及 Core API skill 一致性 1 项通过。
- Protocol / Client / API skill 连续生成的 45 个文件内容一致；生成前后未出现额外新文件，`git diff --check` 通过。公开生成目录已做 intent-to-add/status 检查；本次代码仍未提交、未推送。
- Linux x64 CLI 以 `--single --skip-install --skip-web-ui` 构建，隔离 XDG 后 `--version` 与 `--help` 均退出 0。此检查只证明 CLI 启动，不表示课程流程或内嵌 Web UI 已验收。

本地构建版本：`jollicode v0.0.0-jolli-session-202612030624`。产物位于 `packages/cli/.cache/stage4a-dist/cli-linux-x64/bin/jollicode`（忽略目录），SHA-256：`563b667337500d487d056e45f2c17590fef28f0ab91456d083b1782c5661539f`。

## 4b 课程请求阶段验收

- `course-request.test.ts` 使用真实四协议编码器和隔离的 HTTP 接收端，验证主请求和压缩声明、组织与保留请求头、越权模型、正文 overlay、HTTP 替换及与持久原文不符时零发送。模型请求在插件缺席时仍要求宿主 Jolli HTTP transport。投影回归覆盖 metadata 整包替换、带独立 metadata 的子会话和 fork。
- 本机 `--standalone` 完整 TUI 的显式普通 prompt 获得交互来源。拥有 Basic 凭据的普通 API、`--prompt` 启动自动提交和通用命令仍走原准入，课程模型只接受实际已投递且可核验的学生文本。作业提交、辅助请求和联网出口保留启用前的保护。

Core 最终定向回归通过 303 项，涵盖课程传输、Session 投影、准入、权限、生成和标题。Core 类型检查、现有 migration --check 和全仓 bun run check 均通过。

## 4b 课程技能与账号归属

- 首个通过本地授权和正文检查的主请求在发送前占用会话的账号归属。使用现有 SQLite KV 表的 insert-on-conflict，保存部署、来源、租户和账号 subject 的摘要（账号没有 subject 时退回本次登录的缓存身份）。普通 token 更新和同一学生登出后重新登录都不改变归属，换号不会重认领。子会话和 fork 读取原会话归属。旧会话、源会话缺失和导入冲突仍需发布验收。
- 课程目录刷新在 SessionContext 读取指令条目前执行。只向会话写入当前账号、课程及模型获准使用的目录简介，首次归属建立后从下一次指令选择开始刷新。仅未同步会话的明确 404 拒绝码允许查课程助手目录，已知远端会话和通用 404 保持原拒绝。
- 原生 skill 工具包装器只处理课程技能。调用要求真实助手消息与工具调用 ID，以及该模型请求已获网关接纳。选择技能后执行 skill 权限，授权等待后重新核对账号，提交原先选定的技能。输出保存 course_skill_ref，课程技能正文仍在 gateway。
- 压缩完成与引用 metadata 一起写入，保留最近使用的每个技能快照，最多 50 项。主请求从实际历史窗口提取引用 ID。
- 宿主在 Forked 投影事务中记录复制的消息 ID 前缀。Jolli 在课程模型准备首次消费时读取所有实际复制的技能引用，包括超出请求头 50 项上限的历史版本。嵌套 fork 先解析直接父会话的有效快照 ID。完整结果写入现有 KV，可在重新加载服务后复用。部分结果、没有可信复制事实的旧 fork 和账号变化均阻止消费。
- 模型请求视图替换本地 skill 工具结果和引用 ID，原始会话与 fork 的本地历史仍可查看。继承的压缩窗口从复制的原始历史重放，当前会话自行生成的后续压缩窗口仍可使用。最终 HTTP 发送前拦截遗留的源引用。
- 隔离 fixture 覆盖 scope、目录条目、404 分支、拒绝时零写入、换号、调用返回引用、before/through、并发、部分映射失败后重试、嵌套 fork、跨服务重载、继承原生压缩窗口和实际 OpenAI 正文与引用头。首个课堂请求前的技能目录和真实 gateway 上的 fork 恢复仍待完成。

## 4b 独立 TUI 学生输入验收

- `standalone.test.ts` 通过真实 CLI 子进程和 HTTP 路由读取 SQLite 准入记录，验证签名写入 interactive、普通 API metadata 无法声明来源、签名重试无法升级已存在的 unknown，以及伪造证明拒绝准入。
- `startup-prompt.test.tsx` 驱动真实 OpenTUI 渲染器，验证 `--prompt` 启动提交走普通 API，后续键盘显式发送使用独立能力。Auth 回归校验证明与目标 Session、完整 UTF-8 正文和独立密钥绑定。
- 编译后的 Linux x64 独立服务通过同一套 HTTP 准入与 SQLite 验证。课程模型仍由 `jolli_session` 显式启用，实际课程网关验收继续跟踪。

## 4b 课程首次标题

- 首次标题在课程 primary 收到有效 HTTP 接纳响应后启动。调度沿用原生独立标题 fiber，在无新 promotion 的同轮重试中也有接纳入口。普通 provider 的原生标题调度维持现有路径。
- 仅用已接纳的首条可信学生原文生成标题。辅助请求只带会话、组织及 title kind。发送前重验账号和绑定，提交时检查本地标题、可信原文与会话序号。
- 首问前已有名称或生成中完成手工改名时，首次任务向正确组织补推当前标题。PATCH 失败不影响本地流程；401 仅以原账号的新 token 重试一次。
- 后续手动改名在 `Session.rename` 本地提交后排入后台。私有 KV 保存已接纳的账号与课程摘要及原生准入序号，重启后可复用。导入或历史重放不会排队；原准入关系已移除时，需要下一次有效主请求。首次补推与后续 PATCH 共享会话锁，等待中的旧标题在发送前略过。
- 回归覆盖原生改名、并发时的最新标题、历史重放、服务重载和删除后复用 Session ID。真实网关验收继续跟踪。

## 4b 逐答案引用选择

- 引用开启且课程主请求获接纳后，runner 只在该 turn 成功收尾、答案已持久化时登记。仍需继续、输出截断和失败由原生结算规则处理。登记用原主请求里的最后一条可信学生输入划定范围，地点级后台 fiber 独立于当前执行和后续输入。
- 直接证据取自原答案所属 turn，工具 ID、名称和结果文本须与本次主请求视图中的实际结果相符。收尾没有新文本时，结果写到此前的最后有效答案 part。独立的 `course_sources` HTTP 请求使用该步模型、同一课程组织、无工具及有界选择响应。既有选择逻辑对格式错误最多纠正一次。
- 结果存入有版本的私有 KV，键绑定账号归属、会话、答案和内容。发送与写回前重查原输入、绑定、Location、答案和账号。实验性插件 RPC `jolli.course-sources/get` 按 Session、message 和 part 读取，后台任务不从历史重放或进程重启补跑。阶段 6–8 的渲染端用零基 part 序号查询当前 assistant text part，重新通过 Jolli 的 URL 校验后展示。旧版 `answerSources` 只有从旧历史读取并按旧 part 身份验证时才可展示。RPC 的空数组不能作为本轮已选引用或允许读取旧快照的依据。
- 隔离 fixture 用真实 SQLite、Inbox 和 OpenAI Responses 编码验证 A 的收尾步无新文本、重复登记、排队的 B 失败后仍能读取 A 的引用，以及 B 在 Continue 边界 steer 后不会使用 A 的部分答案或证据。子代理证据、隐藏原输入的压缩窗口、完整 overflow replay、客户端渲染和真实网关仍待验收。
- 本地验证通过 Core 定向回归 48 项、原生 runner 队列和 steer 定向回归 4 项、Jolli 引用规则测试 69 项，以及全仓 `bun run check` 的 38 项检查。复现本次隔离 fixture 时，从 `packages/core` 执行 `bun run test test/plugin/jolli/course-sources.test.ts`。

## 4b 作业人工确认通道

- 本机 `--standalone` TUI 在已有私有就绪管道交付的密钥上签名。签名覆盖 Session、权限 ID 和原始回复正文。强制请求显示可审阅的内容和一次性确认，默认选择拒绝；旧客户端仍可走普通回复接口拒绝。
- HTTP 回复沿用现有路由。服务端验证签名后调用 Core 的一次性确认能力，重验约束指纹；并发批准与拒绝共用待确认项的结算状态。签名失效、约束变化或请求已结算时，批准失败。
- 定向验证通过 Core 权限测试 148 项、Server 权限与认证测试 5 项、TUI 输入测试 8 项及独立 CLI 子进程测试 1 项。Server fixture 验证了无签名、无私有密钥、跨请求签名、正文篡改、永久批准、预览变化和并发重复批准。
- 本地 gateway 基线 `367ac0833` 的 `AssignmentStudentService.ts` 在预览返回披露范围，提交事务则从当前任务配置写入 `includedTranscript`、`includedSummary` 和 `includedReflection`。例如预览仅含摘要，教师随后打开 transcript，提交可能额外披露到同一 `throughSeq` 为止的聊天。作业工具启用前需让网关在提交事务中匹配已获批的预览范围，并用教师并发修改配置的 fixture 验证拒绝后零提交。

## 4b 出口响应绑定

- 本地 gateway 源码确认 `x-jolli-egress` 的 step key 只随上游成功响应返回。Jolli 私有 HTTP transport 在流消费前读取该头，向外返回时移除它，包括错误响应。底层 HTTP tracing 将完整头标为敏感。
- 按原生 request ID、Session 和 assistant 消息保存进程内绑定。校验课程、Location、原账号 generation 及请求实际携带的原生学生准入记录，原子推进 `seen`。工具读取时再次校验账号、绑定和已投递输入。辅助请求、401、无效 key 及响应头声明的未知模式均不推进水位；没有 `x-jolli-egress` 头的成功主请求见“4b 机构数据规则”。旧响应保留独立请求身份，水位只增不减。
- 响应阶段记录 gateway 声明的模式及 revision。客户端尚未宣告可用 guard，课程联网出口维持关闭。
- 隔离 HTTP fixture 覆盖响应头对插件不可见、移除响应头后仍可读取正文、401 和 compaction 水位无变化、乱序响应和换号。Core 定向回归 52 项、`packages/cli` 下的 `bun script/jolli-probe.ts` 独立编译探针和全仓 `bun run check` 均通过。

## 4b 出口规则核验

- 私有权限阶段核验工具的 Session、助手消息和原生主请求信封。有效的 `shadow` 和 `enforce` 回执要求加载其精确规则版本；`off` 保留原模式，内置核验无需读取规则；机构数据规则在 `off` 下也按 step 的规则表判断调用类型（见“4b 机构数据规则”）。缺少可信信封或绑定时跳过后台核验，规则不可用时保留未核验状态。
- 复用宿主规则存储和受控 HTTP transport。加载按原账号 generation 与课程组织隔离，用内容摘要、规则编译和内置支持的测试向量校验规则。读取或请求期间换号、清理缓存时，旧结果不能发布为已核验规则。绑定在加载前后均须有效。
- 后台核验仅接收工具来源标识和动作类型，诊断仅写状态及模式。宿主基线继续立即拒绝课程联网。载荷扫描、工具拒绝标记和持久闭锁仍待接入。
- 隔离回归覆盖组织间的缓存分离、版本不符、工具来源不匹配、换号后旧响应不写回缓存，以及后台核验期间宿主权限仍拒绝出口。52 项 Core 定向回归、独立编译探针及全仓 `bun run check` 均通过。

## 4b 出口载荷影子扫描

- 主请求在私有 transport 已核验的最终 HTTP 正文里提取四种协议的直接工具结果文本，并保留原生来源声明已验证的学生与代理文本。快照按主请求绑定在内存，对来源类型、文本大小和数量设限。
- 工具检查以生成该工具的原生请求为准，复用精确规则版本。扫描 webfetch 的目标 URL、websearch 的查询、受支持 shell 的最终命令，以及 codemode fetch 的 URL、方法、请求头和 UTF-8 正文。文件体或不可解析的部分使负结果保留为未核验。
- 同一步中不同工具尝试分别调度。诊断只记录模式和固定状态，权限基线仍立即拒绝课程联网。未命中只描述本次有界快照。子代理、fork、服务器保留历史及压缩所隐藏的历史仍需补齐，gateway 拒绝标记和持久闭锁尚未接线。
- 隔离回归覆盖四协议文本形状、实际 fetch 请求头和正文、完整 shell 命令、学生原文豁免、不可解析数据、账号变更，以及同一步内两个工具同时被拒绝时均完成影子扫描。50 项 Jolli 定向回归、42 项权限和重定向回归、独立 CLI 编译探针及全仓 `bun run check` 通过。

## 4b 同会话出口闭锁

- 出口检查只会为 `enforce` 且直接证据和载荷均完整的命中写入闭锁。同一事务重验 step 回执、账号与学生水位，并核对该 step 携带了此前所有已投递且序号不高于它的可信学生输入。shadow、规则核验失败、部分命中和缺失学生原文均不写闭锁。以上是内置核验；带已接纳学生输入的 step 中机构数据规则命中时在任何模式下都写闭锁，见“4b 机构数据规则”。
- 每次读取按工具生成 step 的 `through` 判断同会话闭锁，写入只更新该会话的持久 `closed` 水位。并发命中共享同一闭锁。新的主请求接纳前，排队和投递都不会改变旧 step 的判定；接纳后旧 step 仍使用自己的水位。登出不会清除原会话的闭锁。
- 本地 gateway `367ac0833` 用请求 ID、原始工具名和同名序号验证 HMAC，只为 `webfetch`、`websearch` 和 `bash` 判定回执。网关按回复记录内相同工具名的持久序号计算位置，签名须用与之对应的顺序。后续需用并行工具验证该顺序，并确认 `shell` 与 codemode 的映射。gateway 在 `enforce` 或 `unknown` 下要求有效 guard 声明，否则回 403。当前仍由发布基线拒绝课程联网，祖先闭锁传播和签名回执待接入。
- 61 项 Core 定向回归覆盖并发命中、排队与投递、遗漏早期学生输入、网关接纳后重新判定、账号切换及 SQLite 重开。独立 CLI 编译探针和全仓 `bun run check` 通过。

## 4b 祖先出口闭锁

- 原生子会话与 fork 的创建投影在同一事务写入来源关联。SQLite 在源会话删除时清除关联，公开的历史父 ID 仍可供界面显示。父 ID 重用不重接失效关联。旧记录只有父 ID 而缺少可信关联时，出口检查保留未核验。
- 主请求获接纳时以最终正文已验证的学生准入序号为准。只有沿连续 fork 路径均可核验的复制输入计入祖先水位，并冻结在请求回执。父子关联可传播闭锁，子会话自己的新输入不能改变父会话水位。
- `enforce` 出口检查重验来源链，在同一事务读取祖先和自身的持久闭锁。祖先新闭锁可作用于已发出的旧 step，祖先水位后续变化不能更新旧 step 的可见输入。继承闭锁只影响判定，无须写入后代记录。
- 课程联网出口继续关闭。子代理自动任务的来源与模型准入、隐藏历史中的秘密来源补全及 gateway 签名回执仍待完成。
- 102 项 Core 定向回归、独立 CLI 编译探针和全仓 `bun run check` 通过。夹具覆盖嵌套 fork、后续祖先闭锁、兄弟分支隔离、旧关联缺失、源会话删除后重用 ID 及 v1 数据库迁移。

## 4b 子代理自动任务准入

- 内置子代理工具以当前已接纳的父主请求为依据，在原生 Inbox 事务保存父 Session、助手消息和工具调用 ID。后台恢复依赖已落库的提示来源。读取同时校验原生父关联和已投递的子会话消息；fork 副本、普通 agent 来源和丢失父关联的旧记录缺少委派资格。
- 子主请求按已核验的任务提示定位 turn，携带父会话 ID、代理文本哈希和实际学生文本声明。代理提示可关联出口响应及祖先闭锁，学生水位仅由请求实际携带的可信学生原文推进。
- 原生后台完成回执在有效父子关联下记录为 agent 来源，保留现有通知去重。当前支持隔离网关下的文本委派和续跑；子代理返回的证据链、压缩历史以及真实网关验收仍待补齐，课程联网出口继续关闭。
- 151 项 Core 回归、独立 CLI 编译探针和全仓 `bun run check` 通过。夹具验证了后台回执去重、SQLite 重开后投递委派、父关联失效、普通 agent 输入的拒绝，以及子请求的声明与祖先闭锁。

## 4b 子代理返回的出口证据

- 子代理正常完成时，原生 outbox 记录执行起点和本次返回的助手答案 ID。同一回执经后台恢复投递时保留该边界，原生准入核验父子关联并持久记录回执来源。
- 出口检查从父主请求实际携带的代理文本定位回执。只有已投递的原生回执、同一课程的现有子会话和本轮已完成答案均匹配时，才读取答案之前、执行起点之后的工具结果。每次检查最多读取八个回执，每个回执最多 64 行，累计 32 KiB 的投影内容。
- 从子工具结果继承的值须原样出现在父请求的回执中才计入匹配。核验保留父请求和本次子执行得到证实的学生原文豁免。旧回执、后续执行、父子关联失效及证据超限等场景保留未核验，已核验的继承命中暂记为部分核验。课程联网继续关闭。
- 当前范围为直接子代理的出口诊断。嵌套委派、压缩隐藏证据、子代理引用选择和 gateway 签名拒绝回执待接入。
- 131 项 Core 回归、独立 CLI 编译探针和全仓 `bun run check` 通过。夹具覆盖回执实际带回的值、窗口内未带回的值、后续执行才出现的值、学生原文豁免和原生后台回执去重。

## 4b 嵌套子代理的出口证据

- 私有 transport 从已核验的最终子请求提取回执消息 ID、原生准入序号和正文摘要。runner 只将成功完成的实际尝试与助手答案关联，重试或迟到响应各自保有原来的请求身份。
- 读取下一层前，核验上一级已完成答案所用请求中的回执摘要、持久正文、父子关系和执行区间。从深层工具结果继承的值须逐级出现在实际返回文本中，学生豁免沿已核验的路径应用。
- 每次检查共享八个回执、四层委派、每个窗口 64 行和 32 KiB 投影总量限制。完成观察只在进程内有效，重启、淘汰或缺少关联时保留未核验。诊断仍为部分核验，课程联网出口继续关闭。
- 132 项 Core 回归、独立 CLI 编译探针和全仓 `bun run check` 通过。夹具覆盖两级回执逐层传递、任一层省略该值、较晚响应替换和后续执行边界。

## 4b 压缩历史的出口证据

- 宿主随请求传递实际选中的 checkpoint ID。私有 HTTP transport 对照宿主生成的原始文字和最终 HTTP 正文，将核验通过的本地摘要包装声明为代理文本。主请求仍需要正文里的可信学生原文或已核验的委派。
- 异步诊断按请求所绑定的 checkpoint 读取同一 Session 的原投影，最多读取之前 64 条候选记录和 32 KiB。证据包括已结算的工具文本和通过原生准入核验的学生原文豁免。读取后重验请求回执与账号。
- 历史命中记为部分核验，单凭压缩前的证据无法写入持久闭锁。课程联网出口继续关闭。完全隐藏原轮学生原文时的续跑准入、引用选择、overflow 与真实 gateway 验收另见第四阶段计划。
- 123 项 Core 回归、独立 CLI 编译探针和全仓 `bun run check` 的 38 项检查通过。隔离 fixture 覆盖摘要声明、摘要被改写时零发送、OpenAI 原生窗口、隐藏的学生原文豁免、晚提交 checkpoint 的隔离和持久闭锁水位。

## 4b 已接纳请求的压缩续跑

- 当前 drain 保存学生主请求的成功 HTTP 接纳凭证。压缩后以 SQLite 投递顺序核验最近的可信学生消息及选定 checkpoint，匹配原账号、课程、Location 和模型后，复用原 turn 和 attempt。续跑的 gateway step 序号递增，同一 HTTP 认证重试保留请求身份。
- 私有 transport 从最终正文核验声明。原文完全隐藏时学生声明为 `none`。续跑使用该学生已持久化的出口水位，历史证据保持部分核验。新执行、不同账号或课程、更新输入及缺少先前接纳凭证时，隐藏的原文不能充当续跑锚点。
- 课程文本 compaction 的摘要与纠正指令放在 system 字段，实际请求移除工具定义，保留正文内已核验的学生声明。隔离 fixture 通过真实 compaction 服务验证了请求，再用文本摘要和 OpenAI 原生窗口验证续跑。课程联网出口继续关闭。
- 请求信封仍随 retry hook 传递。hook 改写后的重试决定会回传原生 runner，延迟与停止重试按最终决定执行。
- 首次接纳前被压缩隐藏的学生输入、压缩时对学生正文的改写或截断、隐藏输入后的引用选择和真实 gateway 验收仍待完成。
- 388 项 Core 回归、独立 CLI 编译探针和全仓 `bun run check` 的 38 项检查通过。

## 4b 首次接纳前的压缩与引用窗口

- 同一步的实际压缩隐藏待接纳学生输入时，runner 从压缩前可信投影保留原消息身份和正文，由正常主请求完成最终声明和接纳。若自动摘要收到 gateway 的 `session_not_found`，在该步改走正常主请求，保留常规 overflow 恢复。
- 课程摘要可以在浏览原学生输入后初始化本地会话归属。只有主请求的成功回执推进出口水位。文本压缩缩减按 UTF-16 记录实际保留的学生原文，私有 transport 对照最终请求正文发出带范围的声明。OpenAI 原生替换窗口仅恢复能唯一匹配的纯文本消息 ID，未知文本会使本次压缩失败并保留之前窗口。
- 已接纳续跑的答案可从绑定的 checkpoint 后收集实际进入主请求的直接工具证据。后台引用任务按原学生准入序号重验来源，与后续输入投递解耦。常规压缩前的证据追溯和同步子代理引用仍待接通。
- 391 项 Core 回归、独立 CLI 编译探针、全仓 `bun run check` 的 38 项检查，以及本地 gateway 基线 `367ac0833` 的 220 项契约测试通过。课程联网出口继续关闭，阶段四仍处于 4b。

## 4b 切模、技能目录、引用与命令重试

- 私有 HTTP transport 将有范围的 `409 jolli_model_switch` 拒绝与原请求信封关联。仅在主请求尚未输出并且目标仍有课程 grant 时发起本人确认。独立权限约束自服务启动时核对签名确认通道，普通许可回复或已保存的 allow 不能批准。确认后重验账号、绑定、当前模型和 grant，选择目标模型后由原生 runner 重建消息与工具。拒绝、撤权、循环或已有输出时保留失败。成功响应声明的同协议实际模型进入 Session 与 Step 记录，影响继续调用和用量结算。
- 首次可信学生输入投递后，根课程会话在本地账号与 grant 核验通过时登记归属并刷新首个主请求的技能目录。仅排队或从普通 API 发送的输入不能触发初始化。fork 与子会话继续核对原归属。
- 普通压缩下，逐答案任务可以从同一学生输入和已绑定 checkpoint 之间读取已结算的答案与工具证据。读取限制为 64 条投影记录和 32 KiB。overflow 成功后记录实际回放下界，之后的普通压缩也不能重新纳入下界前的证据。非压缩的直接证据继续比较本地工具结果和最后主请求正文。
- 前台 codemode `agent()` 记录已经接纳的父工具、原生子任务准入和实际返回给脚本的已完成答案。引用选择只读取父工具实际返回匹配结果所指向的同课程子会话窗口。校验账号和父子来源，限制八个子会话、四层、每个窗口 64 条及累计 32 KiB。未返回的值、被改写的父输出、后台报告以及缺失该进程关联时均跳过。
- Server 转发 `session.command` 的 `experimental.messageID`。同进程对相同 ID 串行检查已有的 pending 或 promoted 用户消息。重复请求跳过命令展开，跨 Session 或类型冲突使用现有命令错误。只有实际准入同 ID 的命令获得持久重试语义。配置命令中的 shell 插值和普通 Session shell 均在进程启动前执行课程出口门禁。

### 本地验证

- Core 回归通过 1,228 项，最终引用与命令定向复验通过 34 项，API skill 一致性通过。Server 通过 11 项，覆盖签名权限、命令路由和课程 shell。CLI 通过 25 项，Jolli 领域包通过 412 项。全仓 `bun run check` 的 38 项、Core migration 一致性和 Protocol 生成检查通过。重新生成 Client 后比较全部 11 个产物的内容和路径，结果一致。
- `packages/sdk` 的 `bun run verify:package` 验证了 Bun、Node 和 workerd 的安装包导入、Wrangler dry-run 和 workerd 启动。本地 Node 24.22.1 安装依赖时收到 OpenTUI 要求 Node 26.4.0 的 engine 警告，消费验证仍通过。
- 编译探针在隔离 SQLite 和回环 HTTP 中，用生成 Client 验证签名输入的可信准入、命令重试与课程 shell 拒绝。Linux x64 产品 CLI 以 `--single --skip-install --skip-web-ui` 构建并启动，使用实际独立服务验证签名 prompt 返回 HTTP 200，结束 owner 后子服务退出。
- 已把 OAuth 回环夹具的旧 `/auth/login` 改成实际登录入口 `/login`。同一份产品 CLI 随后通过完整冒烟，覆盖本地 OAuth、远程 SDK 与终端粘贴回调、四协议流式请求、重启凭据恢复与退出，以及目录拒绝时数据库零写入。真实账号验收仍待完成。

## 4b 本机签名命令

- 独立服务验证按请求路径和准确正文签名的命令，要求已有的 `experimental.messageID`。TUI 的按键提交会生成并发送该 ID。启动参数和程序触发的提交走原通道。
- 宿主展开器核对命令名、Session、messageID 和参数后，把范围和展开正文摘要写入原生准入事务。普通 API、插件 metadata 和重放无法补写这些事实。带签名重试沿用首次准入。课程 Session 在调用 MCP prompt 之前执行出口门禁。
- HTTP 终态验证在四种协议中按范围声明参数。命令模板仍作为可能的出口证据，标题只读可核验的参数。长文本压缩保留实际发送的参数片段。无参数命令没有学生原文声明，独立于出口水位推进。
- 回归覆盖四协议原始与压缩请求、被改写的命令正文、UTF-16 长文本缩减、签名缺失或无效、命令参数错配、重放防伪、稳定 messageID 重试、课程 MCP 命令拒绝，以及完整 TUI 的按键和启动提交。生成 Client、OpenAPI、迁移一致性和编译探针已复验。Linux x64 产品 CLI 的独立服务通过签名命令准入检查，owner 退出后子服务停止。

## 4b 问答和权限反馈的可信原文

- 独立 TUI 用同一私有签名通道提交问答及拒绝理由。服务端校验目标 Session、表单或请求 ID 和准确正文。问答只标记手填内容，模型问题、菜单选项和宿主格式文本都保持普通来源。签名拒绝仍结算为拒绝，只有实际返回模型的理由可以声明。
- 可信范围和正文摘要随原生工具终态共提交到 `session_tool_feedback`。本次请求按原始助手消息和 tool call ID 核对投影正文，再检查四协议最终 HTTP 正文。改写后的已标记正文拒绝发送。压缩及截断保留实际发送片段的范围，反馈沿用所属回合的输入身份和出口水位。

## 4b 命令完成领取

- 调用方传入 `experimental.messageID` 时，Core 在命令展开前登记该 ID。同一会话和 ID 的用户 prompt 或合成输入关联这条登记，重试复用首次准入。取消等待不撤销准入。展开状态不明的同 ID 请求不会重复执行。
- 原生 runner 的最终成功步骤与 `experimental.session.command.completed` 和条件领取一起提交。压缩后仍使用持久准入记录关联命令及完成步骤。事件可从事件流或 Session log 按原命令 messageID 查询，并携带完成该答案的 assistantMessageID。普通工具续跑、输出截断、失败或 steer 接替旧输入时均不产生完成事件。只改变状态或直接启动子代理会话的命令没有同一会话的答案事件。

本地回归覆盖四种协议的主请求和压缩声明、签名篡改、表单选项与手填内容、权限拒绝、普通未签名回复、命令并发重试、后继队列失败和 SQLite 事务回滚及重开数据库。Core 定向回归 470 项、Server 5 项、TUI 9 项、CLI 25 项、Client 59 项、Schema 103 项、Protocol 17 项和全仓 `bun run check` 的 38 项通过。生成物和迁移的 121 个路径及内容重复生成结果一致。编译探针验证了生成 Client 到本地 Server 的签名表单及命令持久登记。Linux x64 产品 CLI 通过独立进程的签名 prompt 和 command 冒烟，owner 退出后服务进程结束。已通过 SDK 安装包的 Bun、Node 和 workerd 消费验证。Node 24 仍收到 OpenTUI 的最低版本警告。Gateway `39eb8f5c1` 的输入声明、PII 请求和四协议文本提取测试通过 81 项。

## 4b 命令完成在产品进程中的留存

产品 CLI 默认关闭完整事件日志。本机命令成功时，Bus 单独留存该命令的最终 `session.step.ended` 和 `experimental.session.command.completed`。这两个事件与领取在同一个 SQLite 事务中写入。普通步骤沿用服务器的事件留存设置，查询者可在重启后的 Session log 中按 messageID 找到完成通知。

## 4b 编译课程会话和辅助请求

- `packages/cli/script/jolli-auth-smoke.ts` 用产品 CLI、独立服务、真实 SQLite 和回环 HTTPS。带签名的 `/review` 附超过快路径阈值的有效 PNG，回环网关核对收到的图片 SHA-256、课程组织、turn ID、命令名和正文中的参数范围。Session log 读回同一 messageID 的完成事件。首个主响应挂起期间手动改名不会提前 PATCH，释放响应后只推送该手动名。另一会话在自动标题响应挂起时正常完成主请求，释放后保存并同步自动标题。
- 课程预检读取宿主的标题或按答案选择引用的私有授权。普通辅助请求、授权属于其他会话或已经失效时在发送前拒绝。私有 transport 继续重新核验授权、课程模型和最终正文。引用回归经过同一预检及真实私有 HTTP middleware。

## 4b 四协议大媒体核验与峰值内存

- 私有 transport 从最终 `Uint8Array` 字节提取核验视图。在已知协议字段内，单个内联值达到 256 KiB 且内容符合 base64 或 base64 data URL 时，核验 JSON 保留字段和结构并略过媒体数据。用户文本、工具结果文字和模型字段照常核验。未知形态使用完整解码，课程正文保留 32 MiB 上限。
- 无 `http.request` 钩子时，宿主直接将原生 HTTP 请求传给私有 transport。有请求钩子时，继续执行既有 Web Request 适配和正文替换检查。
- Anthropic Messages、OpenAI Responses、OpenAI-compatible Chat Completions、Google Gemini 的实编码回归，各覆盖 8 MiB 内联编码的主请求和 compaction。回归核对声明、媒体数据与最终正文，并确认原请求对象的正文被改字后也会在发送前拒绝。

从 `packages/core` 运行 `bun script/jolli-wire-memory.ts` 可复测。脚本在 Bun 1.4.4 上使用 2048 × 2880 PNG 和实际协议编码，每种协议、每条核验路径各启动三个独立进程。HTTP 请求约 22.5 MiB，同协议六次的最终正文字节 SHA-256 一致，文本提取结果均匹配原文。表中为本地发送边界的进程峰值 RSS 中位数。

| 协议 | 完整 JSON 核验 | 媒体快路径 | 降幅 |
| --- | ---: | ---: | ---: |
| Anthropic Messages | 256.1 MiB | 189.0 MiB | 26.2% |
| OpenAI Responses | 277.4 MiB | 210.3 MiB | 24.2% |
| OpenAI-compatible Chat Completions | 278.1 MiB | 211.7 MiB | 23.9% |
| Google Gemini | 254.7 MiB | 188.9 MiB | 25.8% |

同一工作树上 Core 1,309 项、AI 24 项、Server 5 项、CLI 25 项和全仓 `bun run check` 的 38 项通过。Core migration 与 Protocol 生成检查通过。Client 重新生成的 11 个产物路径及内容一致。Linux x64 产品 CLI 通过完整回环登录和课程冒烟。SDK 安装包通过 Bun、Node 和 workerd 消费验证，npm 安装阶段报 OpenTUI 的 Node 最低版本警告。

## 4b 本地 gateway 契约

- 在本地 `jolliedu` 基线 `39eb8f5c1` 上补发 `previewToken`。凭证绑定账号和组织、会话、任务与尝试、`throughSeq`、披露配置、摘要、反思和项目。携带凭证提交时，gateway 在持有任务及会话锁的事务中重算，发现不符即返回 `field_invalid`，要求重新预览。v2 的适配器从已批准的预览回传凭证和截止序号。旧 gateway 缺少凭证时，v2 给出网页提交指引。旧客户端仍可使用既有 gateway 路径。
- Gateway 识别 v2 `shell`，沿用 `bash` 的命令与转义分析，签名身份使用 wire 上的原工具名和该模型响应内的同名调用序号。

本地 gateway 定向套件及修正夹具后的 PostgreSQL 复验合计覆盖 2,224 项不重复用例。实际 HTTP 路由进入事务后等待教师持有的任务锁，教师提交打开 transcript 的修改后，旧预览返回 400、数据库零提交。重新预览后提交成功，只写一份带原截止序号的回执。额外 8 项 gateway SQL 用例通过，确认同一回复分别计算 `shell` 和 `bash` 的同名序号。客户端 Core 的 130 项和 Jolli 领域包的 412 项通过。Schema 1 规则文件字节一致，154 条测试向量解码后内容一致。

Linux x64 编译版可用 `bun script/jolli-auth-smoke.ts --course-only --binary=<编译产物>` 复验。模型实际调用 `shell` 和 codemode `fetch`，两种拒绝都进入后续模型请求，回环出口的 HTTP 命中为零。同一冒烟覆盖本机 OAuth、签名 `/review`、截图、完成领取和标题时序。

本地客户端全仓检查、gateway 改动范围的类型检查、公共包构建、lint 和 248 项作业定向测试通过。Gateway 全量类型检查受 WSL 内存限制。公共包全量测试出现 Markdown 性能超时后已结束该轮，完整鉴权冒烟的重启服务登记超时，课程定向冒烟通过。

## 4b 本地签名出口和可信任务入口

- `jolli_course_egress` 只在 local/dev 构建显式启用。规则向量通过且当前组织 gateway 的 `/mode` 返回 `childReceipts: 1` 时，私有 HTTP transport 为主请求发送 `x-jolli-egress-guard`。辅助调用省略声明。每次实际 fetch 及每次重定向都按获接纳步骤绑定的规则评估最终载荷，使用内存中的 step key 签名。签名包含父 `execute` 调用、步骤请求 ID、子动作序号、模式和判定。
- Gateway 在验签前核对组织作用域和会话归属，使用现有步骤密钥派生规则。`/receipts` 在通用 JSON 解析前执行 16 KiB 上限。报告只保存判定及关联字段，重复序号保留首条。它记录设备判定。实际是否发送由本机发送边界控制。缺少已验证策略、完整证据或回执确认时留在关闭状态。
- 本地试验启用后，证据完整的 shadow 命中可按规则发送并记录；step 声明的机构设备规则集无法核验时（缺少 grant、规则集不可用或被拒、`org` 不可读），请求按未核验拒绝。enforce 完整命中阻止发送且保存同会话闭锁。机构数据规则命中在任何模式下都阻止发送。已存在的闭锁跨重启保留，直到新可信学生输入在后续主请求获 gateway 接纳。`shell` 与其他直接出口保持关闭；codemode shell 可在其 `execute` 步骤退出前上报签名拒绝。
- 独立服务的 `jolli.course-task.start/get` 使用私有交互签名，覆盖请求路径、位置查询和准确正文。启动前检查任务与课程组织以及模型 grant，使用稳定 Session ID 调用 gateway 原有任务启动，核对 gateway 返回的课程和 assistant 后，才保存本机 Session 与只读任务绑定。普通 API 请求、fork、缺少绑定的会话和重新创建的同 ID 会话无法继承该绑定。

以 local 渠道构建 Linux x64 CLI，从 `packages/cli` 运行 `bun script/jolli-auth-smoke.ts --course-egress --binary=<编译产物>`。编译版通过回环 HTTPS、独立服务和 SQLite 覆盖完整及载荷不完整的 shadow、enforce 的两跳重定向、同会话闭锁、签名 shell 拒绝、旧 gateway 和回执失败。进程重新启动后，暂挂新主响应期间关闭水位保持不变，释放有效响应后推进已接纳水位并准许后续安全 fetch。任务入口覆盖无私有签名、跨组织、稳定 ID 重试、跨重启读取、删除后复用 ID。

客户端通过 299 项 Core、4 项 Server、25 项 CLI 定向回归，以及全仓检查和生成物复验。Gateway 的 35 项定向回归使用真实 HTTP 路由和 PostgreSQL 方言验证 V2 回执的验签、错误组织归属、大小上限和去重写入。另在一次性 PostgreSQL 数据库运行 7 项组作业并发测试。

## 4b 机构数据规则

- 主请求的 `x-jolli-egress-guard` 以 `org=` 给出本机为该账号和组织持有的机构设备规则集 revision。设备规则集用 step 的会话 grant 按精确 revision 下载，只在内存中保留 5 分钟，最多 32 套，从不落盘；下载失败的结果保留 1 秒。主响应的 `x-jolli-egress` 头最多读取 1024 字符：`mode`、`rules`、`key`、`org` 与最长 256 字符的 `org_grant` 合计约 375 字符，超长的头与无法解析的头一样处理：step 不绑定，`seen` 不推进，也不做会话查询。
- 工具出口先查机构数据规则，再做内置核验。数据规则在 `off`、`shadow` 和 `enforce` 下都生效。step 的规则表（取不到时用内置表）只用来判断调用是否为出口并读出待查文本，不参与数据规则匹配。读不出的 shell 命令从不因数据规则被拒。缺少 grant、规则集不可用或被拒时，调用保留为未核验并继续内置核验，受保护的密钥在 `enforce` 下仍会闭锁；Code Mode HTTP 请求因此在任何模式下（包括 `off`）都被拒。
- 设备端只对能解析为命令词元的 shell 调用执行机构规则。对于被归类为不可读的命令，设备端跳过机构规则匹配，内置秘密核验仍按原有规则处理。课程会话的 shell 调用仍被强制拒绝，拒绝消息会提示这一限制。网关可记录设备端未执行的机构规则命中。
- 单次工具出口核验为会话模式查询、规则表和设备规则集下载共享 8 秒等待预算。设备规则集下载的失败冷却按会话和 grant 隔离，同一 revision 的不同失败结果分别去重上报。
- 带已接纳学生输入的 step 中数据规则命中时，在任何模式下都写入同会话闭锁。Code Mode HTTP 请求在到达目标前被拒，拒绝消息带机构名和规则标题。subagent 等委派 step 没有自身的已接纳水位：命中时不写闭锁，调用保留为未核验，Code Mode 请求仍在到达目标前被拒，但只给通用拒绝消息。
- 机构规则可选用的内置条目（规则集 schema 2 起）包括支付卡号（Luhn 校验）和美国 SSN。`npm test`、`npm run lint` 和 `git status` 不视为不发送内容：它们会运行 `package.json` 脚本和 Git 配置指定的命令。cmd 以 `/d` 启动。开启 `jolli_course_egress` 时，模型的 shell 工具遇到未配置的默认 zsh 会优先使用可用的 Bash（`/bin/bash`，否则 `PATH` 上的 `bash`），显式选择的 shell 照常使用；未开启时不改变默认 shell。cmd、zsh、ksh、pwsh 和 powershell 命令保持未核验，因为证据只读 bash、sh 和 dash。
- 开启 `jolli_course_egress` 时，没有 `x-jolli-egress` 头的成功主请求通过本机准入核验后绑定 step，并按已核验的学生输入推进 `seen` 水位。模式和设备规则集查询推迟到工具核验时进行。这类 step 没有签发 Code Mode 回执所需的 key。关闭试用时，无头 step 跳过绑定、查询和水位更新。
- 网关用根会话自己的 ID 签发规则集 grant，子代理的 grant 则绑定直接父会话。嵌套委派 `A → B → C` 中，客户端用 `B` 的 ID 下载 `C` 的规则集。两端都用显式 `workdir` 判断 shell 出口并纳入内置秘密匹配。对于机构数据规则，`workdir` 参与分类，可读 shell 的匹配文本由命令词元组成。已对照网关主线 `16401d9e9` 的签发和匹配实现，并用客户端 `fa424b63b` 导出的 Engine 12 快照运行了网关 Bun 契约检查，83 项全部通过。 [Grant 签发](https://github.com/jolliai/jolliedu/blob/16401d9e95d9999bd9eb6e62253a6fd4cd8b7d9a/backend/src/gateway/llm/passthrough/CodingEgressHeaders.ts#L101) · [机构规则匹配](https://github.com/jolliai/jolliedu/blob/16401d9e95d9999bd9eb6e62253a6fd4cd8b7d9a/backend/src/agentsecurity/CodingEgressDetector.ts#L293)

## 4b 选择作业、任务提交与回执

- 启用 `jolli_session` 的独立 TUI 可用 `/assignments` 或命令面板的 **Course assignments**。`jolli.course-task.list/tasks/start` 的签名覆盖目标 RPC、Location 和准确正文。选择器按组织列出开放作业和可开始的任务，优先继续任务自己的已核验本机会话，首次启动由 gateway 确定课程与助手绑定。模型由该助手的目录授权选择。
- 提交工具仅在已核验的根任务 Session 的模型工具列表提供，执行时要求生成工具调用的主请求已获 gateway 接纳，重查账号、任务归属、有序状态和显式提交模式。工具读取 gateway 的预览，向学生显示披露范围、摘要、反思和项目。宿主权限约束将账号、任务、Session、提交参数和准确预览绑定在一次确认上。TUI 默认拒绝，选择 **Submit task** 才通过本机私有通道发送签名确认。
- 提交使用同一预览的 `previewToken` 和 `throughSeq`。拒绝时没有提交请求，旧预览被 gateway 拒绝后再次调用才创建新确认。响应失败时读取同一会话的提交回执，重复调用先核对已存回执。回执显示提交时间和剩余必交任务数。
- “Chats handed in” 设为 `several` 的任务，交聊天和提交任务是两步，各自由学生确认：
  - `jolli_hand_in_chat` 交当前会话到此为止的内容（`…/jolli-code/chats/preview` 与 `/chats`），任务仍未提交；只有任务要求聊天记录时老师才可读，确认内容和回执按任务的设置措辞；同一会话再交会替换原来那份，确认内容写明被替换的那份和已交的聊天数。小组任务的确认内容还写明小组成员，以及任何组员都能带着这个聊天提交任务。`every` 任务另写明：提交时会带上从它开始的每个聊天（小组任务是全组的），不管是否提前交过。它与 `jolli_submit_task` 一样只能由学生本人点击批准，普通 allow 规则和自动批准都不生效。
  - `jolli_submit_task` 在这类任务上改为提交任务（`…/submit/preview` 与 `/submit`）：每个聊天按各自上次交的截点提交，确认内容逐个列出聊天及之后新增的消息数，并写明老师能否读到聊天记录；发起提交的会话自己没交时，写明它不会被提交，若它共享在小组任务群聊里则写明会随小组共享的内容提交，已冻结的只到冻结时为止；学生自己其他没交也没共享的聊天写明数量；聊天已列出的组员不再列入 “Not shared”；聊天同时共享在小组任务群聊里时，不说新增消息会被漏掉，因为共享的会话会随提交一起冻结。没有已交聊天时不询问学生。提交后不再收聊天，除非老师重新开放。确认内容超出终端高度时，可用 ↑↓ 滚动，并显示提示。权限请求的 `message`（老师能读到什么、提交后不再收聊天）在桌面端和两个终端界面都显示在清单之前。
  - 响应丢失时重读任务：交聊天要求该会话已交的截点与预览一致，提交要求回执带有聊天列表；小组任务还要核对回执的提交人是本会话的发起人，是同学提交的就如实说明，两者缺一时按未确认处理。
  - 这两个工具和送审工具 `jolli_turn_in_assignment`（见“4b 整份作业送审”）在所有任务会话里都注册，gateway 在只收一个聊天的任务和参与类任务上从模型请求里去掉 `jolli_hand_in_chat`。工具执行时也会重查任务的设置。
  - `AssignmentTask.handedInAt` 只表示任务已提交，`handedInSessionID` 在这类任务上恒为 null；已交的聊天在 `handedInChats`，选择器的 `standing.chatsHandedIn` 是数量。未提交前，已有本机会话的任务可以再开一个会话（`restartable`）。
- “Chats handed in” 设为 `every` 的任务，提交任务或整份送审会带上从它开始的每个聊天，不管是否提前交过；小组任务带上全组成员的聊天，不管是否共享过：
  - 任务行、任务头和助手提前说明这一点。确认内容按当前状态逐个列出聊天的消息数和最近活动时间；同学的聊天只写是谁的，不写标题。
  - 预览凭证原样送回，每个聊天只提交到学生确认时看到的位置，之后写的不算。期间新开的聊天会使提交被拒，需重新核对。
  - `AssignmentTask.chatsHandedIn` 仍为 `several`（旧客户端只认这个值），另有 `everyChat` 和未提交时的 `chatsToSubmit`；`handedInChats` 只表示提前交的。选择器的 `standing.everyChat` 写明带上的是本人的聊天（`own`）还是全组的（`group`），只在任务还能提交时带上，课程结束或整份已送审后没有。

从 `packages/cli` 运行 `bun script/jolli-auth-smoke.ts --course-hand-in --binary=<编译产物>` 可复验编译版、真实生成 Client、独立 SQLite 服务和回环 HTTPS gateway fixture。覆盖选任务及继续、普通 allow 和普通 API 回复无法批准、本人签名确认、拒绝零提交、预览变化后重新确认、重复调用，以及提交响应丢失后只读恢复回执。多聊天任务另覆盖：未交聊天时不询问、交聊天需单独签名确认且不提交任务、第二个会话交聊天及响应丢失后的恢复、提交带上全部聊天后不再收聊天。助手送审另覆盖：需单独签名确认、只送审一次、重复调用只读回执、拒绝时零请求。实际 gateway 的 HTTP 路由在一次性 PostgreSQL 库验证教师更改披露范围后的旧预览拒绝、刷新后提交成功及原凭证重放只保留一条记录。TUI 渲染测试覆盖从命令面板选作业和明确选择提交。

## 4b 整份作业送审

- 在独立 TUI 的 `/assignments` 中选中作业。必交任务缺失时显示待交任务，满足条件时显示 **Turn in assignment**。确认页展示作业、教师及各任务的提交状态，默认选中 **Cancel**。学生可在没有打开任务 Session 的情况下确认。
- `jolli.course-task.turnIn` 复用本机私有交互签名。一次性确认关联账号、Location、课程与作业，以及 gateway 返回的待送审状态。取消即消费确认。确认时重查，状态变化时要求重新核对。确认已被另一个窗口或任务会话用掉时只重读作业，已送审或在等组员就返回该状态，不再发送。
- 必交的多聊天任务若已有聊天交上但未提交，由整份送审一并提交：确认页逐个列出聊天及之后新增的消息数，小组作业另写明群聊和共享的会话会一起提交；学生自己没交的聊天也写明会被漏掉（有本机标题的列出标题），共享后已冻结的写明只提交到冻结时为止，这两项变化不要求重新核对；请求的 `handIn` 列出每个聊天及截点，确认后又交了聊天则要求重新核对，只是继续写消息或改了聊天标题则沿用原确认。任务要求反思时不能由送审代交，提示学生先在该任务自己的会话里提交；选做任务不带。带 `handIn` 的送审与提交任务一样等待 30 秒，其余送审仍为 15 秒；桌面对话框为整次调用等待 2 分钟，长于 Core 送审前后各一次重读加上送审本身。确认页超出终端高度时，可用 ↑↓ 和翻页键滚动，并显示提示。
- 小组作业要等全组准备好时（作业的 `group.ready`），送审表示该学生已准备好：
  - 还有别人没说时，只记下这一点，状态为 `waiting`，并写明还在等谁；不提交任何任务，也不要求必交任务已交。最后一人送审时才整份送审，必交任务的要求照旧。
  - 确认页在标题下先列出谁已准备好、谁还没有，并写明这次属于哪一种：最后一人写明这次会当场替全组送审，其余人写明还在等谁。只表示准备好时不列出会提交的聊天，但写明哪些必交的 `every` 任务在整份送审时会带上本人从它们开始的每个聊天。请求的 `expectedGroup.turnsIn` 带上这个判断，状态已变时 gateway 拒绝。
  - 读不到本人身份时不作猜测，提示重试。撤回“准备好”只能在网页上做，停止收作业后不能撤回。
  - 只表示准备好时，确认只关联作业和小组的准备状态，组员期间继续写聊天或提交任务不要求重新核对；期间出现确认里没写到的必交、未提交的 `every` 任务（新设的、改为必交的或被重新打开的）时仍要重新核对。
- 助手也能送审：`jolli_turn_in_assignment` 只在已核验的任务会话里提供，确认内容与确认页相同，另存一份一次性确认，与对话框互不影响。它与提交任务一样只能由学生本人点击批准，普通 allow 规则和自动批准都不生效。不能送审时直接说明原因，不询问学生。学生在已交过的聊天里要求送审时，这句话不计入漏交的新消息，另起一行写明它不会提交；该聊天共享在小组任务群聊里时，与其他新增消息一起计数。每次询问都重新计 10 分钟有效期。学生批准后没有送审成功时，工具结果写明这次确认没有送审任何内容，能确定原因时一并写出；请求已发出但读不到结果时写明无法确认，不说没有送审，只表示准备好时写的是无法确认是否已标为准备好。
- 复用 gateway 现有的整份作业送审路由与 `progress.turnedInAt`。Gateway 在事务内再次检查必交任务并保存送审；重复请求返回已存回执。客户端在响应丢失时只读取回执，已送审的作业在选择器中可重新打开回执。

编译版接入本地 gateway 作业路由和一次性 PostgreSQL 库，验证必交任务缺失及拒绝时零次送审请求，签名确认后只落一份回执，重复确认后仍能读取原回执。Gateway 定向测试验证必交未齐返回 409，并发重复送审只写入一次且只发出一次通知。回环 HTTPS fixture 另覆盖任务重新打开后的确认失效和响应丢失后的回执恢复。TUI 渲染测试验证默认取消、主动确认和重新打开回执。

## 4b 组作业能力版本 2

- 任务启动、任务预览、提交及主模型请求声明 `x-jolli-assignment-participation: 2`。每名学生使用自己的任务 Session。gateway 返回的组 ID 与选择器及任务绑定核对。作业界面显示组名、当前组员和已交任务的提交者。
- 任务确认显示提交所代表的小组。gateway 的预览凭证包含组 ID 和当前有课席的组员 ID。事务内先重查提交者归属，再核对预览时的组员。换组或名单变化要求重新预览。组员仅看到其他组员的提交状态，并按 gateway 的组回执共享进度。
- 整份送审的本机签名确认绑定小组和名单。gateway 支持时，客户端提交同一名单，gateway 在课程成员锁和作业锁内重验。重复送审复用小组原回执。旧 gateway 缺少名单核验能力时，TUI 指引至网页送审。

本地编译版通过回环 HTTPS gateway 夹具验证私有签名、非组员拒绝、成员变化后的重新确认和回执重读。真实 gateway 作业路由在一次性 PostgreSQL 库验证组员手动提交、非组员拒绝、提交者换组及同组名单变化后的旧预览拒绝、同组成员对会话内容的隔离，以及两名组员并发送审只保存一条记录并通知一次。三套 gateway 定向测试共 1,232 项通过。

## 4b 教师发布与评阅

- 教师可在启用 Jolli Code 的课程中创建组作业，将任务设置为 **Jolli Code** 并发布。切换到组作业、编辑任务和发布共用显式提交规则。Jolli Code 组任务须选 transcript、summary 或 reflection 中至少一项。
- PostgreSQL 验收使用教师 HTTP 路由创建新作业并发布。两名组员分别完成任务提交和整组送审，送审通知写入教师收件箱。教师通过评阅路由查看提交、保存评语并标记已评阅，两名组员分别收到通知并读到评语。

## 4b 共享服务与 Desktop 本人确认

- POSIX 共享服务在仅当前操作系统用户可访问的目录监听本机 socket。受限路由复用原生请求验证与 Basic 认证。Desktop 主进程为当前共享服务代理交互请求，渲染进程只获知入口是否可用。普通 HTTP 持有相同密码时仍不能通过强制确认。
- 共享 TUI 的 `/assignments` 和 Desktop 的“课程作业”入口共用可信任务 RPC、gateway 提交预览和持久回执。Desktop 的显式发送可建立任务会话的交互来源。任务确认只允许一次，任务回执显示在工具记录中，整份送审显示现有预览并提供取消与确认。
- 编译共享服务与回环 gateway fixture 覆盖未交齐、拒绝、组成员变化、过期预览、重复提交和重复送审、回执丢失后恢复。真实 gateway PostgreSQL 路由并发及教师评阅验收通过 10 项。
- Linux Electron 使用同一个本地 gateway fixture 实测从课程作业打开任务、手动发送、拒绝与一次确认、展开任务回执、重复提交复用回执，再取消并确认整份送审。重新打开作业可看到已保存的送审回执。任务和整份送审各发出一次写入请求。
- Windows 共享服务每次启动生成独立的签名密钥，用 DPAPI 当前用户范围加密后登记。Desktop 主进程和共享 TUI 解封后只向独立的 IPv4 回环入口发送签名请求。服务校验完整目标、正文和 Basic 认证。DPAPI 不可用时保留普通服务，暂停本人确认。
- 原生 Windows x64 的编译共享服务和 Electron 已通过本地 gateway 验收。覆盖任务预览、学生确认和拒绝、重复任务回执、整份送审的取消与确认、重新打开送审回执。任务与送审分别只写入一次。普通端口拒绝从回环入口转发的有效签名，修改请求正文或目标同样无法确认。
- Windows 的 Dev、Beta、Prod 使用已发布的 Jolli Code `.ico` 素材。构建配置让程序和安装器引用该图标，也向运行时窗口提供同一素材。原生测试窗口已核对为 Jolli 标志。

## 4b Windows Beta 安装包验证

- Windows x64 与 ARM64 的本地未签名 NSIS 包均通过安装器大小、SHA-512 和更新块映射核验。两种架构的程序和安装器分别内嵌原版 Jolli 图标的 7 个尺寸，运行时 `.ico` 字节一致。ARM64 包内的 Desktop、CLI、ConPTY 和 FFI 模块均为 ARM64。
- 使用 `electron-updater` 的差分下载器，通过回环 HTTP Range 从改标题前的安装包重建新版安装包。两种架构的结果均与完整新版包的 SHA-512 一致。x64 请求约 10.5% 的完整包字节，ARM64 请求约 11.1%。
- Desktop 的隔离测试启动保留独立状态目录，跳过系统协议注册和开始菜单清理。原生 x64 打包进程使用随包提供的 CLI，在隔离目录登记共享服务和 DPAPI 交互能力。修复后的复验确认系统 `jollicode://` 关联仍指向已安装的正式版。
- 启动页、默认窗口标题和标题栏菜单显示 `JolliCode`，命名会话的窗口标题显示 `会话名 · JolliCode`。生产浏览器构建的标题与菜单回归共通过 25 次，原生 Windows x64 打包版核对了首页和改名后的会话窗口标题。
- x64 打包版以默认 Electron 沙箱连接本地 gateway，完成任务预览、拒绝、本人确认、重复任务回执、取消和确认整份送审，以及重新打开送审回执。任务提交与整份送审各发出一次写入请求。
- 原生 Windows 的 5 项 NSIS 用例通过，覆盖暂存更新、按渠道安装、只停安装目录内进程、沙箱 ACL 和安装进度。Desktop 套件另有 602 项通过，全仓检查 38 项通过。
- Windows x64 使用独立的测试应用标识、安装目录和用户数据目录，演练从改标题前的包升级到新版。演练安装器使用 `2.4.3` 和 `2.4.4` 作为版本标签。`--stage` 解包期间旧 Desktop 和共享服务继续可用，升级时确认安装器移入了已暂存的目录。重启后标题显示 `JolliCode`，可读回升级前的 SQLite 会话。卸载清除测试安装和两项注册表登记，保留测试数据库。

## 4b 收尾复验

2026 年 12 月 4 日在第四阶段工作树使用 Bun 1.4.4 和锁定的 `@typescript/native`。以 `CI=true bun run typecheck:tsc` 从根目录执行 CI 使用的官方编译命令，35 项全部通过，无缓存命中。修正独立服务测试夹具后再次通过 35 项，重新检查了 CLI。全仓 lint、规则用例和以阶段 3 基线为参照的变更文件 lint 通过，55 个变更文件零违规。App 与 Desktop 的改动集中在对象结构、格式和渲染进程 IPC 的方法及请求体校验。GitHub Actions 仍须在实际候选提交上运行。

重新生成 Client 后比较了 47 个 Client、Protocol、OpenAPI 和 Core API skill 产物的路径与 SHA-256，结果一致。Core migration 检查通过。Core 定向套件首轮 1,305 项通过，四协议请求用例超时后单独复跑通过。App 单元 2,919 项通过，浏览器模拟套件单独复跑 389 项全部通过。Desktop 602 项通过，在 Linux 跳过 6 项 Windows 专用用例。Server 定向 11 项、TUI 定向 11 项、Protocol 17 项、Schema 103 项、Jolli 领域 412 项通过。

CLI 的独立服务测试已改为等待子进程发出的就绪信号，使用隔离的会话目录，并在子进程提前退出时显示错误。共享服务生命周期、独立模式与非交互 CLI 的 32 项定向回归均通过。

复测四协议 24 个独立进程，约 22.51 MiB 的最终请求正文在各协议的两条核验路径中逐字节一致，所有学生文本提取通过，快路径的峰值 RSS 中位数下降 23.6%–26.8%。

重新构建含内嵌 Web UI 的 Linux x64 CLI，通过服务发现、并发服务登记、MCP、认证和嵌入页面检查。完整登录冒烟重新通过本机 OAuth、远程 SDK 与终端确认、四协议实发、重启保留凭据和退出。编译版课程出口复验通过逐跳签名、shadow、enforce、闭锁、重启和重新接纳。隔离 Electron 复验首页标题为 `JolliCode`，回环作业流程通过本人确认、拒绝、重复任务回执、取消整份送审、确认送审与重开回执。服务端记录任务与送审各写入一次。

本地 gateway 的 backend 全量 TypeScript 检查通过。出口回执和作业定向回归 35 项、教师作业界面 93 项通过。隔离 PostgreSQL 的组作业套件单独复跑通过 10 项，覆盖教师创建发布、两名组员提交与送审、教师收件评阅及回执。

SDK 安装包通过 Bun、Node 和 workerd 的入口导入、Wrangler dry-run、产物静态扫描及 workerd 启动。安装阶段有 OpenTUI 的 Node 版本警告，本次消费者验证在 Node 24.22.1 上通过。

## 学校活动报告（追平 v1 #104、#113、#115）

- **采集：** 插件 `jolli.tool-activity`（`plugin/jolli/tool-activity-capture.ts`）在 `jolli_login` 与 `jolli_session` 都开启时，于工具 `execute.before`/`execute.after` 钩子和权限事件上记录带课程绑定的会话里的工具调用。Code Mode 程序内部的调用不逐个上报，只报模型发起的那一次。只记录工具名、时间与结果类别，不记录代码、命令文本、文件内容和消息。
- **采集门槛**（`tool-activity.ts` 的 `capture`）：已登录且身份带 tenant；该账号与组织 scope 的设置为开启并有 `since`；学生确认过当前版本的通知；设置在 24 小时内确认过，所以这段时间内设置读取失败或重启不中断采集。
- **存储：** `jolli_tool_activity_event`、`_scope`、`_session` 三张表声明在 `plugin/jolli/sql.ts`，由迁移 `20261216020003_jolli_tool_activity` 建立。已有表按 v1 的两种布局（加时钟列前后）核验后沿用，缺的表新建，其他布局拒绝而不替换。账号键由 tenant、subject 与 cache identity 计算，与 v1 相同，所以从 v1 升级的数据库仍能找到已确认的通知和未发出的事件。队列有条数与字节上限，超出时淘汰最旧的未领取事件并计入 dropped。
- **发送：** 只发送网关接纳过的会话（课程请求被接纳时标记该会话）。批次按 v1 协议：请求体上限 96 KiB，413 时对半拆分（单条也过大则丢弃并计入 dropped），401 以同一身份续期一次，429 按 `Retry-After`，其他失败退避，跨进程用领取期限避免重复发送，7 天未发出的事件过期。设备时钟校正按行进行，与 v1 #115 相同。
- **定时：** 队列为空时 flush 循环等待唤醒，有事件时每 10 秒一次；每次开始运行读取一次设置，第一个课程会话之后每 5 分钟读一次；服务关闭时最后 flush 最多 3 秒。
- **登出：** 只有显式登出清除该账号的事件和设置，保留看过的通知版本；凭据失效等其他退出保留队列，未发出的事件到期后过期。
- **来源：** 共享服务分不出是哪个客户端发起的运行，所以 `surface` 只报 `cli` 或受管启动器的 `managed_cli`，从不报 `desktop`。
- **通知：** 客户端经 `toolActivity.notice.get/acknowledge` 读取和确认（见 [HTTP API](./jolli-api.md)）；确认只对读取时的那次登录有效。

## 4b 仍需外部交付的验收

普通会话的 coding-agent headers 与遥测仍有相对 v1 的历史差异。第五阶段此次修订只开放普通账号 MCP 工具并校验逐调用身份，不扩展普通模型请求的 coding headers；后续单独核对。

- 同步发布教师端、gateway 和支持能力版本 2 的客户端。用启用 Jolli Code 的真实课程、一名教师及至少两名同组学生复验创建发布、提交、送审、收件和评阅。此前的 `previewToken` 与名单核验仍是正式发布的依赖。
- 部署 gateway 的 `/receipts`、能力声明和审计列后，用真实学生课程验证 guard 声明、shadow 对照、enforce 闭锁及重启。课程联网和作业提交工具仍处于发布关闭状态。
- Windows 正式签名包的安装与升级、ARM64 真机运行和第二个 Windows 登录账号的隔离需要另行验收。macOS 需要原生安装包验收。阶段 6–8 的引用渲染、真实课程及当前提交的官方 TypeScript CI 仍待交付或验证。
