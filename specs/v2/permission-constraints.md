# V2 权限约束与私有执行上下文

阶段 4a 的宿主原语。课程的出口策略、可信人工界面与作业提交仍属 4b；本文不表示课程功能已可发布。

## 两个阶段

1. 原有 policy 阶段保留 configured deny、saved allow、按注册顺序执行的可变 `permission.evaluate` 和 unattended 规则。saved allow 在 evaluate 钩子之前合并。
2. `PermissionConstraints.Service` 单独执行已注册的内置约束。判定按 `allow < ask < interactive-required < mandatory-deny` 取最严格值；后续约束返回 allow 不能撤销先前结果。policy 的 deny 始终保留。

约束注册不在 Effect/Promise 插件 host API 中，也不在 HTTP API 中。内置模块通过 Location-scoped Core service 注册，作用域释放时注销。这是公开能力边界，不是对任意具有 Node/Core 代码执行权限的插件提供沙箱隔离。

## 消费规则

| 结果                 | `ask` / `assert`                                                 | `assertNotDenied` | `allows` |
| -------------------- | ---------------------------------------------------------------- | ----------------- | -------- |
| allow                | 放行                                                             | 放行              | true     |
| 普通 ask             | 创建普通请求 / 等待批准                                          | 保留原有放行行为  | false    |
| interactive-required | 创建强确认请求 / 等待受信批准；unattended 下直接拒绝且不创建请求 | 拒绝              | false    |
| mandatory-deny       | 拒绝且不创建请求                                                 | 拒绝              | false    |

公开请求只增加可选的 `experimental.confirmation: "required"`，不扩展原有 `Permission.Effect` 或 `Permission.Reply`。普通 `reply(once/always)` 无法确认强请求，HTTP 返回既有 ConflictError；reject 仍可取消。强请求身份另存于私有 pending 状态，公开 Request 被改写或约束被注销也不能把它变成普通请求。always 不为强请求保存授权，普通请求保存授权后的批量完成也跳过强请求。

Core 内部的 `interaction(requestID)` 返回不可通过公开 API 获取的单次 `approve` Effect。它绑定具体 pending 对象和初始约束指纹；批准时重新求值，核对注册版本、各约束结果及 key、请求身份和私有执行载荷。结果变化或出现 deny 就拒绝，能力不能重放；操作须取消并重新发起。约束的证据或审核预览变化时，内置调用方必须改变 key。

4a 没有向生产 UI 发放该能力的通道。App/TUI 自动批准跳过强请求，非交互 CLI 即使开启 auto 也拒绝，ACP 的普通 allow_once 不能充当证明。4b 必须先接通经审核的人工界面，再启用需要强确认的业务。

## Code Mode 的实际下一跳

私有 `PermissionConstraints.Execution` 随授权调用进入约束阶段，不进入普通 evaluate 钩子、公开 permission metadata、事件或持久化数据。

- HTTP fetch 在每一跳先构造待发送的 Request，再提供 URL、规范化 method、Request headers、已序列化 body bytes；授权通过后发送同一个 Request。这里的 headers 不包含 Bun 在实际传输时自动补充的 Host 等默认传输头。
- 303，以及 POST 后的 301/302，先转换为 GET 并移除 body；跨 origin 先移除凭证头，再检查新的目标。307/308 保留 body。强确认的重定向由 `assertNotDenied` 阻断，不会自动发送。
- `Bun.file()` 上传记录内部 handle 的来源与 slice 范围，并以实际读取的 bytes 作为请求载荷。伪造普通对象不能取得 handle 来源。
- `opencode:` API 在补齐 Location header、解析实际路径和序列化正文之后提供相同的私有 fetch 上下文，再检查对应 shell 权限。
- `Bun.write` / writer 写入在 edit 授权处提供实际 bytes、目标和 append 标志，覆盖二进制、复制和追加；公开预览仍沿用原有 diff。

## 验证证据

`packages/core/test/permission.test.ts` 使用真实 Permission、SQLite saved grants 和 PluginHooks，覆盖后置 allow 插件、saved/unattended、两种强判定的消费、普通 once/always 与批量授权、公开标记篡改、约束注销、单次内部批准和预览变更。

`packages/core/test/tool-execute.test.ts` 覆盖实际 Code Mode 的 303/307 跨 origin 下一跳、私有正文和凭证头、文件 slice 上传、二进制写入以及无效 Request 的可捕获错误。`packages/cli/test/run/noninteractive.test.ts` 固定 auto 模式下普通请求 once、强请求 reject 的区别。
