# Jolli 凭据桥接设计草案

本草案承接第二阶段计划中的凭据与请求契约。比对源为 `ad2f687848f7fe117c27648d3f1e437d25e26b24`，v2 底座为 `c1477b3ad7ad8763c2ba14946abd4c4233d8fa98`。下文区分已知行为、必须满足的约束及第三阶段待验证的候选实现。本文不表示桥接、迁移或共存验收已经完成。

## 已知行为与必须满足的约束

Jolli 保持单账号产品行为。一个稳定 Jolli integration 在原生 `credential` 表中最多保存一条凭据，最多有一个可用身份。仅保证一条记录为 active 不够。兼容旧表是同一逻辑凭据的投影或权威表示，不应形成第二个可独立选择的账号库。其他 integration 保留各自的原生行为。

切换账号必须在同一个原子操作内先删除该 Jolli integration 的旧凭据，再创建新凭据，同时处理兼容期旧凭据和活动指针。不能先创建第二条记录，再激活或稍后删除旧记录。失败时回滚整个切换，提交后才发布账号与缓存变更事件。

遇到同一 Jolli integration 已有两条或更多凭据的脏库，按 Jolli 登出处理。清理该 integration 的全部凭据、对应旧 Jolli 凭据与活动指针，并失效其缓存与长连接。清理完成前不得选择任意一条继续工作，不得触发原生 fallback，也不得删除其他 integration 的凭据。当前原生 `Credential.remove` 会选择剩余记录，因此逐条调用该方法不等于上述原子清理。

旧 CLI/Desktop 会继续修改 `jolli_credential` 和 `jolli_credential_state`。旧刷新使用 `jolli-refresh:<legacyID>` 磁盘锁，v2 原生刷新使用另一把 `credential-refresh:<Credential.ID>` 锁。旧端后续写入、账号切换和登出必须进入共存设计，不能只做一次性导入或进程内事件同步。

请求始终绑定发起时的部署、tenant、账号生命周期和可选组织 scope。`current` 只读且不联网或刷新。缺少可用 tenant 与已经登出分别返回明确状态。凭据桥通过 `@opencode/jolli/credential-error` 的 `JolliSignedOut` 和 `JolliUnavailable` 报告失败。登出清除会话身份。暂时不可用时保留仍有效的身份，群聊离线读取仍需通过原账号和访问权限检查。

处理 401 时绑定实际发送的 token。并发拒绝可以合并刷新，一次调用最多使用同一身份下的不同 token 重试一次。账号改变、登出或凭据换代后，旧请求不能取得新账号的 token，迟到响应不能恢复旧身份。仍有效的 access token 在刷新暂时不可用时继续按旧行为处理。

缓存身份不能直接替换为 subject、access token 或原生 Credential ID。token refresh 保持 `cacheIdentity`，导入时保留旧 `cache_key`。同一身份的凭据仍存在时重新登录可按旧规则复用。无 subject、跨部署或 tenant、登出后重新登录必须换代，身份比较包含规范化部署、tenant 和 subject。

开发覆盖仅接受 `JOLLICODE_JOLLI_TOKEN` 与 `JOLLICODE_JOLLI_BASE_URL`，不新增 `OPENCODE_*` 凭据别名。显式覆盖优先于数据库，只读、不入库、不改活动指针。覆盖 token 被拒绝时不得刷新、删除存储账号或回退到其凭据。Desktop 清理与 shell 子进程隔离继续验收。

## 第三阶段候选实现

优先复用 v2 Credential/integration，不新增永久 Jolli 身份表。OAuth 候选使用原生 access、refresh、expires 和 methodID，版本化 metadata 保存 subject、email、baseUrl、cacheIdentity 及必要的 legacyRowID。旧无 refresh 的长效令牌需要明确映射为可用原生形态，不能伪造刷新能力。刷新省略 baseUrl、refreshToken 或 expiry 的语义逐项保持。具体字段与凭据类型在原生调用链验证后定稿。

兼容期候选以旧表 token 和活动指针为权威，原生 Credential 为受控投影。敏感操作前识别旧端写入并对账，旧活动指针为空不能从原生表恢复登录。旧表暂拟保留一个兼容版本，第三阶段根据支持版本、回退能力和样本确定期限。权威来源及切换时机仍可修订，但不能同时出现两个独立主写源。

候选桥接由全局宿主服务协调。所有新端刷新与旧端使用完全相同的锁协议、目录和 legacy 身份键，锁内重读权威记录。若还需原生锁，固定获取顺序并验证没有绕过或反向等待。旧端未使用相同锁的写入也必须纳入验证，不能把持有刷新锁当作排除了所有切号竞争。

候选采用同一宿主 Database 事务提交旧表、原生凭据、活动选择和必要缓存失效。现有两个服务调用不具备这一原子性，第三阶段须评估最小 Core 接缝，或提出满足同样约束的替代方案。提交后发布 `signed-in`、`signed-out`、`expired` 及对应原生事件。明确提交后通知失败的恢复方式，不能靠先发事件掩盖未提交状态。

metadata 导入须可重复执行并按版本解码，保留稳定缓存身份。中断恢复只从选定权威恢复，不能把残留投影当作重新登录依据。兼容期结束时再确认 v2 主写源切换、旧端停止支持、旧表退出与回退策略，不在第二阶段执行这次切换。

## 原生读写入口的审阅范围

当前原生 `GET /api/credential` 明确返回含 secret value 的 `Credential.Entry`，创建接口也返回该结构。CLI `auth export` 直接导出这份列表。将 Jolli token 写入原生表后，仅保证新 Jolli DTO 不含 token，不能保证 GUI、SDK 或导出拿不到它。

第三阶段必须决定 Jolli 在列表、创建回包与导出中的边界。候选对 Jolli 返回安全摘要或拒绝秘密导出，保留其他 integration 的原生管理契约。是否需要显式管理员导出能力，以及 Protocol、Server、CLI 和生成客户端如何兼容，仍待复核。未作出并实现该决定前，不能声称原生接口已满足 Jolli token 不公开的要求。Jolli DTO、GUI 状态、事件和日志不携带 access 或 refresh token。

审阅所有可达原生变更入口，包括 `credential.create/update/activate/remove`、OAuth 完成、key/external/command 连接、CLI `auth import/switch/logout`、插件连接能力及 Core 内部调用。每条触及 Jolli 的路径都必须遵守原子替换或明确拒绝，不能通过 `activate: false`、自选 ID、导入或原生删除绕过单账号约束。只在自定义 Jolli 登录入口检查不够。具体接缝须第三阶段追踪调用者后确定。

## 验证与阶段交接

第二阶段只交付字段与行为映射、只读兼容和测试规格。第三阶段在隔离数据库及本地认证 fixture 中验证候选方案，并记录实际实现、命令和结果。

- 在同一 Jolli integration 预置两条凭据并显式调用登出。断言两个学生的凭据均清除，旧活动指针为空，期间未激活另一条凭据，其他 integration 保留。另覆盖空库和存量单账号。
- 验证账号切换的删除与创建同事务提交或回滚，原生表任何已提交状态都不超过一条 Jolli 凭据。提交后的事件、旧指针、缓存和两个 Location 的可见状态一致，没有 fallback。
- 用两个独立旧/新进程验证并发与先后刷新、锁等待、刷新期间切号和登出、同 subject 跨部署、迟到响应与旧 token 的 401。不得重复消费 refresh token，也不得把新账号 token 交给旧请求。
- 验证旧端后续写入、旧活动指针为空、同步中断恢复、重复导入和主写源切换。验证无 refresh 的长效令牌，以及刷新省略字段和短暂网络故障。
- 通过真实路由检查列表与创建回包，通过实际 CLI 检查导入和导出。逐项验证原生变更入口的单账号约束及其他 integration 的既有行为。
- 开发覆盖测试在测试 runner 启动后注入占位值并恢复，不依赖被过滤的外层 TOKEN 环境，也不放宽 runner 过滤。

任何候选方案无法通过这些验证时，先修订设计、支持版本或宿主接缝，再进入产品登录与 provider 接线，不把草案写成既成实现。
