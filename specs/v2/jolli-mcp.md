# Jolli Code v2 第五阶段：课程 MCP 与群聊 Core 服务

本阶段基于上游 v2.4.3 与远程 `opencode-v2` 的第四阶段 `ae85da3ff1`（原开发基线为 `f37a928c03`），旧版行为对照点为 `ad2f687848`。实施依据为第五阶段计划的 `c0e8d2fb` 修订版。状态：本地实施与验证通过，依赖 PR 的 CI 与产品验收待完成。

课程工具沿用 `jolli_login` 和 `jolli_session`。后者是每种构建均需显式启用的 opt-in 开关。群聊在本阶段仅提供全局 Core 服务；公开路由、EventFeed 注册、界面和引用预览由阶段 6–8 接入。

## 连接与宿主边界

`JolliCourseMcp` 在每个 Location 中通过既有 `GET /api/jollicode/mcp-config` 发现并挂接 `jolliedu`，使用原生 Streamable HTTP transport。不将连接或 Bearer 写入用户配置，不注册 MCP OAuth integration。新鲜缓存可直接使用；过期缓存只在网络错误或 5xx 时使用。4xx 不回退，404 清缓存，写回携带开始时捕获的缓存代次。目标地址须通过 Jolli HTTPS origin 校验。

Core 在任何 Location 或插件激活之前预留规范化后的 `jolliedu` 与 `jolliedu_*` 命名空间。冲突配置不注册；非 owner 的客户端 attach 失败。连接来源由私有 owner 对象身份确认，不能通过服务名冒充。这是相对 v1 允许同名来源的边界收紧。owner attach 的私有选项保留 v1 的 30 秒执行期限，并显式启用 HTTP 会话终止与过期处理；公开 attach 保持原有关闭和错误行为。主动 relist 同样核验 owner，缺少应有工具时每分钟至多一次。

重连节流为 30 秒。课程请求的连接准备和连接器目录读取合计最多等 5 秒。连接不可用时仍向 gateway 正常提问，只省略课程工具。仅目录读取超时时仍保留可用的内置工具。普通会话只消费后台发现的结果，不等待发现或连接。Location 关闭或登出释放连接。生命周期以 credential ID 与 generation 为键；普通 token 刷新不重连，同账号重新登录也先释放旧连接再建立新连接。

## 账号与组织

每条连接绑定挂接时的凭据身份。工具请求有以下检查：

1. `execute.before` 从宿主 `ToolOrigin` 获取原主请求，核对 Session、assistant message、原身份及当前凭据。课程使用 gateway 接纳身份与会话账号归属；普通会话使用 `experimental.request.admit` 按信封捕获的身份，不永久绑定 Session。
2. 原生 `callTool` 先固定 owner 挂接的具体 client，再核对私有逐调用许可的 server、动作、Session 与原身份。只调用这个 client，不重选连接或回退到配置连接。
3. transport 从 JSON-RPC `tools/call` 的宿主 `_meta["ai.opencode/sessionID"]` 读取 Session，检查连接身份仍有效。课程工具要求有效课程绑定和归属；账号工具在课程会话使用课程组织，在普通会话只使用凭据提供的可信 home tenant、不带 `x-org-slug`，使用 home org。
4. 响应返回及完整工具执行返回前再次核验身份，覆盖 HTTP 响应头已经返回后的流式结果。

普通绑定不能发送课程工具请求。缺失、损坏或不可用的绑定也不能发送账号工具请求。握手、共享 `tools/list` 和 ping 不使用课程组织。课程会话的 `tools/list` 和 `tools/call` 都带会话、课程和助手标识。传输层移除本地会话和调用元数据，保留其他元数据。不同组织的并发调用分别解析自己的 scope，不依赖 AsyncLocalStorage。模型参数不能选择账号或组织。

## 工具、参数与权限

展示和放行使用同一个集合。课程会话是 `COURSE_TOOLS` 减去 `withheldCourseTools`，再加显式白名单 `ACCOUNT_TOOLS` 和本步目录内已识别的连接器，全部 direct。普通会话仅提供 `ACCOUNT_TOOLS`，沿用原生放置，可进入 Code Mode。当前账号工具只有 `jolliedu_list_user_attachments`，不投影或注入课程绑定参数。其他 `jolliedu_*` 全部隐藏，并在执行前拒绝。

内置 `jolliedu` 共享目录只注册课程和账号工具。连接器按账号、会话、课程和助手缓存。上次成功读取满 30 秒后，下次请求触发后台刷新。失败后间隔 3 秒可重试。未满 120 秒的缓存立即可用，过期后需要等待读取结果。后端 `ConnectorToolNames.ts` 列出的连接器才可加入本步工具。工具定义在本步内固定，执行时仍核对账号、会话归属、课程绑定和功能开关，内置工具还会重新检查当前允许集合。请求头不匹配时，仅使对应的目录失效，下一步重新获取。本步不重试。

与 v1 的已知差异是普通会话不提供连接器。课程连接器不会出现在共享注册表或 Code Mode 中。

课程工具不进入 Code Mode。这是相对 v1 两个目录均投影定义的行为变化，产品确认仍待交付。

显示规则在最终工具快照中按名称判断，课程会话的允许集合提前全部标记为 direct。准备之后才 attach 或 relist 的工具同样受这些规则约束，不依赖准备时枚举的 MCP 列表。

课程会话中的其他 MCP 服务、prompt 和 resource 继续受强制出口限制。受管启动器启动的服务不启动任何 `local` MCP（配置或运行时添加），也不提供 `jolliedu` 以外的 MCP prompt。受限放行需要真实允许工具执行作用域中的私有许可，插件未就绪时仍关闭。课程默认 allow 不覆盖用户显式 deny。课程连接器和普通会话中的账号工具保留原生 ask/deny。用户批准连接器调用时，系统会重新核验原调用的课程许可。

模型 schema 隐藏 `courseId`、`assistantId`、`sessionId` 和 `describeOnly`。执行前由绑定覆盖课程和助手 ID，清除模型伪造的内部参数。只有本次调用捕获的服务端 schema 声明 `sessionId` 时才注入当前 Session ID；relist 不改变在途调用的参数契约。执行仍按原服务端 schema 校验。

列表（含附件）只接受本 Session、工具和过滤条件下已经返回的游标；作业页码 0 可开始新列表。注入与分页检查在捕获的执行包装器内按规范工具 ID 再次执行，覆盖模型顶层使用 `jolliedu.list_user_attachments` 限定名的路径。缓存至多保留 256 个列表和每列表 64 个游标。分页说明在 MCP 稳定注册 transform 后应用，direct 与 Code Mode 均可见，重载不重复追加，保留后置用户覆盖。

## 成员定义、引用与遥测

primary 准备时，可见成员工具通过带 Session 身份和窄化私有许可的内部 `describeOnly` 调用取得提问者定义，再投影模型 schema。它不经过模型的 permission.assert，读取前仍核验账号和会话归属。每个学生输入和账号只读一次，最多新增 5 秒等待，原生较短执行期限仍生效。工具缺失、传输失败、isError 或超时固定本轮摘要并冷却 10 秒；schema 不支持或回复无法解码只使用摘要并警告，不冷却。账号不可读清除此会话缓存，冷却期间不沿用旧特权定义。title、compaction 和 source 跳过。

课程工具在通用截断前从完整结果计算有界引用证据，保存在 v1 兼容的 `metadata.evidence` 数组，调用、工具与首段文本的绑定另存私有 proof。32 KiB 预算按完整数组的 UTF-8 JSON 计算，包含括号与逗号，与读取端一致。真实 v1 历史数组也可读取；新 part 的 proof 校验失败不能降级成历史数组。逐答案选择器继续核对调用与实际发送给模型的结果；没有证据时回退首段文本。超过 50 KiB 的合法 JSON 不再因截断丢失整份证据。

证据工具执行前并行预取课程引用开关，成功缓存 60 秒，未知或失败冷却 10 秒。结果返回时不等预取，已知 false 不写证据，未知仍写，与 v1 一致；最终引用选择仍复核开关。

primary 最终 gateway 请求携带 `x-jolli-mcp-servers`、必要时的 `x-jolli-mcp-tool-overrides` 和 `x-jolli-tool-errors`。来源映射读取完整的当前 MCP 工具目录，只统计本次实际提供的工具；工具 ID 与 server 名使用原生规范化规则，最长前缀冲突及原生工具重名通过 overrides 修正，与 v1 一致。上一条 assistant 消息含工具调用时才上报工具执行统计（v1 #99）：按本请求编码器实际写出的 provider call ID 命名（与序列化共用 `@opencode/ai/protocols/tool-call-id` 的变换，OpenAI/Azure Chat 截到 40 字符、Anthropic 替换非法字符），统计完整时发 `x-jolli-tool-errors`（失败 ID 或 `none`）和 `x-jolli-tool-errors-complete: 1`；有中止、拒绝、provider 执行、ID 不可报告或变换后重复的调用，或超出 32 条/2048 字节上限时，只发 `x-jolli-tool-errors-partial` 与 `x-jolli-tool-successes-partial`；`x-jolli-tool-durations` 为 `ID=毫秒`（`time.ran` 至 `time.completed`，含等待授权）。没有工具调用时省略这些 header。辅助请求省略 MCP 与工具统计各项。

primary 重试收到 `assistant_closed` 时，将当前账号下的助手关闭事实写入既有 account memory。阶段 6 的目录与开聊入口消费该事实；本阶段不增加界面行为。

## 群聊 Core feed

`JolliGroupChatFeed` 是全局服务，以 scoped 客户端租约管理上游流，提供 connect、watch、事件 Stream、消息与 @agent 转发及资源/引用的授权读取。租约释放时终止没有其他消费者的订阅。

聊天流优先 Mercure，失败回退 SSE。沿用 v1 的 baseline、读者、吊销、孤立 turn、单聊天提问互斥、退避、空闲期限、帧大小限制和终态去抖。账号通知订阅全部组织，回退时按课程组织建立通知流；组织以帧 envelope 为准。

凭据替换先 reset adapter、终止旧上游流，再产出 reset。同账号重新登录设置 `sameAccount: true`；普通刷新不 reset。逐帧核验开流凭据，在途操作遇到替换返回 `account_changed`。过期账号列表不触发离线缓存删除。

事件复用既有 Jolli 群聊 Schema，不加入 EventManifest、不发布到 Bus。阶段 6 可将 EventFeed stream ID 直接映射为客户端租约。

### 群聊合并前审查修复

凭据事件与在途请求统一通过短队列重新读取 `auth.current()` 后更新 feed 身份，过时的请求异常或快照不再驱动登出、回滚身份或追加 reset。真实登出返回 401；存在替换身份时，旧操作返回 `account_changed`。当前凭据策略在同账号重登时通常保留 generation、替换 credential ID；两者仍共同参与生命周期判断。`following()` 在等待后再次核对已应用身份，鉴权基础设施错误保留原含义，响应头后失败会取消未读正文。

Mercure 与普通读取使用同一账号绑定 transport，响应头等待最多 15 秒，收到响应头即解除该期限；长连接继续受 90 秒空闲期限约束。对话及通知逐帧复核身份，包含一个网络 chunk 中的多帧。重置后仅重新 watch reader 也会恢复通知。

生产节点从 `FetchHttpClient.Fetch` 取得可注入的 fetch，Mercure、SSE、消息与 composer 目录读取均保留嵌入方的路由和 TLS 配置。未登录客户端的连接不记录预期的 401 警告；意外后台失败仍记录警告。

订阅的意外失败进入退避，短时间打开即关闭的连接同样累进退避。发送的清理放在 finally，错误路径鉴权检查失败也会释放 busy 状态。非 `not_allowed` 的 baseline 403/404 先产出 partial reset，再转发后续文本。SSE 单条记录的长度上限覆盖完整和未完成的记录。

原 orphaned 测试已等待初始 join 的 changed 完成，再要求 orphaned 触发新的 changed。补充 feed 层退避、空闲取消、帧大小、组织回退与凭据交错回归；Mercure 路径另测半开连接回退及跨进程登出。组合运行还修正了旧 open-read 测试的固定等待与未等待的收尾请求，避免负载下误失败和跨用例请求泄漏。

本轮群聊组合回归 131 项通过，新增时间戳交错回归另 1 项通过；关键场景分组重复 10 轮通过。根目录 `bun run check` 的 38 项任务、Core 官方 `typecheck:tsc` 与包含真实群聊生命周期的编译探针通过。

以下低优先级项保留给后续接线与性能工作：

| 项目         | 已核实状态与后续边界                                                                                                                                        |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 鉴权查询开销 | 分块与逐帧检查会多次读取凭据存储；尚未建立性能基线，不在本轮删除安全检查。                                                                                  |
| 队列背压     | 第六阶段已接有界 relay、批量凭据核验、溢出 changed/reset 补读与 EventFeed 断流。PubSub 仅供非阻塞的扩展转发消费；见 jolli-api.md。                          |
| 全局服务开关 | 第六阶段 node 首次使用时惰性构建并归服务器 scope；按服务端基础配置读取 opt-in jolli_group_chat；Extension 只登记，显式 subscribe 建立租约，stream 关闭即释放。全局 feed 不注入 Location-scoped Flag。 |

## 上游接缝与兼容

| 文件                                              | 本阶段变化                                               |
| ------------------------------------------------- | -------------------------------------------------------- |
| `core/src/mcp/index.ts` 与 `mcp/builtin.ts`       | 宿主命名空间保留、owner、私有查询、逐调用许可和主动刷新；受管服务过滤 `local` MCP |
| `core/src/mcp/client.ts`                          | attached 连接的私有执行期限                              |
| `core/src/tool/mcp.ts`                            | 本地初始 transform 的 `ready` 接缝，保证课程执行包装顺序 |
| `core/src/tool.ts`                                | hidden 类型只要求消费方使用的 `has`，支持快照时判断      |
| `core/src/session/context.ts`                     | 在第四阶段放置点加入课程工具规则                         |
| `core/src/plugin/jolli/session-gate.ts`           | 真实课程调用作用域内的受限权限许可                       |
| `core/src/plugin/jolli/course-request.ts`         | primary MCP 遥测 headers                                 |
| `core/src/plugin/jolli/course-source-evidence.ts` | 消费截断前证据并核验工具结果                             |
| `core/src/plugin/jolli/group-chat-resources.ts`   | composer 目录读取复用 feed 的凭据绑定 transport          |
| `core/src/plugin/internal.ts`                     | 注册服务与受保护插件                                     |

v2 已原生持久化与核对 MCP OAuth issuer，不迁入 v1 issuer 修改或 SDK 1.31 patch，保留当前 client 2.4 patch。本阶段没有新增公开 Schema、Protocol 或 HttpApi，无需修改生成客户端。

## 验证与交接

定向验证使用隔离数据库、账号、目录和回环 gateway/MCP/Mercure fixture，从包目录使用 Bun 1.4.4 运行。编译冒烟入口：

```sh
# packages/cli
bun script/jolli-probe.ts
bun run build --single --skip-install
bun script/jolli-mcp-smoke.ts
```

此前修订截至 `94eb0fd155` 的本地验证结果（2026-12-04）：

| 检查                                                                                | 结果                                                                                                                                   |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/jolli` 全部单元测试                                                       | 420 通过                                                                                                                               |
| Core Jolli、provider、permission、tool-execute、request hooks 与 Code Mode 定向回归 | 947 通过，50 个文件                                                                                                                    |
| 原生 MCP 完整回归                                                                   | 148 通过，14 个文件                                                                                                                    |
| 工具显示时序修复回归                                                                | 83 项定向通过；课程工具测试重复 10 次共 90 项通过，覆盖策略生成后的原生 attach/relist、普通与禁用会话、未知工具、Code Mode 和用户 deny |
| 根目录 `bun run check`                                                              | 38 项任务通过，包括浏览器领域构建、lint 与全仓包类型检查                                                                               |
| Core 与 CLI `typecheck:tsc`                                                         | 通过                                                                                                                                   |
| `test:lint-rules`                                                                   | 8 组通过                                                                                                                               |
| 完整 CLI 单平台构建，含 Web UI                                                      | 通过                                                                                                                                   |
| 编译探针                                                                            | HTTP、SQLite、crypto、生成客户端/服务端准入与群聊 Mercure 生命周期通过                                                                 |
| 编译 MCP 冒烟                                                                       | 首问、原生工具调用、组织头、参数覆盖、成员 schema、分页拒绝、遥测、大结果引用、客户端命名空间保留、同账号重登和旧模型换号隔离通过      |

编译 MCP 冒烟使用默认不保留完整 event log 的产品服务，从投影消息验证结果。旧模型场景先等待首段文本被投影，确认 A 请求已接纳，再切至 B 并释放工具调用；观察工具失败和 MCP 零发送后中断旧 Session，独立于之后的模型重试策略。

### c0e8d2fb 修订验证

本次补齐普通账号工具、连接选择后的逐调用身份校验、分页描述、v1 证据数组与成员定义规则。普通账号工具保留原生权限链，普通 coding-agent headers 的差异另记于 `jolli-session.md`，未在本轮扩大模型请求范围。

| 检查                                                        | 本地结果                                                                                                       |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Jolli 领域全部单元测试                                      | 420 通过                                                                                                       |
| Core Jolli、provider、permission、tool 与请求 hook 扩展回归 | 45 文件组合运行 936 项通过；引用开关夹具修正后课程工具 18/18 通过；并发构建时超时的四协议用例单独复跑 1/1 通过 |
| 原生 MCP 与课程 MCP transport                               | 166 通过，包含缺失/错配许可、固定具体 client、普通 home org 和切号零发送                                       |
| 关键重复回归                                                | 附件/放置/引用 hook 40 项、成员 80 项、证据与引用 140 项通过，各组均重复 10 轮                                 |
| 根目录 `bun run check`                                      | 38 项任务全部通过                                                                                              |
| Core 与 CLI 官方 `typecheck:tsc`                            | 通过                                                                                                           |
| 编译探针                                                    | HTTP、SQLite、crypto、生成 Client/Server 课程准入与群聊生命周期通过                                            |

完整 Linux x64 CLI（含内嵌 Web UI）构建通过。编译 MCP 冒烟全部通过，覆盖普通附件工具 direct 与 Code Mode、home 组织作用域、课程附件无参数注入、证据数组持久化，以及课程和普通会话的旧模型流在切号后拒绝并保持 MCP 零发送。同账号重登重连、保留命名空间拒绝、课程参数覆盖、成员定义、分页和遥测也通过。

### 后续代码审查修复

发送消息的 SSE 在处理每一帧之前重新核验凭据，覆盖网络 chunk 已通过鉴权、缓冲的 `message_received` 尚未消费时发生外部登出的交错。旧发送返回 `account_changed`，不确认接纳，也不转发旧回答；原有发送清理继续释放忙碌状态。

课程连接的 5 秒预算覆盖准备锁、旧连接清理和新连接等待。调用方到期继续提问，清理与重连仍由 Location 根作用域持有，关闭 Location 时统一终止。原生 MCP 回归持有旧 `tools/list` 锁和新 `initialize`，验证首次及重复准备均在 5 秒返回，解除阻塞后只建立一次替换连接。

401 恢复取得 token 后再次核验连接绑定的凭据，防止同账号跨进程重登时借用新的 credential ID 重试；同一 credential ID 的普通 token 刷新仍可重试。课程主请求的 MCP 遥测同时识别账号工具，避免把附件工具编码为非 MCP；四协议覆盖仅课程工具、仅附件和混合目录。

本轮定向回归 336 项通过：MCP 与课程工具 202 项、群聊 133 项、四协议请求 1 项。5 个新增回归各重复 10 轮，共 50 项通过；缓冲发送用例确认旧代码失败、修复后通过。全仓 `bun run check` 的 38 项任务、Core/CLI 官方 `typecheck:tsc` 和编译探针通过。独立复核未发现这 4 处修复引入新的可操作问题。

### 更新远程第四阶段基线

2026-12-05 将两个第五阶段提交重放到远程 `opencode-v2` 的 `ae85da3ff1`。保留新版第四阶段的可信准入、数据库权限门禁、稳定 subject 归属、语音期限与上传清理，并适配 `experimental.envelope`、`JolliMcpAccess` 和跨进程缓存代次 Effect。普通 MCP 请求采用同一鉴权快照提供的 home tenant，课程绑定继续覆盖课程组织；重试仍核验原凭据。

新基线上的定向回归 364 项通过：MCP 与课程工具 203 项、群聊 153 项、四协议请求及门禁 8 项。全仓 `bun run check` 的 38 项任务、Core/CLI 官方类型检查及编译探针通过；冲突合并的独立复核未发现能力丢失。

交叉审查补充了成员失败冷却、图片后随 JSON 的引用、最终步骤遥测及资源目录换号零发送回归。真实 jolliedu、正式平台、阶段 4 和 5 依赖 PR 的 CI 与阶段 6–8 产品验收仍分别交接；尚未标记“第五阶段代码交接完成”。

### 本轮合并前问题核实

修复引用数组边界预算、普通会话等待发现、完整 MCP 遥测目录、公开 attach 的 HTTP 会话行为、限定名 Code Mode 分页校验，以及生产 feed 的 fetch 注入。未登录连接的预期警告和相关循环风格一并调整。引用回归覆盖 32768/32769 字节的 Unicode 数组经过真实截断后的读取；分页回归使用原生 MCP 调用，验证伪造游标零发送、同过滤条件返回的游标可用及 relist 后旧快照仍使用捕获的 schema。

“首次 401 污染刷新后断网分类”在当前代码中不复现：状态记录位于鉴权 middleware 外层，只观察最终响应。新增真实 HTTP 用例验证首次 401 后使用新 token 重试，断网时使用过期缓存，最终 401/403/404 时不回退，404 还会清缓存。本条补充回归，保留现有生产分类逻辑。

本轮组合回归 494 项通过，覆盖 37 个文件；新增关键场景分别重复 10 轮通过。全仓 `bun run check` 的 38 项任务、Core/CLI 官方 `typecheck:tsc` 与编译探针通过。独立复核未发现本轮修复引入的新问题。回环 HTTP 测试清理代理环境后执行，避免代理将本机 fixture 请求转发至外部。

### 遥测与发现重试补充核实

与 v1 再次对照后，补上上一条 assistant 消息没有工具调用时的 `tool-errors` 省略条件。四协议实际请求验证首步与无工具历史不发该 header；有成功或拒绝的工具结果且没有计入失败时发 `none`；真实工具失败仍报告工具名。（V2-07 起改为按线上 call ID 的完整/partial 统计，见上文。）

首次 401 的鉴权恢复不会污染最终状态，但外层 `get.retryTransient` 先收到 429、之后重试断网时会残留旧响应状态。发现流程在每次外层尝试开始时清空该状态，使最终网络错误能使用过期缓存；最终 4xx 的拒绝和 404 清缓存规则保留。

本次验证：Jolli 领域包 431 项、Core 定向组合 113 项通过；四协议请求与 429 后断网回归分别重复 10 轮通过，纯工具规则文件重复 10 轮共 80 项通过。全仓检查 38 项任务、Jolli/Core 官方类型检查通过，独立复核未发现新增问题。旧清单其余项目已在 `2a9006e984` 修复，另以 12 项定向回归核实。
