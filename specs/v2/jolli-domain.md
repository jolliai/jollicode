# Jolli 第二阶段模块迁移与交接

日期为 2026 年 12 月 2 日。本文记录固定源的模块去向、实际实现和后续验收责任，不表示第三至第六阶段产品接线已经完成。

| 基线         | 固定值                                                           |
| ------------ | ---------------------------------------------------------------- |
| v1 比对源    | `ad2f687848f7fe117c27648d3f1e437d25e26b24`                       |
| 上游 v2      | v2.4.3，`4e517ca4987fd57daffef1b47dd16c31c165b114`               |
| 第一阶段底座 | `origin/opencode-v2`，`d9f300bb7fe622baa48e53ddf91db511a535d867` |
| 本阶段分支   | `jolli-domain`，合入目标 `opencode-v2`                           |
| 工具链       | Bun 1.4.4，Effect 4.1.0                                          |

第二阶段最初基于 `c1477b3ad7` 实施，现已将领域规则和宿主适配重放到更新后的第一阶段底座。SQL 兼容验收使用对应的旧库样本。正式冻结点变化产生的 v1 差异仍需登记补搬。

## 已确定的边界

`packages/schema` 拥有公开 DTO。`packages/jolli` 保存跨 Core、TUI、GUI 可复用的领域规则及显式创建的实例协调器，允许注入加载、时钟、调度和同步摘要能力。Core 的 `src/plugin/jolli` 拥有 HTTP、文件、数据库、同步 crypto、服务 scope 和秘密状态。

使用关系为 Core → Jolli → Schema。领域包的导入白名单包含相对路径、`effect`、`@opencode/schema/*` 和 `@opencode/util/encode`。动态导入使用白名单中的字符串字面量。边界检查覆盖宿主全局名称的直接、属性、字面量索引和解构访问，以及 `import.meta.env` 等宿主环境读取。领域包导入不打开数据库、不发送请求、不读取宿主环境，不启动模块级后台任务。

账号缓存、撤权和失效需要进程全局协调。`C/account-memory.ts` 已提供全局 assignment/closed-assistants 实例及显式 reset；两个真实 Location 的实例共享、单 Location 失效和全局 reset 回归为 1 项通过、8 个断言。浏览器刷新协调器保持消费者实例生命周期。Location 关闭不得清空其他 Location 仍在使用的全局账号状态。provider step key 和扫描秘密只留内存，不通过 metadata 或 KV 持久化。

`C/environment.ts` 负责宿主环境边界，developer credential 只读取 canonical `JOLLICODE_JOLLI_TOKEN` 与 `JOLLICODE_JOLLI_BASE_URL`，认证入口独立读取 `JOLLI_URL`。`CT/environment.test.ts` 固定这些输入及旧命名空间不生效的 fixture，真实登录桥接仍归阶段 3。

公共 Schema 的字段、optional/null 区别、ID 校验及 JSON 编码沿用固定源。`Jolli` 从根入口及直接入口导出同一 namespace，并重导出同一组群聊 Schema 值。群聊事件使用当前 `ephemeral` 构造器，payload 保持原字段，事件外壳采用 v2 的 created/durability 规则。第二阶段没有将它们加入 EventManifest、Protocol 或生成客户端。第六阶段将同一组定义加入 Protocol 和生成客户端，仅由显式订阅的 EventFeed stream 接收，仍不加入 EventManifest 或 Bus；旧事件外壳兼容不承诺。详见 [Jolli HTTP API](./jolli-api.md)。

## 45 个 Core 源文件的去向

表中的 `J` 表示 `packages/jolli/src`，`C` 表示 `packages/core/src/plugin/jolli`。`egress-data-rules.ts` 与 `egress-shell-literals.ts` 两行不在固定源 `ad2f687848` 中，来自后续 v1 补齐源 `aab9152ccc`（engine 9–12），不计入 45 个。后续阶段列说明尚未接入的宿主行为，不能据此认定旧全链路已经通过。

| 固定源 `packages/core/src/jolli` | 当前去向或交接                                                                       | 后续阶段                                                |
| -------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `api.ts`                         | `J/gateway-wire.ts` 共享 wire 契约，`C/api.ts` HTTP 边界                             | 3 注入真实凭据                                          |
| `assignment-actions.ts`          | `J/assignment-actions.ts`                                                            | 4 任务工具；7 TUI 经 Core 任务状态已接入；8 UI          |
| `assignment-cache.ts`            | `J/assignment-cache.ts` 显式 cache factory                                           | 3–4 全局宿主管理实例与账号失效                          |
| `assignment-watch.ts`            | `J/assignment-watch.ts` 注入 load/accept 的刷新协调                                  | 7 TUI 未用（任务头按空闲事件与 30 s 自刷）；8 UI        |
| `assignment.ts`                  | `J/assignment.ts`                                                                    | 4 工具策略，6 开聊路由                                  |
| `binding.ts`                     | `J/binding.ts`                                                                       | 4 Session metadata 接入                                 |
| `cache.ts`                       | `C/cache.ts` HTTP/文件/锁适配                                                        | 3 真实账号和刷新生命周期                                |
| `catalog.ts`                     | `J/catalog.ts`，wire 类型来自 gateway-wire                                           | 3 目录加载                                              |
| `closed-assistants.ts`           | `J/closed-assistants.ts` 拒绝状态 factory                                            | 3–4 全局宿主实例及登录失效                              |
| `coding-headers.ts`              | `J/coding-headers.ts` 组合，`C/coding-hash.ts` 同步 SHA-256                          | 4 实际请求及 turn identity                              |
| `course-guardrails.ts`           | `J/course-guardrails.ts` 目录规则，`C/course-guardrails.ts` scoped DI 读策略 factory | 4 实际 Session context 与工具门禁 hooks                 |
| `egress-data-rules.ts`           | `J/egress-data-rules.ts` 编译与匹配，`C/egress-data-rules.ts` 算 revision            | 4 机构数据规则判定                                      |
| `egress-marker.ts`               | `C/egress-marker.ts` HMAC，领域包保留非秘密标记规则                                  | 4 实际拒绝输出                                          |
| `egress-outlets.ts`              | `J/egress-outlets.ts`，移除 Buffer 依赖                                              | 4 permission/shell/codemode                             |
| `egress-rule-store.ts`           | `C/egress-rule-store.ts` 注入请求、管理生命周期和引擎就绪闸门                        | 3–4 真实账号及组织刷新                                  |
| `egress-rules.ts`                | `J/egress-rules.ts` 解析/规范化，`C/egress-rules.ts` 同步 revision hash              | 4 response revision 判定                                |
| `egress-rules/schema-1.json`     | `C/egress-rules/schema-1.json`，另有 `schema-1-rollback.json`                        | 编译探针、规则加载与缓存升级                            |
| `egress-rules/vectors.json`      | `C/egress-rules/vectors.json`                                                        | 编译探针与共享向量                                      |
| `egress-secrets.ts`              | `J/egress-secrets.ts`                                                                | 4 执行前扫描                                            |
| `egress-shell-literals.ts`       | `J/egress-shell-literals.ts` engine 9 字面参数，`CT/egress-shell-literals.test.ts`   | 4 shell 出口判定                                        |
| `egress-step.ts`                 | `J/egress-step.ts` 解析，`C/egress-step.ts` 提供宿主全局、随 scope 释放的内存绑定    | 4 当前 provider step 的 HTTP 响应                       |
| `egress-text.ts`                 | `J/egress-text.ts` 可移植字节解析                                                    | 4 实际模型输入                                          |
| `exchange.ts`                    | `J/exchange.ts` 保留旧响应解码子用例；网络与错误行为规格交接                         | 3 原生 integration OAuth                                |
| `gateway-config.ts`              | `J/gateway-config.ts` 协议、provider ID、模型规则                                    | 3 原生 provider/integration 配置替代旧 config assembly  |
| `group-chat-cache.ts`            | `C/group-chat-cache.ts` 远端授权快照 SQL 与全局 service                              | 5 凭据和流失效，6 路由已接入                            |
| `group-chat-resources.ts`        | `C/group-chat-resources.ts` 注入 chat/send 的资源 adapter                            | 5 真实服务传输生命周期，6 raw 路由已接入                |
| `group-chat-rules.ts`            | `J/group-chat-rules.ts`                                                              | 5–6 消费者；8 App（TUI 只在浏览器中打开任务群聊）                         |
| `group-chat.ts`                  | `C/group-chat.ts` 注入 send/readCatalog 的群聊 HTTP/SSE adapter 和实例状态           | 5 全局通知桥接，6 路由与 EventFeed 已接入               |
| `identity.ts`                    | `J/identity.ts`，复用 util/encode                                                    | 3 凭据标签                                              |
| `lookup.ts`                      | `J/lookup.ts`，时钟/调度注入                                                         | 7 TUI 课程 store 已接入；8 界面                         |
| `loopback.ts`                    | 旧端口、取消及回调行为规格                                                           | 3 原生 OAuth 验证                                       |
| `mcp.ts`                         | `J/mcp.ts` 注入 credential/send 的请求协调                                           | 5 MCP client 接线                                       |
| `opener.ts`                      | `J/opener.ts`                                                                        | 6 KV 开聊记录与 session.get；7 TUI 会话头部已接入；8 UI |
| `org-scoped-id.ts`               | `J/org-scoped-id.ts`                                                                 | 3–6 请求作用域                                          |
| `origin.ts`                      | `J/origin.ts`，环境值由宿主传入                                                      | 3 登录入口                                              |
| `reference.ts`                   | `C/reference.ts` 注入 chat 的资源引用读取，公开 Schema 唯一                          | 4 引用选择，5–6 产品路由接线                            |
| `refusal.ts`                     | `J/refusal.ts`                                                                       | 4–6 消费者；7 TUI 开聊拒绝已接入；8 UI                  |
| `reply-json.ts`                  | `J/reply-json.ts`                                                                    | 4 引用选择回复解析                                      |
| `session.ts`                     | `C/legacy-credential.ts` 只读兼容，运行时改由阶段 3 原生模型承担                     | 3 登录、刷新、通知和兼容桥接                            |
| `share.ts`                       | `J/share.ts`                                                                         | 6 分享路由已接入，8 UI                                  |
| `skill-history.ts`               | `J/skill-history.ts` 解析、合并、remap                                               | 4 compaction 和持久快照                                 |
| `skills.ts`                      | `J/skills.ts` 独立规则，`C/skills.ts` auth/cache/Session 能力注入                    | 4 原生 skill/tool hook 与真实快照                       |
| `sources.ts`                     | `J/sources.ts` 候选、turn 规则与注入 complete 的选择算法                             | 4 实际 idle/generate、持久引用                          |
| `sql.ts`                         | `C/sql.ts` 兼容表定义                                                                | 3 凭据桥接，4 admission 新关系                          |
| `store.ts`                       | 分为 `C/legacy-credential.ts` 与 `C/group-chat-cache.ts`                             | 3 token 写入、原子切号/登出                             |
| `task-mode.ts`                   | `J/task-mode.ts` 规则，`C/task-mode.ts` DI factory 和自主策略刷新                    | 4 实际任务 Session 与工具确认                           |
| `title.ts`                       | `C/title.ts` 注入 auth 的同步适配，404 backoff 与 401 拒绝语义                       | 4 原生 title hook                                       |

## 公共契约与额外源入口

| 固定源                                           | 实际去向及边界                                                                                       |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `schema/src/jolli.ts`                            | `packages/schema/src/jolli.ts`，公开 Jolli 契约                                                      |
| `schema/src/jolli-group-chat.ts`                 | 同名目标文件，Jolli facade 保持相同 Schema identity                                                  |
| `schema/src/jolli-group-chat-event.ts`           | 同名目标文件，当前 ephemeral 定义，未注册到公开事件 manifest                                         |
| `schema/src/course-skill-name.ts`                | 同名目标文件，保留 course 前缀行为                                                                   |
| `opencode/src/jolli/credential.ts`               | Brand/auth key 兼容标识，真实接入归阶段 3                                                            |
| `opencode/src/jolli/egress-sources.ts`           | `J/source-candidates.ts` 迁移 raw/JSON 扫描及合并，v2 历史/祖先/任务 provenance 读取归阶段 4         |
| `opencode/src/jolli/egress-guard.ts`             | `C/egress-rule-store.ts` 管理就绪和声明，`J/egress-report.ts` 投影无秘密报告，发送与强制执行归阶段 4 |
| `opencode/src/jolli/project-report.ts`           | `J/project-report.ts`，Git 通过能力参数注入，真实临时仓库测试                                        |
| `opencode/src/jolli/group-chat.ts`               | 全局桥接与账号失效规格，阶段 5–6 重写                                                                |
| `opencode/src/jolli/group-chat-notifications.ts` | envelope/通知/backoff 规格，阶段 5–6 stream/EventFeed                                                |
| `opencode/src/session/jolli-input.ts`            | `J/jolli-input.ts` 独立声明与 legacy 投影规则，hash/closingNote 注入，不等于 v2 可信准入             |
| `opencode/src/session/typed-text.ts`             | `J/typed-text.ts` 文本与来源范围                                                                     |
| `opencode/src/session/command-template.ts`       | `J/command-template.ts` 参数和范围替换，已用于 Core 配置命令，准入来源接线归阶段 4                   |
| `opencode/src/session/student-admissions.ts`     | 旧数据与行为规格，阶段 4 设计新来源、事务和模型可见水位                                              |
| `opencode/src/session/course-sources.ts`         | 选择算法复用 `J/sources.ts`，阶段 4 接 idle/generate/storage                                         |
| `opencode/src/session/course-server.ts`          | 阶段 5 原生 MCP 连接与会话组织 scope                                                                 |

旧 Core 的五处调用者也进入交接清单。`session/runner/llm.ts` 的 headers/门禁/identity，`session/runner/to-llm-message.ts` 的 continuation，`session/compaction.ts` 的技能引用，`skill/guidance.ts` 的列表及 `tool/skill.ts` 的选择/权限全部在阶段 4 接入当前 hooks，不复制旧 runner。

旧迁移 `20260922032558_jolli_credential`、`20261110100530_jolli_group_chat_cache` 与 `20261130091403_local_admission` 分别作为凭据、群聊及 admission 的结构来源。当前兼容接管迁移是 `20261202094440_jolli_legacy_storage`，采用缺失时创建和列/主键/索引/外键核验。它没有为当前 v2 消息增加旧业务列，也没有迁出旧 admission。

## 按行为映射旧测试

以下文件名来自固定源 `packages/core/test`。`JT` 为 `packages/jolli/test`，`CT` 为 `packages/core/test/plugin/jolli`。表中没有现成目标文件的分组是明确后续任务，不用 skip 或空测试计入已通过数量。

| 旧测试                              | 本阶段去向与后续责任                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `jolli-api.test.ts`                 | `CT/api.test.ts` HTTP/wire 与作用域                                                                                                         |
| `jolli-assignment-actions.test.ts`  | `JT/assignment-actions.test.ts`                                                                                                             |
| `jolli-assignment-watch.test.ts`    | `JT/assignment-watch.test.ts`，保留刷新合并/fresh/dispose                                                                                   |
| `jolli-assignment.test.ts`          | `JT/assignment.test.ts` 规则，`CT/assignment.test.ts` API payload                                                                           |
| `jolli-binding.test.ts`             | `JT/binding.test.ts`                                                                                                                        |
| `jolli-cache.test.ts`               | `C/cache.ts` 的新注入式测试装配，宿主刷新生命周期接线归阶段 3                                                                               |
| `jolli-catalog.test.ts`             | `JT/catalog.test.ts`                                                                                                                        |
| `jolli-closed-assistants.test.ts`   | `JT/closed-assistants.test.ts`                                                                                                              |
| `jolli-coding-headers.test.ts`      | `JT/coding-headers.test.ts`，hash fixture 与 Core/probe 验证                                                                                |
| `jolli-course-guardrails.test.ts`   | `JT/course-guardrails.test.ts` 目录规则，`CT/course-guardrails.test.ts` local/request、TTL、并发合并及失败保留；真实 hook 归阶段 4          |
| `jolli-egress-engine.test.ts`       | `CT/egress-engine.test.ts`，共享算法及向量                                                                                                  |
| `jolli-egress-marker.test.ts`       | `CT/egress-marker.test.ts`                                                                                                                  |
| `jolli-egress-rule-store.test.ts`   | `CT/egress-rule-store.test.ts`                                                                                                              |
| `jolli-egress-step.test.ts`         | `CT/egress-step.test.ts`，纯解析和宿主内存绑定                                                                                              |
| `jolli-group-chat-aliases.test.ts`  | `JT/group-chat-aliases.test.ts`                                                                                                             |
| `jolli-group-chat-cache.test.ts`    | `CT/group-chat-cache.test.ts`，真实 SQLite。目录不可读时保留离线副本由 `CT/group-chat-catalogue.test.ts` 验证                               |
| `jolli-group-chat-features.test.ts` | `CT/group-chat-features.test.ts` 远端 features/composer 读取与拒绝语义，产品接线归阶段 5–6                                                  |
| `jolli-group-chat.test.ts`          | `CT/group-chat.test.ts` 和 `CT/group-chat-lifecycle.test.ts` 验证 HTTP/stream 和 reset，产品桥接归阶段 5                                    |
| `jolli-identity.test.ts`            | `JT/identity.test.ts`                                                                                                                       |
| `jolli-lookup.test.ts`              | `JT/lookup.test.ts`                                                                                                                         |
| `jolli-mcp.test.ts`                 | `JT/mcp.test.ts` 保留逐请求 token、重试、取消和 scope，SDK 接线归阶段 5                                                                     |
| `jolli-opener.test.ts`              | `JT/opener.test.ts`                                                                                                                         |
| `jolli-org-scoped-id.test.ts`       | `JT/org-scoped-id.test.ts`                                                                                                                  |
| `jolli-reference.test.ts`           | `CT/reference.test.ts` 资源读取与拒绝边界，实际端点归阶段 6                                                                                 |
| `jolli-reply-json.test.ts`          | `JT/reply-json.test.ts`                                                                                                                     |
| `jolli-session.test.ts`             | current 只读兼容由 Core/SQL/probe 验证，真实登录/刷新/并发通知归阶段 3                                                                      |
| `jolli-share.test.ts`               | `JT/share.test.ts`                                                                                                                          |
| `jolli-skill-history.test.ts`       | `JT/skill-history.test.ts` 解析/metadata/remap，重复压缩运行时集成归阶段 4                                                                  |
| `jolli-skills.test.ts`              | `JT/skills.test.ts` 规则，`CT/skills.test.ts` 注入 auth/cache 的 list/load/invoke；真实工具 hook 归阶段 4                                   |
| `jolli-sources.test.ts`             | `JT/sources.test.ts`，包括注入 complete 的选择算法                                                                                          |
| `jolli-store.test.ts`               | 本阶段只读兼容和存量 SQL 保留，真实登录写入/原子切号/token rotation/清理归阶段 3                                                            |
| `jolli-task-mode.test.ts`           | `JT/task-mode.test.ts` 规则，`CT/task-mode.test.ts` cold/coalesced/TTL/background/账号与组织策略；任务接线归阶段 4                          |
| `jolli-title.test.ts`               | `CT/title.test.ts` 全部 7 个独立适配场景，实际 title hook 归阶段 4                                                                          |
| `jolli-turn-sources.test.ts`        | `JT/turn-sources.test.ts`                                                                                                                   |
| `jolli.test.ts`                     | `JT/origin.test.ts`、`JT/gateway-config.test.ts` 与 `JT/exchange.test.ts` 旧响应解码子用例；config assembly/loopback/网络 exchange 归阶段 3 |

附加四个 `opencode/test/jolli` 文件按断言处理。`project-report.test.ts` 迁入 `JT/project-report.test.ts`，包括真实 Git 读取。`egress-sources.test.ts` 的独立 JSON/候选合并分组迁入 `JT/source-candidates.test.ts` 与 Core 使用场景。`CT/egress-rule-store.test.ts` 覆盖宿主选择规则及声明，`JT/egress-report.test.ts` 覆盖匹配工具计数、关闭报告及非法 step 身份拒绝。报告仅包含允许发送的统计字段。v2 历史投影/祖先 provenance、`egress-guard.test.ts` 的实际 hooks 和 `egress-closure-persistence.test.ts` 的跨重启封闭状态归阶段 4。

`opencode/test/session/jolli-input.test.ts`、`typed-text.test.ts` 和 `command-template.test.ts` 的独立规则另迁到 JT。其他 `test/session`、`test/plugin` 入口仍按具体调用行为补充，35+4 只是固定源清点基数。

## 数据保留与验证范围

`test/fixture/jolli-legacy-schema.sql` 提取自 `2521def0c2`，对应 Windows 0.0.1 最后的迁移 `20260922032558_jolli_credential`。`test/fixture/jolli-legacy-extensions.sql` 补齐固定源后续的群聊和准入 DDL。`database-jolli-migration.test.ts` 从两个旧结构的独立 journal 经实际 `Database.layer({ path })` 升级并关闭重开，两条路径都运行 `V1Migration.run` 验证正文投影和幂等性。

该回归验证旧 message 的两列非空哨兵、原正文 data、parts、admission 关系及全局序号、出口水位、凭据活动指针和兼容的群聊缓存行。凭据表列或默认值不兼容时，在改动历史或 journal 前拒绝接管。可丢弃的群聊缓存普通表结构不兼容时在迁移事务内重建；存在其他表的入站外键或对象并非普通表时拒绝自动重建。空库使用相同的只读凭据及缓存 service。

## 本地验收

| 入口     | 命令                                                                                         | 结果                                                                                |
| -------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Schema   | `packages/schema` 下 `bun run test`                                                          | 103 项通过，含 8 项新增契约用例                                                     |
| 领域包   | `packages/jolli` 下 `bun run test`                                                           | 420 项通过                                                                          |
| Core     | `packages/core` 下 `bun run test`                                                            | 8,336 项通过、340 项跳过。迁移生成检查在全量中超时，单独复跑通过                    |
| 日常检查 | 根目录 `bun run test:lint-rules`、`bun run lint:jolli`                                       | 38 个浏览器入口构建和 8 组 lint 规则测试通过                                        |
| 独立编译 | `packages/cli` 下 `bun script/jolli-probe.ts`                                                | 62 个入口加载，回环 HTTP、实际 SQLite、共享规则向量、SHA-256/HMAC 和 scope 释放通过 |
| SDK 打包 | `packages/sdk` 下 `bun run verify:package`                                                   | 打包后的 Bun、Node、Workerd 入口和 Workerd 启动验证通过                             |
| 完整 CLI | `packages/cli` 下 `bun run build --single --skip-install`、`bun run script/service-smoke.ts` | 阶段 2 初版的 Linux 服务与内嵌 UI 冒烟通过                                          |

CI 的 Linux 单元测试任务直接运行 Jolli 编译探针，覆盖 PR 和复用该工作流的发布门禁。

文件数据库依靠 SQLite 写事务协调空库初始化和 schema 迁移。已完成迁移的数据库通过只读事务核对 journal，可以在业务写事务持锁时启动。每条迁移在写事务内核对 journal，并与完成记录一并提交。启动期间遇到 `SQLITE_BUSY` 会以可取消的方式等待写事务释放。v1 历史导入有独立入口。目录、MCP 和 egress 文件发布使用共享代次。清理持锁时会阻止迟到写入，等待文件锁超时时仍推进代次，新版读取会拒绝留在磁盘上的旧记录。同一物理库须由同一种运行时打开。隔离 NTFS 样本上的 Windows 原生进程与 WSL 进程无法可靠互认 WAL 写锁，跨运行时验证使用独立副本。Windows 打包客户端的并发启动和旧版客户端共存另按发布样本验收。

## 后续交接与外部条件

- 阶段 3 的来源与约束见 [凭据桥接草案](./jolli-credential-bridge.md)。真实 integration/OAuth、原生 Credential 桥接、锁与双表事务尚未由当前领域测试验收。
- 阶段 4 的候选设计见 [可信准入草案](./jolli-admission.md)。服务端 provenance、Inbox/投递关系、全局顺序、Bus commit 和命令稳定 ID 仍待设计验证，不成为阶段 2 的实现门槛。公开契约一旦修改，在修改所属阶段即时执行 client codegen。
- 阶段 5 的课程 MCP、工具门禁与群聊 Core feed 见 [实施记录](./jolli-mcp.md)。阶段 6 继续负责 EventFeed、公开资源读取与 Jolli HTTP 路由；群聊 event inventory 不自动成为公开协议。
- Windows 已安装旧客户端为 `@jolli.ai/jollicode` 0.0.1，其两个样本到 `20260922032558_jolli_credential`，没有后来的群聊/admission 表及两列。它们能验证旧凭据结构和历史升级，不能替代固定源完整 schema 的 admission 回归。隔离脱敏副本已通过真实升级验证，分别保留 5/1 个会话及 74/2 条消息，外键检查均为 0。结果仅代表这两个旧结构，不能代表后来的 admission 数据或其他平台。
- 第一阶段已用回归测试覆盖仅投影和混合会话正文导入，以及删除会话时的归档清理。支持版本的真实历史样本、旧 Desktop/回滚 CLI 共存及跨平台包装仍需各自验收。
- 正式冻结点、受支持版本边界、产品裁剪和 jolliedu 服务端契约继续由迁移交接登记。无依赖的规则迁移不等待这些外部工作，相关 SQL、登录和端到端承诺则按各自证据关闭。

### 阶段 4 出站拦截启用条件

进入 `enforce` 前，在宿主的实际执行和传输入口完成以下验收。

- 根据选用的 shell 判断可证明为本地的命令。运行时求值、复杂参数展开及行为未经建模的内置命令选项归为无法检查。强制模式在发送或执行前拒绝无法检查的调用。同一判定覆盖原生 `shell` 和 CodeMode 中的工具调用。
- 检查原始 URL 和传输层实际使用的规范化 URL。对每一跳重定向执行检查，并按 DNS 和 IDNA 的主机名语义匹配已知值。路径和查询参数保留原有字符语义。CodeMode 同时检查实际发送的请求头和请求体。
- 已知秘密的原文及有限规范化形式在当前匹配范围内。任意转换、运行时拼接及执行时才读取的文件内容超出静态文本匹配能力。发布说明须明确其目标是降低直接泄露风险。若产品需要阻止受提示注入驱动的主动外泄，须另外验收受控的文件访问和出站网络策略。
- 用隔离数据验证，确认被拒绝的调用在执行和传输边界均被拦下。改变共享匹配语义时，同步版本、规则向量和网关验收。

### 接线约束

- 阶段 3 在宿主 provider 集成中恢复 v1 `jolliBaseConfig` 的 provider 与模型约束。登录前维持 Jolli provider 白名单，凭据可用后再注册提供者。课程模型取目录授权范围，目录为空时保持空模型列表。桌面配置继续提供锁定上限，独立 CLI 配置保留 v1 的默认层级。
- 阶段 4 的 provider 入口为有效组织准备规则，使用 `JolliEgressRuleStore.declaration(rules, org)` 生成声明，`org` 为本机为该账号和组织持有的机构设备规则集 revision（未持有时为 `none`）。内置规则编译失败时，`ready` 为 `false`，`current` 和 `prepare` 返回无规则，`ensure` 返回 `unavailable`。宿主跳过声明，出口门禁按校验失败处理。
- 阶段 4 使用同一宿主的 `JolliEgressSteps.Service` 写入 provider 响应绑定并供工具侧查询。每个宿主只构建一次全局 `JolliEgressSteps.node`，以 Session ID 与 assistant message ID 定位绑定，随宿主 scope 释放。查不到绑定时保持 `unknown`。
- 阶段 4 在宿主侧将 v2 工具名 `shell` 映射为 `bash`，出口识别和秘密匹配都使用映射后的名字。领域引擎和网关共享向量保留 `bash`。验收覆盖原生 `shell` 工具调用，并单独验证 CodeMode `fetch` 的实际出站 URL、请求头、请求体及重定向请求。CodeMode 当前执行原生 `webfetch` 权限检查，Jolli 出站检查由阶段 4 接入。
- 阶段 4 构建 `createJolliInput` 时，`hash` 使用 `C/coding-hash.ts` 的 `jolliInputTextHash`，对 UTF-8 输入返回 SHA-256 hex；`closingNote` 使用 `packages/core/src/session/runner/max-steps.ts` 的实际 `MAX_STEPS_PROMPT`。
- 阶段 5–6 由凭据生命周期在登出和切换账号时调用正在使用的 `JolliGroupChat.reset()`，清除 home、tenant 功能开关、环境和未完成的读取。新身份开始服务前完成重置，并断开旧身份的通知流。迟到的旧列表保持不完整，不能触发离线副本删除。
- 阶段 5 的 MCP transport 接线调用 `jolliMcpFetch` 并提供同一次读取的 token、账号身份和可选的可信 home tenant，以及会话组织 scope 和实际 transport。路由头由该组织 scope 或可信 home tenant 生成。凭据续期须绑定原请求的账号，真实网关须验收组织访问控制。MCP 发现请求开始时从目录缓存读取代次，写入时传回同一代次。登出或切换账号时，清理目录缓存应先使已有 egress 和 MCP 结果失效。同账号重新登录依据 credential ID 的变化释放旧连接；工具发送前还核验原主请求身份和 Session 账号归属。
