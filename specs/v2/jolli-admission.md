# Jolli 可信准入与出口状态

更新于 2026 年 12 月 3 日。阶段 4a 采用宿主原生准入事实，替代此前评估的 Jolli 私有 ledger 与 Bus commit 回调方案。本文区分已实现原语、原生兼容语义和阶段 4b 尚需接通的行为。

阶段 4 的设计输入来自 v1 源 `ad2f687848` 和已合入 `opencode-v2` 的第一阶段底座 `d9f300bb7f`。

## 已采用的准入方案

`packages/core/src/session/admission.ts` 定义原生 `SessionAdmission`。来源与全局顺序属于 Session 准入事实，Jolli 只消费这些事实并保存自己的 `first/seen/closed` 出口水位。

| 原语                                   | 实际行为                                                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_admission`                    | 原生 SQLite 表，以 `INTEGER PRIMARY KEY AUTOINCREMENT` 分配本机全局准入序号，保存原始 Session、message ID 与 origin。不是按 aggregate 分配的 event seq。 |
| `SessionInbox.admit`                   | 为一次本地新准入绑定独立 event ID 的进程内能力；Inbox 原生 projector 在事件的同一个连接、同一个事务里写入准入事实和 pending 行。                         |
| `session_inbox.admission_seq`          | 尚未投递的准入关系。尚未创建可见 message，不可用来推进模型 seen。                                                                                        |
| `InboxDelivered`                       | 消费 pending 行、创建可见 message、写入 `session_message.admission_seq` 与投递事件在原生同一事务中提交；失败一起回滚。                                   |
| `SessionAdmission.snapshot(sessionID)` | 返回已晋升 message 的 `{ messageID, sequence, origin }`。只有实际消息关系，没有 pending 输入。                                                           |
| `Forked`                               | 原生 fork projector 在同一事务中只给实际复制的可见消息复制原来的 `admission_seq`；不分配新学生准入。                                                     |

全局准入事实不随 pending 消费、取消或父 Session 删除而删除。这既保留全局顺序，也使 fork 的原生映射在父会话删除后仍然有效。message/inbox 的关系有原生外键，长期准入事实不反向级联依赖某一条 pending 或原始 Session。

取消、删除后复用原来的 message ID，仍保持宿主已有的准入生命周期，但新事实降为 `unknown`，不能重新铸造可信学生来源。fork 保留原来的 sequence，不通过事后 fork hook 建立权威映射。现有 post-fork hook 在 fork 提交后才触发，失败只记录警告；远端技能映射等业务仍需在读取时保守处理或另设原生事务设计。

存储定义位于 `packages/core/src/session/sql.ts`；迁移由 Core 现有 `script/migration.ts` 生成，使用 Database.Service/SqlClient 的原生事务。没有新增 Jolli Bus commit 回调、第二条 SQLite 连接或异步事务模拟。

## 可信来源与支持范围

origin 当前为 `interactive`、`agent`、`automation`、`unknown` 或 `import`。来源不在公开 prompt、命令参数、metadata 或 durable event 契约里。

宿主自身生成的续写、重启恢复、指令加载、技能和目录切换通知，在原生事件的本地 `commit` 回调内原子登记 `automation`，并关联已创建的 message 行；普通插件宿主的自动通知通过绑定具体 ID 的准入能力进入 Inbox。事件回放不执行这些本地回调，公开 synthetic/API 也不会因此获得可信来源。旧有 `unknown` 宿主历史无法与导入内容安全地区分，不按 metadata 或相同文字回填。

课程请求只把持久化 user 原始 `text` 块视为可声明的学生文字；技能前缀、附件正文、目录清单和磁盘图片路径说明属于宿主上下文。从当前选中 user 行的 text/技能块数量重建位置，并核对原文，既支持只有附件的交互 ID，也保留命令原有字符范围。编码器合并文本块和摘要展平时同步移动范围，不扩大到附件。公开请求信封仍为同一个不可变的 pre-hook 投影；内置 goal 提醒等临时宿主内容只绑定私有能力，不改写信封或接纳一般 hook 新增文字。

`SessionAdmission.withOrigin(origin, messageID, effect)` 是仅供可信宿主调用通道或认证上下文使用的能力。它绑定具体 message ID；后台任务即使继承 Effect context，只要提交新的 message ID，就不会继承学生身份。单凭调用 `Session.prompt`、输入类型为 `user`、HTTP 头、User-Agent 或 metadata，均不能证明学生亲自提交。

4a 没有为生产端开放 `interactive` 能力发放通道。4b 支持拥有本机独立服务的完整 TUI，例如 `jollicode --standalone`。启动入口要求真实终端连接，独立子服务仅在私有就绪管道中交付进程级签名能力。TUI 在显式提交 prompt 或 slash 命令时使用该能力。服务端保留 Basic 认证，核验目标 Session 路径和完整请求正文。普通 prompt 把 `interactive` 绑定到 messageID。签名命令还要求展开器核对 Session、messageID、命令名及参数。

4b 也为 POSIX 和 Windows 共享服务接通本机完整 TUI 与 Desktop 的可信交互。POSIX 由仅当前用户可访问的 socket 提供签名能力。Windows 用当前用户范围的 DPAPI 保护签名密钥，只在独立的回环入口登记可信准入。Desktop 由主进程代理，渲染进程不持有密钥。可记录命令参数范围的展开器为 Core 的 `init`、`review` 与直接生成 prompt 的配置命令。

启动参数自动提交、Mini、普通 SDK/API 和 ACP 沿用普通准入。普通 HTTP/API 和缺少该宿主能力的调用保持 `unknown`，签名失败的请求在准入前拒绝。相同 messageID 遵守首次准入优先，带签名重试也不能升级原来为 `unknown` 的来源。

本地准入能力进一步绑定一次新事件的 event ID。事件 replay/import 不携带该进程内能力，即使在可信调用者的外层 scope 内运行，也只得到 `import`。今后事件携带同名 origin/sequence 字段也不能成为本机可信来源。历史已有的投影 message 不会凭 metadata 或一次重试补造可信关系。

命令的范围、命令名和展开正文摘要存放在原生准入表，与 Inbox 写入同事务。学生参数与模板、shell 输出和生成内容分别处理。在编码后的 HTTP 请求中按整块摘要和 UTF-16 范围声明参数。请求发生可见正文变动时在发送前拒绝。压缩缩减保留与实际正文相符的范围，无参数命令不会推进学生出口水位。

Core 配置命令只允许由模板提供的定界符开启或关闭 shell 片段，参数中的定界符按文本保留。Core 在执行前拒绝含有学生参数的 shell 片段。受管服务中任何内嵌 shell 片段的模板都直接报错。若需要向进程传参，通过独立的参数绑定传入，并验证数据与 shell 源码的边界。

## 原生重试与命令身份

核对 `opencode-v2` 的第三阶段基线 `b1073b94d7` 后，实际原生 prompt 行为是 **first admission wins**，并不是“同 ID 必须精确匹配 payload 和 delivery”。

- 已有 pending 或已晋升 message 与请求的 Session/type 一致时，复用现有输入，不重新准备 payload，不因更换 text、metadata 或 delivery 再准入。
- Session/type 冲突继续失败；没有稳定 ID 时，独立调用继续产生独立输入。
- 已晋升的历史 message 可被重试懒恢复；这不补造学生 provenance。
- 课程会话（含继承保护的子会话）先做来源校验，再按 ID 对账：同 ID 重试也必须带有效的交互证明或可信来源，否则直接拒绝，不返回已有输入。交互证明是请求体的 HMAC，不含 nonce，可信客户端原样重试仍能通过。

此行为已由原有 `session-prompt.test.ts` 的不同 prompt、不同 delivery、metadata、synthetic 重试和并发重试用例固定。4a 沿用该行为，不静默把所有原生请求改成精确 payload 冲突判定。

命令扩展复用可选 prompt 身份：公开输入增加 `experimental.messageID`，进入 Core `Session.command`、`SessionCommand.execute` 与插件 `CommandInvocation.experimental.messageID`，内置 init/review、MCP prompt、普通配置命令和 goal 的 prompt/synthetic 展开传给原生 `id`。受管服务中任何配置层名为 `init`/`review` 的命令都被忽略，MCP prompt 命令只来自 `jolliedu`。不另造 invocation ID。未传 ID 的调用不变。

调用方传入 `experimental.messageID` 时，Core 在命令展开前按该 ID 写入 `session_command`。同一会话中的用户 prompt 或合成输入在原生 Inbox 事务中关联准入序号。调用方取消等待后，已经准入的工作仍由 runner 执行。未准入且展开结果不明时，重试返回命令错误并保留登记。确认命令定义不存在时释放登记。已完成但没有展开同 ID prompt 的命令保留派发状态。

只有原生 runner 成功结束该输入的最后一步时才领取完成。SQLite 事务同时条件写入 `completed_message_id`、提交 `session.step.ended` 和 `experimental.session.command.completed`。后者可从 Session log 和事件流读取，包含命令的原始 messageID、完成步骤的 assistantMessageID 和命令名。自动压缩后，runner 仍按持久准入记录核对命令。只改变状态的控制命令和直接启动子代理会话的配置命令没有本会话的答案事件。下一条输入失败不会影响已经提交的完成事件。实际执行被中断、输入被替换、工具仍需继续或 provider 输出截断时没有完成通知。执行终态在同一事务内关闭所有已投递未完成的预留，排队中的命令仍可执行，服务器停机保留在途命令的续跑资格。旧版本已投递未完成的预留仅保留用于去重，导入和重启均不会据此补发通知。

## 出口水位与 legacy 数据

Jolli 的新水位位于 `packages/core/src/plugin/jolli/sql.ts` 的 `jolli_session_egress`，通过 Core 现有迁移机制创建。该表属于 Jolli；它不能反向写入或补造原生准入事实。

snapshot 仍需与实际选入当前模型请求的 history/message ID 取交集。不能直接用已准入最大序号，或已晋升但被 revert/compaction 选择排除的最大序号，推进 seen。工具出口始终使用生成该调用的具体 step 证据；晚到旧响应不能回退水位，子会话不能继承根会话尚未被 provider 接纳的输入。4a 不启用新的出口行为。

legacy `student_admission`、`message.student_admission`、`session_egress` 与 `message.pending_command_event` 保留；它们与新的原生序号处于两个空间。4a 不虚构旧新序号可直接比较，也不宣称旧关系已迁完。未建立可核验映射前，业务必须保守处理 unknown。

provider step 的 HMAC key、含秘密的原始响应头和扫描值仅留内存，不进入原生准入表、Jolli SQL、metadata、事件或日志。

## 验证证据

真实 SQLite/Bus 用例位于 `packages/core/test/session-admission.test.ts`，覆盖能力来源与 metadata 伪造、pending 不进入 snapshot、first-win 不升级来源、replay/import 不铸造可信来源、后台新输入不继承能力、admission/promotion 分别回滚、fork 边界与删父保序、取消后复用 ID 降 unknown，以及磁盘重新打开后的关系和单调序号。

`packages/core/test/plugin/command.test.ts` 验证 command message ID 贯穿实际内置展开。现有 prompt、Inbox、projector 与 `database-jolli-migration` 回归继续验证原生生命周期和 legacy 数据。

从 `packages/core` 运行：

```sh
bun run script/test.ts test/session-admission.test.ts test/session-inbox-plan.test.ts test/session-prompt.test.ts test/plugin/command.test.ts test/database-jolli-migration.test.ts test/session-projector.test.ts
bun script/migration.ts --check
bun typecheck
```

公开 Protocol/HttpApi 变更由本阶段统一执行 `packages/client` 的生成链；不得手改生成目录。生成检查需要覆盖未跟踪文件，按仓库现有 `git add -N` 后 diff/status 的流程执行。Core 全仓 typecheck:tsc 以 CI 为准，WSL 本地使用包级 `bun typecheck`。
