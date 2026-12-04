# Jolli Code v2 第五阶段：课程 MCP 与群聊 Core 服务

本阶段基于上游 v2.4.3 与第四阶段 `f37a928c03`，旧版行为对照点为 `ad2f687848`。实施依据为第五阶段计划的 `429e51e9` 修订版。状态：本地实施与验证通过，依赖 PR 的 CI 与产品验收待完成。

课程工具沿用 `jolli_login` 和 `jolli_session`。后者是每种构建均需显式启用的 opt-in 开关。群聊在本阶段仅提供全局 Core 服务；公开路由、EventFeed 注册、界面和引用预览由阶段 6–8 接入。

## 连接与宿主边界

`JolliCourseMcp` 在每个 Location 中通过既有 `GET /api/jollicode/mcp-config` 发现并挂接 `jolliedu`，使用原生 Streamable HTTP transport。不将连接或 Bearer 写入用户配置，不注册 MCP OAuth integration。新鲜缓存可直接使用；过期缓存只在网络错误或 5xx 时使用。4xx 不回退，404 清缓存，写回携带开始时捕获的缓存代次。目标地址须通过 Jolli HTTPS origin 校验。

Core 在任何 Location 或插件激活之前预留规范化后的 `jolliedu` 与 `jolliedu_*` 命名空间。冲突配置不注册；非 owner 的客户端 attach 失败。连接来源由私有 owner 对象身份确认，不能通过服务名冒充。owner attach 的私有选项保留 v1 的 30 秒执行期限。主动 relist 同样核验 owner，缺少应有工具时每分钟至多一次。

重连节流为 30 秒。课程请求准备最多等 5 秒，连接不可用时仍向 gateway 正常提问，只省略课程工具。Location 关闭或登出释放连接。生命周期以 credential ID 与 generation 为键；普通 token 刷新不重连，同账号重新登录也先释放旧连接再建立新连接。

## 账号与组织

每条连接绑定挂接时的凭据身份。工具请求有三道检查：

1. `execute.before` 从宿主 `ToolOrigin` 获取原主请求，核对 Session、assistant message、已接纳身份、会话账号归属及当前凭据。
2. transport 从 JSON-RPC `tools/call` 的宿主 `_meta["ai.opencode/sessionID"]` 读取 Session，检查连接身份仍有效且拥有该 Session，再由课程绑定决定组织。
3. 响应返回及完整工具执行返回前再次核验身份，覆盖 HTTP 响应头已经返回后的流式结果。

普通、缺失、损坏或不可用的绑定不能发送课程工具请求。握手、`tools/list` 和 ping 不使用课程组织。不同组织的并发调用分别解析自己的 scope，不依赖 AsyncLocalStorage。模型参数不能选择账号或组织。

## 工具、参数与权限

展示和放行使用同一个集合：`COURSE_TOOLS` 减去 `withheldCourseTools`。课程会话中只有这个集合为 direct；其他 `jolliedu_*` 全部隐藏，普通会话全部隐藏。账号级附件工具和新增未知工具不在本阶段开放。课程工具不进入 Code Mode。

其他 MCP 服务、prompt 和 resource 继续受强制出口限制。受限放行需要真实课程工具执行作用域中的私有许可，插件未就绪时仍关闭。默认 allow 不覆盖用户显式 deny。

模型 schema 隐藏 `courseId`、`assistantId`、`sessionId` 和 `describeOnly`。执行前由绑定覆盖课程和助手 ID，清除模型伪造的内部参数。只有本次调用捕获的服务端 schema 声明 `sessionId` 时才注入当前 Session ID；relist 不改变在途调用的参数契约。执行仍按原服务端 schema 校验。

列表只接受本 Session、工具和过滤条件下已经返回的游标；作业页码 0 可开始新列表。缓存至多保留 256 个列表和每列表 64 个游标。

## 成员定义、引用与遥测

primary 准备时，可见成员工具通过带 Session 身份的内部 `describeOnly` 调用取得提问者定义，再投影模型 schema。它不经过模型的 permission.assert，读取前仍核验账号和会话归属。每个学生输入和账号只读一次，期限 5 秒；失败、旧服务或无效回复使用摘要定义并冷却。title、compaction 和 source 跳过。

课程工具在通用截断前从完整结果计算有界引用证据，保存在 metadata。逐答案选择器优先读预存证据，并继续核对调用与实际发送给模型的结果；旧 part 回退文本解析。超过 50 KiB 的合法 JSON 不再因截断丢失整份证据。

primary 最终 gateway 请求携带 `x-jolli-mcp-servers`、必要时的 `x-jolli-mcp-tool-overrides` 和 `x-jolli-tool-errors`。错误排除中止和拒绝，最多 32 个，无错误为 `none`。辅助请求省略这三项。

primary 重试收到 `assistant_closed` 时，将当前账号下的助手关闭事实写入既有 account memory。阶段 6 的目录与开聊入口消费该事实；本阶段不增加界面行为。

## 群聊 Core feed

`JolliGroupChatFeed` 是全局服务，以 scoped 客户端租约管理上游流，提供 connect、watch、事件 Stream、消息与 @agent 转发及资源/引用的授权读取。租约释放时终止没有其他消费者的订阅。

聊天流优先 Mercure，失败回退 SSE。沿用 v1 的 baseline、读者、吊销、孤立 turn、单聊天提问互斥、退避、空闲期限、帧大小限制和终态去抖。账号通知订阅全部组织，回退时按课程组织建立通知流；组织以帧 envelope 为准。

凭据替换先 reset adapter、终止旧上游流，再产出 reset。同账号重新登录设置 `sameAccount: true`；普通刷新不 reset。逐帧核验开流凭据，在途操作遇到替换返回 `account_changed`。过期账号列表不触发离线缓存删除。

事件复用既有 Jolli 群聊 Schema，不加入 EventManifest、不发布到 Bus。阶段 6 可将 EventFeed stream ID 直接映射为客户端租约。

## 上游接缝与兼容

| 文件                                              | 本阶段变化                                               |
| ------------------------------------------------- | -------------------------------------------------------- |
| `core/src/mcp/index.ts` 与 `mcp/builtin.ts`       | 宿主命名空间保留、owner、私有查询和主动刷新              |
| `core/src/mcp/client.ts`                          | attached 连接的私有执行期限                              |
| `core/src/tool/mcp.ts`                            | 本地初始 transform 的 `ready` 接缝，保证课程执行包装顺序 |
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

2026-12-04 本地验证结果：

| 检查                                                                                | 结果                                                                                                                              |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `packages/jolli` 全部单元测试                                                       | 420 通过                                                                                                                          |
| Core Jolli、provider、permission、tool-execute、request hooks 与 Code Mode 定向回归 | 947 通过，50 个文件                                                                                                               |
| 原生 MCP 完整回归                                                                   | 148 通过，14 个文件                                                                                                               |
| 根目录 `bun run check`                                                              | 38 项任务通过，包括浏览器领域构建、lint 与全仓包类型检查                                                                          |
| Core 与 CLI `typecheck:tsc`                                                         | 通过                                                                                                                              |
| `test:lint-rules`                                                                   | 8 组通过                                                                                                                          |
| 完整 CLI 单平台构建，含 Web UI                                                      | 通过                                                                                                                              |
| 编译探针                                                                            | HTTP、SQLite、crypto、生成客户端/服务端准入与群聊 Mercure 生命周期通过                                                            |
| 编译 MCP 冒烟                                                                       | 首问、原生工具调用、组织头、参数覆盖、成员 schema、分页拒绝、遥测、大结果引用、客户端命名空间保留、同账号重登和旧模型换号隔离通过 |

编译 MCP 冒烟使用默认不保留完整 event log 的产品服务，从投影消息验证结果。旧模型场景先等待首段文本被投影，确认 A 请求已接纳，再切至 B 并释放工具调用；观察工具失败和 MCP 零发送后中断旧 Session，独立于之后的模型重试策略。

交叉审查补充了成员失败冷却、图片后随 JSON 的引用、最终步骤遥测及资源目录换号零发送回归。真实 jolliedu、正式平台、阶段 4 和 5 依赖 PR 的 CI 与阶段 6–8 产品验收仍分别交接；尚未标记“第五阶段代码交接完成”。
