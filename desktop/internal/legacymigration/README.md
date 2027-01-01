# 旧版 OpenBrowser 数据迁移设计、离线 SQLite 恢复点

状态：独立后端里程碑。当前实现**已经明确冻结、单独选取的 SQLite DB 文件组的只读抓取、SQLite 原生一致备份/校验和汇总，以及对其私有独立快照进行非破坏、受限元数据规划**。未接入应用入口，不会发现或访问真实旧用户目录，不进行任何明文/系统密钥解密，不启用任何旧配置或任务。它不是全量无损迁移或原版 UI 验收。

## 一、真实旧版数据边界

以原有稳定分支 229d6b4 为审计基线。一个用户的数据并不只在一个 SQLite 文件中。

| 数据域 | 现有实现/数据文件 | 迁移约束 |
|---|---|---|
| 环境、回收站、组、扩展元信息和关联 | `Browserapp/automation/profile-store-sqlite.js`；默认 `openbrowser-data.db`，WAL/SHM；tables: profiles, groups, extensions, extension_assignments, meta, profile_decode_failures, record_decode_failures | 必须先一致快照；保留隔离失败记录、分组绑定、已删除/回收站状态、原始 ID，不能只导出当前可读活动记录。meta 与行数据都可能有隐私。 |
| 更旧的引擎 JSON | `engine/state-storage.js`、`engine/init.js`；`openbrowser-engine.json`、.bak、.migrated-*.bak | 判断权威源，不可将旧 JSON 自动覆盖既存 DB；无主库却有 WAL/SHM、损坏主库均停；保留恢复候选及日志。 |
| 默认工作台元数据 | `rebuild/local-store.js`；`rebuild-local.json`，preferences-0/1.enc 双槽 | v1 与 v2 分区同时考虑，主索引中 slot/id 必须与加密偏好副文件一致；不能把独立文件拼成不一致的跨事务状态。保留分组、标签、模板、设置、活动和已读等关联。 |
| 独立账户、代理及文件交换 | `automation/account-store.js`（platform-accounts.enc）、proxy-store.js（proxy-library.json）、transfer-store.js（window-transfers.enc） | 原始机密不进导出日志/界面；账户和环境关联事务/补偿日志需要一起核验，无法读取的记录不能悄悄删除。 |
| 本地数据目录 | `engine.js` 默认 browser-profiles-v2，可能由设置指向用户自选绝对目录；每 profile ID 隔离 | 必须由原宿主记录可信根和家族。浏览器完全关闭后在用户指定的私有备份介质上备份；禁止跟随不可信链接或将 Chromium/Firefox 数据混用。原版目录不移动、不覆盖、不删除。 |
| 独立设置、任务、附件等 | `automation/index.js`、`rebuild/agent-state-store.js`、`rebuild/agent-files.js` 及其索引/上一槽/records | 仅档案化。不能借迁移自动执行旧脚本、恢复外部连接、启用旧任务、认证或网络监听。索引与记录文件仍需一致性核验。 |
| 旧版主动导出 JSON | `rebuild/routes/transfer.js`，format=openbrowser-profiles/version=1 | 已有 `desktop/internal/profiles` 的显式加密档案导入；仅含主动选择的活动环境等导出内容，不能代替全量数据库、目录、凭据及关联迁移。 |

**认证和密钥边界：** `Browserapp/credential-crypto.js` 定义 OBS1（原 Electron safeStorage，受当前操作系统、原账户及系统凭据库约束）、OBE1（原 AES-GCM 封装，依赖正确已有密钥及版本兼容）、历史无头数据三类。当前代码只在 SQLite 内部按前四字节**计数**。两个头不证明能解密、数据有效或密钥已迁移。无头也不代表已知明文 JSON，可能损坏或为未知格式。不得新生密钥去尝试解锁现有资料、猜测口令、将原密钥或原记录传给前端，也不把读取失败当作删除或空数据授权。后续需要授权的原宿主/同系统账号使用既有安全解锁机制，准备最小化、持久化加密的迁移交换档，才能考虑转换。未解锁或异常的记录只留原备份、报告聚合阻塞；不执行配置。迁移介质和系统密钥备份要分开、由用户掌握。

## 二、当前实现：原生 SQLite 一致恢复点

后端 API：

```go
report, err := legacymigration.BackupOfflineCopy(
    ctx, frozenArtifactDir, privateSnapshotDir, true,
)
```

四个参数是可信迁移流程提供的**既有**明确目录和离线确认，不是任意前端绑定。离线布尔值只是确认先决条件，不能检测或证明旧程序已经关闭。选择旧程序及所有相关进程均退出后由授权备份流程创建的一次静态文件组；不要将任何实际 live root 路径传进来。源目录必须只有 `openbrowser-data.db`、可选 `-wal`、`-shm`；有 `-journal`、额外文件/目录、缺主库或非普通文件则拒绝。只支持当前普通 legacy tables；更早/其它 layout 须另行设计。源和目标不能重叠，目标为私有空闲本地目录（Unix 0700，无共享权限；Windows 须由调用方保证 per-user ACL）；不要使用网络共享盘。

处理顺序：

1. 限定源的路径、文件类型、布局和 8 GiB 文件组上限；只打开普通文件数据（源不使用 SQLite 连接，也不会创建、改写 WAL/SHM 或 SQLite 锁）。
2. 在私有目标内的新临时目录中复制同一冻结主库和 WAL，SHM 只检查身份/哈希不复制（SQLite 负责重建临时 WAL 索引）。此操作只是原生恢复 API 的暂存输入，**不是把裸主库文件当备份**。每个读操作按初始大小限定并检查身份和 mtime，复制后与最终发布前重复 SHA-256 验证整个源文件组；仍须依赖独立冻结保证，无法抵御恶意改写又回滚的并发进程。验证 WAL 的基本格式和大小；暂存 WAL 若有物理帧，要求 SQLite `wal_checkpoint(PASSIVE)` 识别并完整 checkpoint 可恢复的提交帧，拒绝无法恢复任何提交帧的可疑文件。SQLite 正常忽略陈旧或未提交帧；不能证明源损坏前的所有历史提交都还存在，部分截断 WAL 保守拒绝，保留全部原件供单独修复。
3. 通过 pure-Go SQLite 驱动真实支持的 `sql.Conn.Raw → NewBackup → Step(128) → Finish` 复制暂存 SQLite 数据库到受控临时输出。不是文件拼接、忽略 WAL 的 URI 或删除原 WAL。
4. 仅在输出上执行 SQLite `wal_checkpoint(TRUNCATE)`、`journal_mode=DELETE`，关闭后要求没有 WAL/journal/SHM。核验实际为普通 legacy tables，必要字段存在，执行 SQLite `integrity_check(1)`，最后用固定查询读取聚合行数及加密头计数。不输出 ID、名称、字段、路径、凭据、配置、自由错误串或原始记录内容。
5. 输出文件同步；在同一私有目录使用硬链接原子发布固定 `legacy-sqlite-snapshot.sqlite`，已有目标不覆盖。Unix 同步目录；Windows 文件句柄已同步，目录断电一致性未进行真机验证。错误只返回受控类型；发布后同步失败返回 `ErrDurability`，必须核对结果而不是盲重试。临时目录在正常返回/错误时删除；突然终止可能留下私有暂存文件，单独处置不得触及正式原件。

**安全说明：** 备份是本地私有、包含原样数据库数据的恢复点，可能包含历史未加密记录、原有加密数据、数据库内未清理页及敏感元数据。它不是安全的传送文件，不应上传、分享、作为附件、进入日志或返回给前端。实际迁移前必须明确选择合适本地加密介质/经过授权的备份加密方案；当前 helper 不另行解密或重写任何记录。即使聚合报表正常，也不能宣称完成用户数据迁移。

## 三、私有快照元数据 dry-run（已实现；没有 Apply）

```go
plan, err := legacymigration.PlanFromSnapshot(
    ctx, privateSnapshotDir, true, // 可信流程明确选择已验证恢复点
)
```

- 输入只允许现有私有目录中的固定 `legacy-sqlite-snapshot.sqlite` 文件。调用方须独立确认它是选定的离线备份结果或经验证的私有副本；文件名、布尔值、哈希都不是来源认证或授权。文件普通、Unix 私有模式、无 -wal/-shm/-journal 且 DB header/journal_mode 为 DELETE；首先通过已固定目录根打开一个只读文件描述符，限定 8 GiB；同一字节流生成全文件 SHA-256 与 64 KiB 分块 SHA-256 索引（至多 4 MiB）。已固定 pure-Go SQLite 驱动的官方只读 VFS 只接收单个虚拟文件名，任何页读取仅从持有的描述符取得与冻结分块摘要完全一致的字节，单分块缓存 64 KiB；不再按绝对路径重开 SQLite 或复制明文数据库到额外落盘文件。SQLite `mode=ro`、`query_only=ON`，在同一只读事务检查完整性、统计和映射。捕获后和查询完成后核对可见目录/文件身份、大小、全哈希及无 sidecar；任何读块不匹配立即拒绝，即使外部进程随后恢复原始文件。实际 VFS 不承认任何其它路径或 WAL/journal 文件；最终按顺序关闭事务、连接、VFS 和已持有描述符。只读逻辑冻结不能证明未知来源或抵御同用户权限的所有恶意行为，但确保交给规划 SQLite 的字节与计划源摘要来自同一 verified byte view。无源、目标、应用数据、暂存明文或计划文件写入。不解析任何真实用户目录，不能将此 API 暴露为前端任意路径绑定。
- 使用旧实际 schema 的字段、类型、主键结构及 rowid 能力核验；缺表、错 schema、缺失主键、未知生成列/rowid 别名等异常立即停止。普通额外列/表、视图、触发器和虚拟/影子表按数目提请复核，仅留在完整快照中，不复制或执行。在最多 10,000 个 group 和 profile（合计各表映射最多 30,000 条）的边界内，全量对账；超限失败而非截断。
- `MigrationPlan` 只返回 schema、`SourceSHA256`、`SourceBytes`、确定性 `PlanSHA256`、源聚合 Report/Summary、分组/环境的 source rowid（十进制字符串，仅在此原快照有效）、满足验证的旧 ID 与名称、环境显示序号及 group 关联提示、回收状态、payload 分类与问题码、已归档扩展 ID/关联行。没有新 profile ID、KernelDigest、候选目录、口令、自由错误字符串或任意路径。不能从超长非法 ID/name 推断身份，不返回原始异常字段；对明显 URL、绝对/上级路径、常见登录式邮箱/含认证 URL、显式 token/password 等机密赋值及可识别常见密钥/JWT 样式的显示名称（含 opaque/blocked/recycled 行）隐藏原字符串并标记 InvalidName；普通中英文名称、相对分组显示、标点和合理 emoji 保留。这是有限的显式格式检查，不是全面个人信息/密钥检测；名称与关联 ID 仍只供授权私有查阅。仍保留相应行的稳定 rowid 和阻塞原因，完整原始记录在快照。
- OBS1/OBE1 只做 opaque 头分类，不解密；这些行的 SQL 名称/ID、分组绑定只作待核验元数据提示，不能成为可应用候选。无头对象仅在单行 8 MiB 上限内，用 SQLite JSON 标量函数按固定允许字段提取 id/name/groupId/trashed/engine/engineVersion（group 和 extension 的允许字段更少）。JSON 解析中间值限制在 SQLite 内存，payload 原文、cookies、账户、proxy、指纹、其它未知设置或文件路径都不进入 Go 结果。重复顶层键、未知/损坏/超限 payload、旧 decode quarantine、ID 或元数据冲突明确提示；身份不匹配不提供 family/tag 提示。旧数字 group ID 只在其精确字符串确实对应分组记录时作为关联，不猜测按名称匹配。大小写碰撞、缺失/被阻塞分组、未知回收状态均阻塞；回收窗口保留为 archive-only，不伪造当前 preview 的回收功能。
- family 只在匹配身份的明文对象确实声明 chromium/firefox 时标记为**原版提示**。未知、缺失的 family 不按默认 chromium 推断；不从浏览器名字推断（旧 sanitizer 的 browser 字段并非可信引擎种类）。旧 latest/空版本请求明确未锁定；有合法版本文本也仅为 unverified label，不自动选最新/推断安装版本或构造摘要。不同家族的数据不可混用；所有记录的浏览器文件数据和新版兼容性仍未检查。扩展/关联只归档，对缺失 profile/extension 等悬空引用明确计数。
- 三种 disposition：`metadata_candidate` 仅表明允许的元数据初步满足条件（不是可启动、已迁移或统计上完成）；`blocked` 需后续明确解锁/修复/映射；`archive_only` 保留原始快照但不拟自动应用。Summary 复核所有组、环境（活动/回收/未知状态）、加密头分类、扩展和关联计数，任何不一致均拒绝返回。
- 计划保持 `ApplyAllowed=false`、`RequiresUserApproval=true` 和 `RequiresExplicitKernelMappings=true`。 `VerifyDigest()` 只做完整性校验，不证明用户批准。未来提供实际转换时应重新验证原快照 hash、完全一致的计划及单独记录的用户批准 hash；为每个候选建立显式旧 ID→新 ID 和分组关联对照，逐项选择已安装、已核验、同 family 的具体版本及不可变 archive SHA-256，另行验证并备份文件数据/凭据库/其它文件域。不同 family/版本不兼容、未解锁/未解决记录必须保留原档并阻止无损迁移完成标记。仅当用户明示批准最终 dry-run 及映射后的方案、存在可恢复完整备份时，方可在新独立目标实现后续事务。当前**未实现任何 Apply 或 UI 绑定**，也不输出迁移计划文件。计划可能含用户自己设置的名称和关联 ID，应仅在授权的私有后端流程中使用，不上传/分享/产生日志。

## 四、将来完整迁移步骤及停止条件

1. **冻结与源选择**：用户明确执行迁移。记录旧版本/架构、平台、可信根、权威存储类型、干净关闭原应用、浏览器与监听服务。只在原应用仍可恢复的情况下制作一次独立快照。禁止从不确定的运行中根组合多文件。检测到待恢复日志、缺文件/键、源变化时中止。
2. **多文件一致恢复点**：先 SQLite 一致恢复点和原始文件组；同一次冻结备份明确选中的相关 JSON/加密分区/附件索引/浏览器目录及其元数据。建立本地加密 manifest（文件大小、哈希、原 schema、域及跨引用，不含明文机密），独立验证恢复；原版始终可用。当前已实施 SQLite 恢复点及只读受限元数据规划，完整跨文件事务尚未实现。
3. **解锁/版本化转换**：旧版在用户授权及正当密钥库可用时显式导出必要数据；转换器按 legacy schema 版本进行映射、稳定 ID/关联表、状态修订、回收站状态及故障记录逐项对账。新内核版本与原家族的兼容性另行验证；曾保存的旧配置仅归档不执行，不能把不受支持字段假称支持。解密不可用、未知版本或冲突未解决时留旧档案、阻止新库发布。
4. **新库 staging**：在独立新根中执行一项事务，不向已经使用的 preview metadata 写入/覆盖。新旧浏览器目录分开，按当前验证的家族和安装代绑定；版本不得默选最新；有身份关联/兼容数据无法验证时暂停并明确差异。验证数据库完整性、计数、唯一性、关系和保留档案，确认跨文件映射，不暴露记录内容。
5. **演练与用户确认**：先用合成 fixture 验证备份、恢复、WAL、锁/崩溃/空间不足/错误密钥/旧版本/路径安全、跨平台行为。再用经用户明确授权的本地副本完成真实旧宿主重新打开、必要页面和原业务回归；机器环境允许的范围分别报告。恢复点可读不代表新架构可读。不得以删除旧配置或禁用失败检查换取通过。
6. **切换与恢复**：在用户确认有效恢复方案后，才选择切换正式入口和新数据根。原目录、旧安装包及已验证加密备份保留；任何回滚均恢复至新独立目标，不能在未经另行确认时覆盖在用的用户目录。并发启动、任务和外部连接不随迁移自动恢复。

验收分层：SQLite 单域一致备份/恢复已验证；原始密钥库、用户全量数据、跨文件恢复、Windows/macOS 真机、大数据盘/故障断电及真实 UI/浏览器迁移均尚未验收。

## 五、依赖与测试

固定 `modernc.org/sqlite v1.64.0`（Go 1.26，官方 GitLab tag 6a88625bbbb68b6e93f486ee2a6b04e00126e683），官方 proxy.golang.org / sum.golang.org 校验：module h1:xCoLcRc2g33gLkmaRrcsJLitr4TRMQGGb3H4HYs3mbM=、go.mod h1:Jzjh1mt4s0HuQ0KvtB1LIuHiGRmU2D5pgj8dUhW7/SE=。原生纯 Go，不需要 Node、Python、sqlite3 CLI 或第三方动态 SQLite 库。驱动 BSD-3-Clause、SQLite 公有领域、随模块所含 sqlite-vec 为 MIT，原 license 见 licenses/；正式发行时须将所有二进制依赖适用声明汇编入发布材料。间接依赖只升级此驱动强制要求的 golang.org/x/sys 与 github.com/mattn/go-isatty，未广泛更新其它项目依赖。

`go test -race -count=3 ./internal/legacymigration`、`CGO_ENABLED=0 go test ./internal/legacymigration`。schema fixture 摘自旧项目实际 _createSchema，不含用户资料。WAL fixture 主库明确只有一条记录；真实 SQLite 提交其余两条及关联表数据到 WAL，再模拟离线文件组。备份后通过真实 SQLite NewRestore/Step/Finish 恢复到独立测试库，聚合对账和合成 opaque BLOB 字节相等；验证源文件不变、输出无需 sidecar、无 SHM 仍可恢复、拒绝源变化/异常 WAL/rollback journal/未知数据库/非私有目标。不同平台交叉编译成功不代替真实运行。

规划夹具包含真旧 schema、明文/opaque OBS1/OBE1 且无真实凭据，覆盖聚合对账、大小写碰撞、重复 JSON key、悬空关系、整数旧 group、缺失/不支持 family/version、回收状态、异常 schema/副文件、超限与取消、计划 checksum 确定性，以及源快照完整不变。假机密 sentinel 不出现在计划中。

新增对抗验证覆盖：绝对路径替换持续存在时拒绝；替代 SQLite 目录在查询边界换入、随后恢复时仍返回原持有文件的 SHA/rows；同 inode/size/mtime 原地改写后恢复仍因读块不匹配拒绝；跨 64 KiB 分块准确读取和变更块不返回；并发 VFS 隔离、取消后再次打开成功、敏感显示名隐藏且普通标签保留。
