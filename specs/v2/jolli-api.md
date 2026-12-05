# Jolli 第六阶段：实验 HTTP API 与群聊事件流

实现基线为阶段五 `94eb0fd155`，v1 行为比对源为 `ad2f687848`，上游仍为 v2.4.3。公开入口为 `/api/experimental/jolli`，生成客户端为 `client.experimental.jolli`。本阶段不修改 TUI、App、Desktop 的调用方。

## HTTP 契约

Protocol 的 `server.jolli` 声明全部 35 条端点，Server 只转换 HTTP 契约。目录、开聊和分享由 Core `JolliApi` 承担，群聊资源和离线视图由 Core `JolliGroupChatApi` 承担。Schema 是公开 DTO 的唯一来源；客户端运行时不依赖 Core 或 Server。

以下路径均相对于 `/api/experimental/jolli`，标识符省略 `experimental.jolli.`：

| 方法   | 路径                                                   | 标识符                          | 定位                | payload / query                                                                                                | success                                                           | 对应 v1                                   |
| ------ | ------------------------------------------------------ | ------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------- |
| GET    | `/course`                                              | `course.list`                   | 全局                | query `fresh?`（用 protocol 现有的 `BooleanFromString` 写法，`groups/session.ts:104`）                         | `Jolli.Catalog`                                                   | #27                                       |
| POST   | `/session`                                             | `session.start`                 | payload `location?` | 原生 `session.create` 的字段去掉 `parentID/metadata/permissions`，加 `courseId`、`assistantId`；`id?` 用于重试 | `JolliStartResult`（新增于 Schema；refused 只带 `code?`）         | jolliStart（去掉 task 字段）              |
| GET    | `/session/:sessionID`                                  | `session.get`                   | session             | —                                                                                                              | `{ opened: boolean, opener?: string }`                            | 新增，取代客户端读 `metadata.jolliOpener` |
| GET    | `/session/:sessionID/share`                            | `share.get`                     | session             | —                                                                                                              | `Jolli.SessionShare`                                              | #28                                       |
| GET    | `/session/:sessionID/share/readers`                    | `share.readers`                 | session             | —                                                                                                              | `Jolli.SessionShare`                                              | #29                                       |
| POST   | `/session/:sessionID/share`                            | `share.add`                     | session             | `{ subject: Jolli.ShareSubject }`                                                                              | `Jolli.SessionShare`                                              | #30                                       |
| DELETE | `/session/:sessionID/share/:subject`                   | `share.remove`                  | session             | —                                                                                                              | `Jolli.SessionShare`                                              | #31                                       |
| POST   | `/reference`                                           | `reference.read`                | 全局                | `Jolli.ReferenceRequest`                                                                                       | `GroupChatAnswer`                                                 | #8                                        |
| GET    | `/group-chat`                                          | `groupChat.list`                | 全局                | query `courseId?`                                                                                              | `GroupChatAnswer`                                                 | #21                                       |
| GET    | `/group-chat/:chatID`                                  | `groupChat.get`                 | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #24                                       |
| POST   | `/course/:courseId/group-chat`                         | `groupChat.create`              | 全局                | `{ participantIds, title? }`                                                                                   | `GroupChatAnswer`                                                 | #22                                       |
| GET    | `/course/:courseId/group-chat/people`                  | `groupChat.people`              | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #23                                       |
| GET    | `/course/:courseId/material`                           | `groupChat.materials`           | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #9                                        |
| POST   | `/group-chat/:chatID/messages`                         | `groupChat.post`                | 全局                | `Jolli.GroupChatPost`                                                                                          | `GroupChatAnswer`                                                 | #25                                       |
| POST   | `/group-chat/subscribe`                                | `groupChat.subscribe`           | 全局                | `{ stream }`                                                                                                   | `GroupChatAnswer`；未知 stream → `InvalidRequestError`            | 新增，取代 `x-jolli-client`               |
| POST   | `/group-chat/unsubscribe`                              | `groupChat.unsubscribe`         | 全局                | `{ stream }`                                                                                                   | `GroupChatAnswer`；未知 stream → `InvalidRequestError`            | 新增                                      |
| POST   | `/group-chat/:chatID/watch`                            | `groupChat.watch`               | 全局                | `{ stream, active }`                                                                                           | `GroupChatAnswer`；未 subscribe 的 stream → `InvalidRequestError` | #26                                       |
| POST   | `/group-chat/:chatID/cancel`                           | `groupChat.cancel`              | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #1                                        |
| PATCH  | `/group-chat/:chatID`                                  | `groupChat.rename`              | 全局                | `{ title }`                                                                                                    | `GroupChatAnswer`                                                 | #2                                        |
| POST   | `/group-chat/:chatID/participants`                     | `groupChat.addPeople`           | 全局                | `{ userIds }`                                                                                                  | `GroupChatAnswer`                                                 | #3                                        |
| DELETE | `/group-chat/:chatID/participants/:userId`             | `groupChat.removePerson`        | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #4                                        |
| POST   | `/group-chat/:chatID/read`                             | `groupChat.read`                | 全局                | `{ seq }`                                                                                                      | `GroupChatAnswer`                                                 | #5                                        |
| PUT    | `/group-chat/:chatID/composer-target`                  | `groupChat.target`              | 全局                | `Jolli.GroupChatTarget`（空对象表示整组）                                                                      | `GroupChatAnswer`                                                 | #6                                        |
| GET    | `/group-chat/:chatID/features`                         | `groupChat.features`            | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #7                                        |
| GET    | `/group-chat/:chatID/share`                            | `groupChat.share.get`           | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #10                                       |
| POST   | `/group-chat/:chatID/share`                            | `groupChat.share.add`           | 全局                | `{ subject }`                                                                                                  | `GroupChatAnswer`                                                 | #11                                       |
| DELETE | `/group-chat/:chatID/share/:subject`                   | `groupChat.share.remove`        | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #12                                       |
| DELETE | `/group-chat/:chatID/share/groups/:groupId`            | `groupChat.share.removeGroup`   | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #13                                       |
| GET    | `/group-chat/:chatID/attachment/:attachmentId`         | `groupChat.attachment.status`   | 全局                | —                                                                                                              | `GroupChatAnswer`                                                 | #14                                       |
| POST   | `/group-chat/:chatID/attachment`                       | `groupChat.attachment.upload`   | 全局                | 原始字节；头 `Content-Type`、`X-Filename`、`X-File-Size`                                                       | JSON                                                              | #15（raw）                                |
| GET    | `/group-chat/:chatID/attachment/:attachmentId/content` | `groupChat.attachment.download` | 全局                | query `filename`                                                                                               | 字节流                                                            | #16（raw）                                |
| POST   | `/group-chat/:chatID/voice/transcription`              | `groupChat.voice.transcribe`    | 全局                | 音频字节；头 `x-request-id`、`x-voice-session`、`x-voice-locale`                                               | 透传                                                              | #17（raw）                                |
| GET    | `/group-chat/:chatID/voice/transcription/:requestId`   | `groupChat.voice.poll`          | 全局                | —                                                                                                              | 透传（含 `retry-after`）                                          | #18（raw）                                |
| POST   | `/group-chat/:chatID/voice/read-aloud`                 | `groupChat.voice.readAloud`     | 全局                | `{ messageId, segment, narrationVersion? }`                                                                    | 音频字节 + `x-voice-*` 头                                         | #19（raw）                                |
| DELETE | `/group-chat/:chatID/voice/session`                    | `groupChat.voice.release`       | 全局                | 头 `x-voice-session`                                                                                           | 透传                                                              | #20（raw）                                |

失败分三类：

- 功能关闭返回已声明的 `ForbiddenError`（403），文案写明读取的是哪一层配置；
- JSON 端点的业务结果写在 body 的 `status` 里，各自保留 Schema 的状态词，不混用枚举（v1 兼容层，见“评审项状态”第 9 项）；
- 六个 raw 端点无法在 body 里表达业务结果，失败时返回已声明的错误：登出或凭据被拒为 `JolliGroupChatSignedOutError`（401），Jolli 判为非法请求为 `InvalidRequestError`（400，`kind` 为 Jolli 的错误码，如 `size_mismatch`），其余为 `JolliGroupChatUpstreamError`（502，带 `code?` 与 `upstreamStatus?`：Jolli 应答的状态，或本地判定账号已切换时的 409 `account_changed`）。语音端点在 Jolli 正常应答时照原样转发其响应，包括非 401 的 4xx。

参数非法、未知流、Location/Session 不存在使用 Protocol 错误。所有常规产品服务端点经过同一 Basic auth。新端点不加入签名本机交互端口。

课程目录只检查 `jolli_login`。普通开聊、开聊记录、会话分享和引用读取检查 `jolli_login` 与 `jolli_session`。群聊检查 `jolli_login` 与 opt-in `jolli_group_chat`。课程目录、引用读取与群聊跟账号走，按服务端基础配置的 Location 解析，因此项目级配置不影响它们。开聊按目标目录（payload `location`，缺省为服务端工作目录）解析，会话端点按会话所在 Location 解析，与 Core 的课程准入、课程工具和 TUI 的读取方式一致。所以项目配置关闭 `jolli_session` 时，目录仍可读、开聊返回 403，属于预期行为。403 文案依次写 `in the global configuration`、`for the target directory`、`for this Session's directory`，用来区分这一层与整个构建未开启。不改为统一读全局：Core 约 13 处 Location 作用域代码按会话目录读取，要统一就得改上游 flag 解析器并识别配置文档的作用域。

## 课程会话

目录默认使用有 TTL 的加载流程，`fresh` 强制刷新。刷新失败可回落已存快照，401 由绑定身份的传输恢复；返回前核验账号，关闭的助手合并账号内存事实。

开聊按 Session ID 串行，gateway 先创建远端会话，本地再通过原生 Session 服务创建。创建前和写记录前检查身份，返回 started 前预留账号归属。fork 与子会话不能以此入口重新开启。同 ID 必须匹配绑定与 Location；成功记录和账号归属匹配才直接返回。没有成功记录的空 Session 可以补开并补写；已有消息而无记录则拒绝。gateway 无响应、5xx 与401恢复失败返回 unreachable，让客户端保留原 ID 重试。

开聊成功记录存于 Jolli KV，键为 `jolli:session-open:<Session ID>`，值为 `{ text? }`。没有开场白也写记录。任务 RPC start 同样持久化记录。`session.get` 返回 opened 与可选 opener；旧 metadata.jolliOpener 仅在记录内 sessionID 与当前 Session 相等时回退读取，不回写，不继承父会话记录。

开场白在 KV 读写边界统一去除首尾空白，空串与全空白视为没有文本；记录本身仍表示已开聊。HTTP 首开、同 ID 重试、session.get 与作业 RPC 均使用规范化文本，旧 KV 和旧 metadata 的读取结果一致。

原生 metadata 更新保留已建立的课程绑定；已有消息或已开聊后不能通过补写或更改绑定改变课程语义。首次绑定的限制由 `Session.setMetadata` 在事件事务准入中检查，拒绝时返回明确错误，metadata、持久事件和序号均不改变；HTTP `session.update` 映射为现有 `InvalidRequestError`（400，`field: metadata`）。projector 只使用纯 `preserve`，不读取开聊 KV，因此已准入事件的重放不依赖本地开聊记录。开场白只用于展示，不产生学生输入来源。任务开聊、作业列表与提交继续使用 `jolli.course-task` RPC：它们需要可信学生输入与任务身份，而 Basic 认证的 HTTP 端点不提供这两者。会话引用来源继续使用 `jolli.course-sources` RPC。两个开聊入口在 gateway 接受后共用 `JolliCourseSessionClaim.claim`：先核对本地 Session 的绑定与 Location，再预留账号归属并复核身份；绑定不符时不预留。grant 检查（HTTP 只在传入 `model` 时检查）、gateway 调用、任务证明与结果形状仍由各自入口负责。

开聊记录存在 KV，原生 SessionTransfer 只携带 metadata，不带这条记录。迁移后，有消息的会话仍按“已有消息”通过准入，但 `session.get` 不再返回开场白；空会话会被当作未开聊。这是已接受的取舍。旧 `metadata.jolliOpener` 回退与 v1 数据迁移窗口一起移除，时间在发布计划中确定。

HTTP 与插件宿主的 session.update 均先执行 metadata 设置，再修改标题；迟到绑定被拒绝时，不会留下已改标题的部分更新。

## EventFeed 租约与背压

群聊事件复用 Schema 的六类定义，加入 Protocol event union，但不加入 EventManifest、不发布到 Bus。全局 feed node 首次使用时才构建凭据监听和内部状态，资源归服务器 scope，不随第一个客户端断开而销毁；这也避免未使用 Jolli 的 Workerd 唤醒执行凭据事务。EventFeed Extension 的 open 只登记 stream，立即返回；普通 `/api/event` 订阅者不触发群聊网络请求，也不收到群聊事件。

显式 `groupChat.subscribe({ stream })` 在 stream scope 中取得 Core feed 租约，重复与并发调用按 stream 串行并保持幂等。每次首次订阅在子 scope 内建立转发器与逻辑连接，成功后才标记 subscribed；失败或中断会关闭该尝试的子 scope，释放资源并允许重试。这里的成功表示租约建立，不代表后台上游网络已经就绪。`groupChat.unsubscribe({ stream })` 同样按 stream 串行，关闭子 scope，释放租约与该流的 watch；事件流本身保持打开，之后可再次 subscribe。watch 要求已 subscribe。answer、changed、revoked 仅发给相应聊天的 watcher；mention、listChanged、reset 发给已 subscribe 的流。撤销事件使用移除 watch 前的接收者快照。stream 断开或失败释放租约，最后一个消费者离开即关闭账号通知和聊天订阅。

下游使用 EventFeed 每流4096的队列。溢出让整条流失败，其他流继续。Core relay 则独立限制为每聊天256、全局4096、批次64，按批检查凭据，保持发布顺序。批次时间戳在凭据核验前准备，核验后同步发布整批，避免等待时间戳时发生跨进程登出却继续发布旧账号帧。聊天溢出清除未发布文本并发送 changed，客户端重读完整消息；极多聊天使全局容量耗尽时发送 sameAccount reset，要求全量重读。刷新通知可合并，账号更换使旧批次失效。凭据核验或时间读取异常时，先清空待发事件和刷新标记，再复核一次身份：

- 账号已更换：由凭据变更流程发出不带 sameAccount 的 Reset，这里不再重复；
- 确认仍是同一账号：发送 `sameAccount: true` 的 Reset，客户端保留数据并重读；
- 仍无法读取身份：发送不带 sameAccount 的 Reset。

复核期间到达的事件排在 Reset 之后，在 finally 中继续派发。

阶段八客户端必须在 server.connected 后重新 subscribe、watch 并重读，离开群聊界面但保留事件流时调用 unsubscribe（TUI 不接群聊）；subscribe 成功后先刷新一次列表，补足显式订阅前的通知空档。收到 changed 后重读聊天，收到 reset 后按 sameAccount 决定保留或清空账号视图。

群聊列表只读取当前账号的目录缓存，用现有地址规则补充课程 ID 和代码，不等待 host.load 的目录网络刷新。缺少匹配快照时给 Core 列表传入 undefined，保留不完整列表语义，避免错误清理离线副本；群聊请求自身的网络与认证策略不变。

## 二进制资源

六个 raw 端点保留流式上传、下载和语音透传，省略 Effect 客户端方法。附件不整体缓冲，长度与声明不符返回400 size_mismatch；上传的字节只发送一次，gateway 注册可单独恢复。下载保留 attachment disposition、no-store、nosniff 与90秒空闲期限。语音在首次发送前保留一次正文副本，401后只在原账号下重放一次。请求成功、失败或中断后都取消备用副本；tee 取消可能等待另一分支，因此不等待取消 Promise，也不让取消失败覆盖原结果。清理不触碰返回的音频响应体。响应保留 retry-after、音频类型与 x-voice-\*，并暴露浏览器需要读取的头。

## 上游接缝登记

| 文件                                    | 接缝                                                                |
| --------------------------------------- | ------------------------------------------------------------------- |
| protocol/src/api.ts                     | 注册 server.jolli 组与 middleware 类型                              |
| protocol/src/client.ts                  | group 名称与六个 raw 省略项                                         |
| protocol/src/groups/event.ts            | feed-only 群聊事件 union                                            |
| protocol/src/groups/session.ts          | 为稳定 session.update 声明 metadata 拒绝使用的既有 400 错误          |
| server/src/handlers.ts                  | handler 与 EventFeed Extension 注册                                 |
| server/src/handlers/session.ts          | metadata 错误映射与先于标题变更的准入顺序                            |
| server/src/routes.ts                    | 全局 Jolli API、群聊 API 与租约服务 node                            |
| schema/src/config/flag.ts               | opt-in jolli_group_chat 注册                                        |
| client/script/generate.ts               | Jolli canonical schema namespace 引用                               |
| client/src/effect/index.ts              | 导出 Jolli canonical schema                                        |
| client/src/promise/api.ts、promise/index.ts | Jolli API 别名与仅类型导出                                        |
| plugin/src/promise/event.ts、adapter.ts | 事件类型查询限定为可请求的 manifest/RPC 类型，不允许 feed-only 类型 |
| core/src/plugin/host.ts                 | metadata 拒绝先于 rename，避免插件更新留下部分标题修改               |
| core/src/session.ts                     | metadata 准入错误的公共 Core 导出与错误通道                          |
| core/src/session/error.ts               | MetadataConflictError 定义                                          |
| core/src/session/session.ts             | 首次课程绑定在事件事务内准入，失败回滚并返回明确错误                 |

`Jolli.StartPayload` 手写了原生 `session.create` 的公共字段：Schema 包不能引用 Protocol，因此无法用 `Struct.pick`。`protocol/test/jolli-start-payload.test.ts` 断言这些字段是原生 payload 的子集，且类型一致。

公开契约与生成结果同步变更，不手改生成代码。Core API skill 不展示此实验路径，但仍核对生成一致性。

metadata 绑定保护有意不加 feature flag：它是始终生效的数据完整性约束，不随 Jolli 功能是否启用而关闭。最终补丁中的 projector 与上游基线一致，只保留原有纯函数行为。

## 验证与交接

本地实现、完整 Server 回归与编译 CLI 冒烟均已通过。代码交接仍以前置阶段 CI 与当前提交 CI 通过为前提。真实账号、正式 Mercure、各平台及 TUI/App/Desktop 正常入口的产品验收留给阶段七至九，不以本地 fixture 代替。

最终惰性版本的启动原型使用六个独立隔离子进程，在已登录、Jolli flags 打开、无消费者时交替测量基线和本阶段各三轮。仅计 ServerFetch.make，排除源码导入与 fixture 预建。启动耗时中位数为585.98ms和483.00ms，启动后RSS中位数为205.02MiB和207.07MiB，启动RSS增量中位数为13.88MiB和18.12MiB。六轮上游请求数和活跃流均为零。并行测试造成明显波动，数据不足以判断耗时改善，未观察到稳定启动回退；这不是feed单体性能保证。

本地验证记录（2026-12-04）：

| 检查                                              | 结果                                                                                    |
| ------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 根目录 bun run check                              | 38 项任务通过，含 lint、浏览器边界与全仓类型检查                                        |
| Schema / Protocol / Client 全量测试               | 105 / 20 / 293 项通过                                                                   |
| Core Jolli 与 API skill                           | 707 项通过、41 文件；后续批次换号修复的37项 feed 回归通过                               |
| Server                                            | 完整测试241项通过、1项跳过，67文件；覆盖新增路由、资源、事件流、50MB流式上传与scope隔离 |
| Core / Protocol / Server / CLI 官方 typecheck:tsc | 通过                                                                                    |
| 生成检查                                          | Protocol 与 Client check:generated 通过，Core API skill 一致                            |
| lint 规则测试                                     | 8 组通过                                                                                |
| CLI 编译探针                                      | HTTP、SQLite、crypto、原生准入与群聊生命周期通过                                        |
| Linux x64 CLI（含 Web UI）                        | 构建通过；最终后端重建复用已验证的同版 Web UI 资产                                      |
| 编译 API 冒烟                                     | 15 组通过，覆盖34端点、重启恢复、真实回环Mercure、账号隔离、附件与语音                  |

所有网络 fixture 测试仅在子进程中清除 HTTP_PROXY/HTTPS_PROXY 及小写变量，避免本机代理拦截回环请求；没有修改用户的代理设置。

新增 opt-in 开关的解析回归18项通过；CI专用Effect简化规则与10组规则测试通过。相邻Jolli模块的常量错误回落改用orElseSucceed，错误转换改用mapError，保持原有错误语义。

首轮 CI 的官方 TypeScript 检查与文档构建通过，Server 242、Schema 105、Protocol 20、Client 293 项测试通过。全仓单元测试发现课程压缩用例先产生普通消息、再补课程绑定，与本阶段新增的绑定守卫冲突；fixture 已改为在首条消息前建立课程绑定和 transport，SessionRunner 完整273项回归通过，原断言保留。

最初基于第五阶段 `94eb0fd155` 的三项继承失败曾在隔离快照复现：长会话 fork 时 `SessionFeedback.copy` 单次绑定120个参数，超过测试的100参数限制；CLI mini 两项 HTTP fixture 未覆盖既有模型预检请求，分别报 `UnsupportedContentType` 和 `config.filter is not a function`。随后变基到 `opencode-v2`，变基后 `0406d49a3c` 的[全仓测试 CI](https://github.com/jolliai/jollicode/actions/runs/47504336003)已通过。后续修订仍以各自提交的 CI 为准。

发布验证补齐了 EventFeed 扩展的显式公开类型，避免 Server 声明推断泄露 Core 内部品牌类型。Codemode `pack` 与 SDK `verify:package` 均通过；后者覆盖13个依赖包的声明与打包、独立安装、单 Effect runtime、Bun/Node/workerd 入口导入、Wrangler dry-run 和实际 Workerd 启动。修订后 Server 官方类型检查与扩展/API 的6项回归通过。

2026-12-05 评审修订验证：根目录 check 38项、全仓官方 TypeScript 35项任务及 Effect 简化规则均通过；命令准入、重放与课程兼容92项，feed与凭据51项，HTTP metadata更新3项与群聊Server6项回归通过；Protocol20项、Client293项及两包生成检查通过。新增回归覆盖拒绝后事件与序号不变、相同事件在不同 opener KV 条件下的重放，以及溢出后单次凭据/时钟故障的恢复。

补充评审第9–11项验证：HTTP与插件宿主更新6项、开聊与作业RPC20项、群聊Server12项及目录回归1项通过。MCP重试测试保留429的999ms+1ms边界及最终四次尝试断言，网络阶段改为单调进度/完成状态，避免时钟推进跳过中间计数后永久等待；单例10轮、整文件10轮（230项）通过。最新根目录check38项、全仓官方TypeScript35项与Effect规则复查通过。

订阅与语音资源清理修订验证：Core语音6项、Server事件流/群聊20项与raw端点2项通过；订阅扩展重复10轮共60项通过。新增回归确认订阅失败和中断后资源归零、第二次连接恢复watch与事件接收、并发调用只获得一份租约；语音回归覆盖64 KiB备用正文清理、401完整重放、账号切换、认证失败、中断及音频响应可读。根目录check38项、全仓官方TypeScript35项与Effect规则复查通过。

## 评审项状态

| 编号 | 核实结果与后续处理 |
| --- | --- |
| 3 | 已修复 subscribe 提前置位：成功后才提交订阅状态，失败或中断会关闭尝试的子 scope，重试会重新连接；并发订阅只建立一份租约和转发器。当前 feed 构建无可恢复的 typed error，Effect.cached 不缓存中断，本次没有扩大工厂错误恢复策略。 |
| 4 | 已修复备用 clone 清理，覆盖首次成功、401 重放、账号切换、认证失败与中断；64 KiB 回归确认备用分支不再可读，返回的音频仍可读。未据此断言存在长期内存泄漏。实际使用的 `_request` 已改名为 `request`。 |
| 5 | Snapshot.error 仅被测试断言，没有产品运行时消费者，后续删除或接入真实用途。 |
| 6 | map 中同步 JSON schema 解码会把非 JSON JS 值变成 defect；普通坏 JSON 已在 authorized 内转为失败。后续统一使用带错误通道的解码。 |
| 7 | 第一次 knownGroupHome 预热可简化；openChat 自己也会读取并补齐 home，第二次调用须读取打开后的结果，供缓存准入使用。 |
| 8 | group share.remove 当前用 HTTP 200 与业务 status 表达拒绝。SDK 仅按 HTTP 状态决定是否 reject，smoke 显式检查 body status；阶段七至八的产品调用方接入时必须遵守该契约。Session share 使用不同既有 schema，不能单凭字段差异认定回归。 |
| 9 | 群聊 JSON 端点共用 `GroupChatAnswer`（v1 兼容层）。按端点拆分成功形状，留到阶段八 App 接入后按实际用法再定。 |
| 10 | 懒加载 feed 节点手写 10 个转发方法，接口新增方法时要同步补上。类型检查会报出遗漏，暂不改写。 |
