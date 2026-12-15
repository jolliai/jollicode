# Jolli 原生凭据与兼容镜像

日期：2026 年 12 月 2 日，基线对齐更新于 12 月 3 日。阶段 3 当前直接基于已合入第二阶段的 `origin/opencode-v2` 提交 `ed415274e3f1f718495fa916b54c61f858000f2c` 和上游 v2.4.3；历史基线演变见 [实现与交接](./jolli-login.md)。第二阶段交接时本文还是候选草案；本阶段以原生主写、停机交接方案替代旧表权威、长期对账和两代并发锁方案。第二阶段的只读实现与验证事实仍见 [jolli-domain.md](./jolli-domain.md)。

## 支持策略与权威

不支持 v1/v2 同时写凭据。首次使用 v2 前停止旧 CLI、Desktop、sidecar 及自动重启入口；回退前完全停止 v2。预检及存储账号认证发现旧刷新锁心跳时拒绝操作。没有锁不代表旧端已经停止。阶段 8 前旧 Desktop 与新 CLI 不应同时登录使用。

原生 `credential` 表是唯一权威，Jolli integration 最多有一条有效凭据。旧 `jolli_credential` 与 `jolli_credential_state` 仅作为一个兼容发布版本的回退镜像。正常登录、刷新、切号与登出在一个 SQLite 事务里提交原生记录、旧镜像和指纹。切号先删除旧记录再插入；故障全部回滚。旧镜像只替换宿主管理的账号（操作开始时原生凭据持有的和本次写入的），其他旧账号原样保留；旧端回退期间选中的账号不因其活动指针被当作宿主账号。接管完成后，脏库中的多条 Jolli 凭据整体清除，不选择其中一条，不影响其他 integration。接管未完成时保留旧账号和缓存，先备份、确认后再处理重复或损坏的原生记录。

回退镜像保留未经 v2 管理的其他旧账号，回退后旧端仍可切换到它们；v2 登出或切走的账号从镜像移除。需要回到接管前的精确状态时使用首次接管前的完整数据库备份。

同一服务进程内，原生凭据、接管标记和旧凭据表均未变化时，重复预检复用同一份完整备份，会话等无关写入不触发新备份；并发预检串行执行。凭据相关数据变化（包括旧端写入）会触发新的完整检查点，已有成功备份会保留。

## 首次登录

CLI `auth login jolli` 先调用全局受管凭据预检，再启动原生 OAuth。全新数据库在事务里自动完成空镜像初始化，不提示维护操作；TUI、Web、Desktop 和 SDK 不调用预检，宿主在开始授权时做同样的初始化，只在没有任何旧数据时生效，有旧数据时不备份、不改动，仍返回需要预检。空表和活动指针为 null 的占位行不算旧账号。

有旧凭据、非空活动指针或旧账号缓存时，同一登录流程创建包含已提交 WAL 的 `VACUUM INTO` 备份并展示真实路径，确认关闭旧客户端后迁入活动账号。取消不导入、不启动 OAuth。孤立旧凭据不自动选中；已有有效原生身份不被旧空指针覆盖。非交互 CLI 必须传 `--confirm-migration`，SDK 可以提交预检返回的不透明 challenge。challenge 绑定原生状态及旧表快照，五分钟有效；确认时重验，变更后重新预检。

保留两个宿主裸 KV key，与插件 `plugin:<编码ID>:` 命名空间隔离：

| Key                            | 内容                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------- |
| `jolli.credential.takeover.v1` | `{version:1,generation:string,attemptID?:string}`；完成标记及账号代次，开始登录时记录最新 attempt |
| `jolli.credential.mirror.v1`   | `{version:1,hash:string}`；已提交旧镜像的 SHA-256 基线                                            |

登出保留完成标记；原生为空表示已登出，不能重新导入旧账号。单键缺失、版本错误或损坏时屏蔽原生身份，只能通过显式登录预检恢复。普通认证读取不静默修复或迁入。首次预检只有在旧数据、原生数据、缓存及损坏标记均不存在时才自动初始化；仅有重复或损坏原生数据也必须先备份并确认。确认后优先保留可用的原生账号；没有可用原生账号时才导入已选中的有效旧账号。损坏标记恢复不自动复活旧身份。

## 指纹、竞争与回退

指纹使用有版本的确定编码，覆盖排序后的全部旧凭据行、全部活动状态行，以及 token、expiry、cache_key、部署、展示身份和时间字段。编码原文不持久化、不记录日志。

只读身份快照在同一读事务内检查指纹与原生记录。发送认证请求前、目录缓存命中和发布/落盘前再次验证；每个写事务也检查当前镜像与当前 KV 基线。发现分歧时事务内清原生身份、持久换代，保留完成标记和外部镜像，将基线推进到本次观察值；提交后返回需要重新登录。推进基线只表示失效已处理，不导入旧身份。

新 OAuth 绑定开始时的账号 generation 与独立登录 attempt 身份，提交时必须仍有资格。正常刷新保持 generation，并同时更新镜像和基线，因此不使等待中的 OAuth 失效。登出、切号或分歧后的迟到授权不能恢复旧身份。两个 v2 进程仍共用原生 `credential-refresh:<ID>` 锁及 token CAS，不引入旧刷新锁的嵌套顺序。

回退只需停 v2 后启动旧端；旧端刷新、切号、登出产生的已提交差异会在回到 v2 后使原生身份失效。指纹不能检测 Hub 已消费 refresh 但客户端尚未落库的窗口，也不提供跨版本互斥。此类结果按实际认证拒绝进入 SignedOut，离线/超时/5xx 仍是 Unavailable。整库恢复会恢复当时的完成标记状态；升级前备份恢复后重新走首次登录确认，不保留快照之后的本地登出事实。

## 通用宿主接缝与秘密边界

`ManagedCredential` 是进程全局服务，装配固定的 `CredentialPolicy.Adapter`，不依赖 Location 插件是否加载。Core 只读取通用能力：single、export、create、import、logout。Jolli adapter 持有业务 metadata 和镜像操作，直接使用同一事务，不递归调用高层 Credential 服务。

内部 Credential 读取保留秘密供宿主解析；插件公开的 `connection.resolve` 对 `export:false` 的受管 integration 返回授权错误，检查发生在刷新前。可信模型解析使用私有 HTTP middleware 与占位凭据；`GET /api/credential` 过滤禁止导出的项，公开创建和 Core 秘密值更新拒绝受管目标。CLI export 显式目标报错，全量排除；import 在任何写入前查询全局策略并预检完整批次。按 integration 登出不依赖可见 Credential ID；完成接管后可清空库与脏库。未接管或完成标记损坏且有数据时，integration 登出及按 Credential ID 删除均返回 `credential_migration` 错误，保留原生、旧表、缓存和标记，要求先执行登录预检。全新空库登出是无写入的成功操作，不生成完成标记。其他 integration 保持原生行为。

新增全局 experimental 接口：

- `GET /api/experimental/credential/policies`：固定宿主能力，冷插件也可查询。
- `POST /api/experimental/credential/:integrationID/preflight`：自动初始化或返回备份及确认挑战，提交 confirmation 完成迁入。
- `DELETE /api/experimental/credential/:integrationID`：完成接管后的幂等 integration 登出。

OAuth 通过宿主专有 `Integration.managedOAuth` 注册、受控 ticket 提交。普通插件 transform 不能替换受管账号的授权、refresh 或 transport 实现。宿主私有 HTTP middleware 随解析结果传给 Session 和 Generate，不进入 provider settings、配置、公开 DTO、事件或日志。受管能力始终生效；`jolli_login` flag 只在 local/dev 构建控制新 OAuth/provider 的产品接线，发布构建和受管服务始终开启。

## 请求身份与生命周期

第二阶段的领域 `GatewayAuth` 接缝保留 `@opencode/jolli/credential-error` 的 `JolliSignedOut/JolliUnavailable` 契约；第三阶段的私有 `ManagedGatewayAuth` 另外携带请求身份。暂时不可用时保留仍有效的身份，群聊离线读取仍需通过原账号和访问权限检查。

请求捕获部署、tenant、账号 generation、cacheIdentity、连接及可选组织 scope。`JolliAuth.current` 只读，不刷新。每次实际发送前验证持久身份和当前镜像，开发覆盖仅接受 canonical `JOLLICODE_JOLLI_TOKEN/JOLLICODE_JOLLI_BASE_URL`，只读且优先于数据库。覆盖被拒绝时不刷新、不回退、不清数据库账号。

Hub 交换/刷新和 tenant gateway 分开校验；禁止将 token 发往配置替换的非预期地址及重定向。四协议均在实际发送处清除 vendor API-key header 并注入 Bearer 与 tenant/org scope。同一身份只允许一次使用不同 token 的 401 重试，流 body 不重放；换号后旧请求不能借用新账号。

refresh 保持 cacheIdentity；导入保留旧 cache_key。同 subject、同规范化部署和 tenant、原生身份仍存在时重登可复用；无 subject、跨部署/tenant、登出或分歧重登重新生成。无 refresh 的长效令牌 `expires:0`，显式刷新也不联网。有 refresh 无 expiry 估算一小时，刷新省略 refreshToken/baseUrl 时保留原值。

受控提交后同步执行通用生命周期回调，再发布事件。认证前比较持久 generation，能发现另一个 v2 进程的变更；本地内存观察值在成功失效后才推进。全局 Host 重置 assignments、closed-assistants 和目录缓存代次，各 Location 重新投影 provider。正常 token rotation 不清有效离线快照。MCP/egress 的请求开始代次仍按阶段二契约传回，后续阶段接同一失效接口。

## 验证责任

代码验证包括真实 SQLite 双连接、WAL 备份、旧库确认、故障回滚、原生/镜像/token CAS、迟到授权、秘密路由、冷插件保护、四协议真实请求构造，以及编译 CLI 的 fixture 登录、目录与对话。阶段 3 的实际命令与待验项见 [jolli-login.md](./jolli-login.md)。

真实 Jolli SSO、受支持旧版本回读、Windows/macOS/Linux 全平台及新版 Desktop 共享账号属于发布前产品验收。不得将 fixture 通过写成真实服务或全平台完成，不声称任意旧客户端可与 v2 并发写。
