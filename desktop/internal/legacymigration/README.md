# 旧版 OpenBrowser 数据迁移设计、离线 SQLite 恢复点

状态：独立后端里程碑。当前实现**已经明确冻结、单独选取的 SQLite DB 文件组的只读抓取、SQLite 原生一致备份/校验和汇总，以及对其私有独立快照进行非破坏、受限元数据规划**。只读规划已经接入原生私有快照目录选择器；独立命令 `desktop/cmd/legacy-snapshot` 提供离线恢复点创建与摘要复核，以及经明确审核选中的候选分组元数据独立 staging 清单。不会发现或访问真实旧用户目录，不进行任何明文/系统密钥解密，不启用任何旧配置或任务。它不是全量无损迁移或原版 UI 验收。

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

## 二、当前实现：精确描述符绑定的离线 SQLite 一致恢复点（独立命令，不接 UI 写入）

```go
receipt, err := legacymigration.BackupOfflineCopyVerified(
    ctx, frozenArtifactDir, privateSnapshotDir, true,
)
// BackupOfflineCopy 仍是报告兼容包装，仅返回 receipt.Report。
```

四个参数必须由可信迁移流程提供**既有、明确、分别选定**的目录和离线确认，而不是任意前端路径。布尔值不能证明旧程序已关闭、来源真实或有全部历史提交。先经授权在旧程序及关联进程完全退出后准备一次独立的 DB-only 静态文件组；不得传实际使用中的旧根、自动发现旧目录或尝试修复源。源目录只能含 `openbrowser-data.db`、可选 WAL/SHM；不接受 rollback journal、其它文件/目录、非普通文件、硬链接、reparse point 或不同文件系统的输入。目标必须是分开的、已经存在且经实际权限验证的私有本地目录。Unix 检查当前所有者、0700 类私有权限和所支持的本地文件系统；Windows 验证本地 ACL-capable 卷和实际 owner/DACL，仅当前用户、SYSTEM、Administrators 可获得权限，并要求正常继承，**不改写现有 ACL**。未知文件系统、共享盘、ACL 无法验证时拒绝。

初始安全后端限制：单次源文件组/任一逻辑 SQLite 文件不超过 **128 MiB**，所有活跃 scratch（包括删除未关闭对象）合计 512 MiB，单次最多 12 个 scratch 对象，进程内一次仅执行一项备份。已有只读 planner 的 8 GiB 文件上限并不扩张此写入恢复上限。超限、取消、异常 WAL 或 schema 停止，原始文件组保留。

处理顺序：

1. 固定选定路径、规范路径、打开的源与目标目录身份；通过根相对直接文件句柄只读抓取原主库、WAL，SHM 只核对哈希。源不进行 SQLite 打开、锁或写操作。每个文件使用初始身份、大小、mtime、实际文件类型和单链接检查；前后重复全文件 SHA-256 与可见目录身份检查。SQLite 只恢复这个经检查的静态副本，不能据此声称真实活库一致。
2. 私有目标内 `O_EXCL` 创建 scratch 句柄，写入数据库内容前即移除名字（Windows 可能在关闭句柄时完成删除）。主库/WAL 描述符独立验哈希；SQLite 不接触任何绝对路径、真实文件名、源文件描述符或 arbitrary SQL。固定 modernc.org/sqlite v1.64.0 官方 `vfs.Register` 只为一次操作注册，逻辑文件名限于 `source.sqlite`、`snapshot.sqlite` 和它们的普通 WAL/journal，禁用 super-journal 和未知路径；所有访问、扩展、截断、同步和逻辑删除在受限私有句柄/VFS 映射上完成。取消和 IO/配额错误不能回退到路径打开。
3. 官方 writable VFS 不提供共享内存；依赖该版本明确支持的独占锁定 WAL（连接在首次读取前设置 `locking_mode=EXCLUSIVE`，一连接）。固定 `wal_checkpoint(PASSIVE)` 要求有物理帧的 WAL 识别并完整 checkpoint 可恢复的提交帧，再通过 `sql.Conn.Raw → NewBackup → Step(128) → Finish` 一致恢复。没有自己解析并拼接 WAL、回退裸主库、解密、执行记录内容或忽略无法恢复的全部帧。
4. 输出仅在私有 VFS 内 `wal_checkpoint(TRUNCATE)`、`journal_mode=DELETE`、`query_only=ON`；执行固定 schema/`integrity_check(1)` 和聚合查询，不读取记录内容到 Go/界面。检查查询前后（关闭连接后）的同一输出描述符哈希、单独主库头和无输出 sidecar。复制最终确切输出到私有目标根相对独占创建的**唯一有名**暂存文件，校验并 flush；源/目标及暂存文件身份、源文件组和输出哈希再次核对。
5. 在固定目标根上 `Root.Link` 原子无覆盖发布 `legacy-sqlite-snapshot.sqlite`；核验实际可见目标是同一暂存 inode/文件身份、字节哈希正确、目录仍是原目标并无 sidecar。仅移除已确认属于本操作的临时链接，绝不 `RemoveAll`、删除替代目录或自动重试；不明确的暂存/发布保留在私有目录。Unix 持有根句柄同步目录；Windows flush 文件但不能证明目录持久化，明确返回已核验可见的 `ErrDurability` 及回执，不假称断电安全。任何已尝试发布但无法确认身份/内容的结果返回 `ErrPublicationUnconfirmed` **且没有回执**。发布后确认不因调用方刚取消而虚报普通失败；需再独立核验，不忽略安全错误。

`SnapshotReceipt` 只含 `Report` 聚合、固定源文件组 SHA-256、已发布快照 SHA-256 与字节数。摘要不是来源证明、签名或用户批准。随后独立调用既有 `PlanFromSnapshot`，其精确只读 VFS 绑定同一 `SourceSHA256` 并生成只读计划摘要；独立命令使用 `PlanFromSnapshotMatchingDigest`，在 SQLite 查询前比较固定描述符上的预期 SHA-256。无 `Apply`。现有 SQLite 备份文件包含敏感原始记录（包括 opaque/encrypted 及可能的明文旧记录），**本包不另外加密**，仅保留在已核验的私有目录，不分享、上传、输出原始路径/内容或用于解密/登录。老旧凭据系统、其它文件域、实际浏览器数据不在这个恢复点范围内。

**主程序内创建恢复点仍明确阻塞：** 该版本 `vfs.Register` 自带的 SQLite 临时文件机制使用内部内存，不能由此 VFS 强制总进程 RAM 上限。已限制输入/文件/并行/SQL/parser/cache，仅固定恢复和检查操作，不运行任意 SQL、VACUUM、排序导入或执行配置。但这不是恶意数据库或空间/断电情形的进程资源保证。接入真正 native picker 前须验证受限的独立 worker 和完整 Native Windows/macOS 行为（包括 delete-pending scratch、真实 ACL、目录 flush/恢复）；UI 必须再次明示冻结 DB-only 副本及敏感本地保存，生成私有新 checkout ID，只输出已验证报告/计划摘要，异常/无回执不自动重新执行。不暴露该写入 API 给渲染器，不允许解密、应用、导入真实凭据、覆盖或删除原源。可信本地操作员可使用独立命令 [legacy-snapshot](../../cmd/legacy-snapshot/README.md)，在程序外明确提供冻结副本及目标目录，输出摘要及聚合计数并进行独立的只读验证；它仍不提供硬资源沙箱或真实用户数据全量迁移。

合成 WAL/SHM 验证仍通过 SQLite 原生 NewRestore 验证提交行、opaque BLOB 字节、文件组不变；新增精确快照与计划哈希、源/目标路径替换、硬链接、超限、VFS 未知逻辑名称/写入上限、无覆盖、已知同步错误、发布后篡改和取消测试。Windows 原生测试需要实际 CI，交叉编译不能代替验证。

## 三、私有快照元数据 dry-run（庞大迁移计划仍不允许直接 Apply）

```go
plan, err := legacymigration.PlanFromSnapshot(
    ctx, privateSnapshotDir, true, // 可信流程明确选择已验证恢复点
)
```

- 输入只允许现有私有目录中的固定 `legacy-sqlite-snapshot.sqlite` 文件。调用方须独立确认它是选定的离线备份结果或经验证的私有副本；文件名、布尔值、哈希都不是来源认证或授权。对 Unix 目录所有者/模式及本地文件系统、Windows 实际 ACL 与所有者、普通单链接文件和原始/规范路径目录身份重复核验，无 -wal/-shm/-journal 且 DB header/journal_mode 为 DELETE；首先通过已固定目录根打开一个只读文件描述符，限定 8 GiB；同一字节流生成全文件 SHA-256 与 64 KiB 分块 SHA-256 索引（至多 4 MiB）。已固定 pure-Go SQLite 驱动的官方只读 VFS 只接收单个虚拟文件名，任何页读取仅从持有的描述符取得与冻结分块摘要完全一致的字节，单分块缓存 64 KiB；不再按绝对路径重开 SQLite 或复制明文数据库到额外落盘文件。SQLite `mode=ro`、`query_only=ON`，在同一只读事务检查完整性、统计和映射。捕获后和查询完成后核对可见目录/文件身份、大小、全哈希及无 sidecar；任何读块不匹配立即拒绝，即使外部进程随后恢复原始文件。实际 VFS 不承认任何其它路径或 WAL/journal 文件；最终按顺序关闭事务、连接、VFS 和已持有描述符。只读逻辑冻结不能证明未知来源或抵御同用户权限的所有恶意行为，但确保交给规划 SQLite 的字节与计划源摘要来自同一 verified byte view。无源、目标、应用数据、暂存明文或计划文件写入。不解析任何真实用户目录，不能将此 API 暴露为前端任意路径绑定。
- 使用旧实际 schema 的字段、类型、主键结构及 rowid 能力核验；缺表、错 schema、缺失主键、未知生成列/rowid 别名等异常立即停止。普通额外列/表、视图、触发器和虚拟/影子表按数目提请复核，仅留在完整快照中，不复制或执行。在最多 10,000 个 group 和 profile（合计各表映射最多 30,000 条）的边界内，全量对账；超限失败而非截断。
- `MigrationPlan` 只返回 schema、`SourceSHA256`、`SourceBytes`、确定性 `PlanSHA256`、源聚合 Report/Summary、分组/环境的 source rowid（十进制字符串，仅在此原快照有效）、满足验证的旧 ID 与名称、环境显示序号及 group 关联提示、回收状态、payload 分类与问题码、已归档扩展 ID/关联行。没有新 profile ID、KernelDigest、候选目录、口令、自由错误字符串或任意路径。不能从超长非法 ID/name 推断身份，不返回原始异常字段；对明显 URL、绝对/上级路径、常见登录式邮箱/含认证 URL、显式 token/password 等机密赋值及可识别常见密钥/JWT 样式的显示名称（含 opaque/blocked/recycled 行）隐藏原字符串并标记 InvalidName；普通中英文名称、相对分组显示、标点和合理 emoji 保留。这是有限的显式格式检查，不是全面个人信息/密钥检测；名称与关联 ID 仍只供授权私有查阅。仍保留相应行的稳定 rowid 和阻塞原因，完整原始记录在快照。
- OBS1/OBE1 只做 opaque 头分类，不解密；这些行的 SQL 名称/ID、分组绑定只作待核验元数据提示，不能成为可应用候选。无头对象仅在单行 8 MiB 上限内，用 SQLite JSON 标量函数按固定允许字段提取 id/name/groupId/trashed/engine/engineVersion（group 和 extension 的允许字段更少）。JSON 解析中间值限制在 SQLite 内存，payload 原文、cookies、账户、proxy、指纹、其它未知设置或文件路径都不进入 Go 结果。重复顶层键、未知/损坏/超限 payload、旧 decode quarantine、ID 或元数据冲突明确提示；身份不匹配不提供 family/tag 提示。旧数字 group ID 只在其精确字符串确实对应分组记录时作为关联，不猜测按名称匹配。大小写碰撞、缺失/被阻塞分组、未知回收状态均阻塞；回收窗口保留为 archive-only，不伪造当前 preview 的回收功能。
- family 只在匹配身份的明文对象确实声明 chromium/firefox 时标记为**原版提示**。未知、缺失的 family 不按默认 chromium 推断；不从浏览器名字推断（旧 sanitizer 的 browser 字段并非可信引擎种类）。旧 latest/空版本请求明确未锁定；有合法版本文本也仅为 unverified label，不自动选最新/推断安装版本或构造摘要。不同家族的数据不可混用；所有记录的浏览器文件数据和新版兼容性仍未检查。扩展/关联只归档，对缺失 profile/extension 等悬空引用明确计数。
- 三种 disposition：`metadata_candidate` 仅表明允许的元数据初步满足条件（不是可启动、已迁移或统计上完成）；`blocked` 需后续明确解锁/修复/映射；`archive_only` 保留原始快照但不拟自动应用。Summary 复核所有组、环境（活动/回收/未知状态）、加密头分类、扩展和关联计数，任何不一致均拒绝返回。
- 计划保持 `ApplyAllowed=false`、`RequiresUserApproval=true` 和 `RequiresExplicitKernelMappings=true`。 `VerifyDigest()` 只做完整性校验，不证明用户批准。未来提供实际转换时应重新验证原快照 hash、完全一致的计划及单独记录的用户批准 hash；为每个候选建立显式旧 ID→新 ID 和分组关联对照，逐项选择已安装、已核验、同 family 的具体版本及不可变 archive SHA-256，另行验证并备份文件数据/凭据库/其它文件域。不同 family/版本不兼容、未解锁/未解决记录必须保留原档并阻止无损迁移完成标记。仅当用户明示批准最终 dry-run 及映射后的方案、存在可恢复完整备份时，方可在新独立目标实现后续事务。当前整个迁移计划仍**不可 Apply**；原生快照目录选择器仅绑定只读 planner，也不输出迁移计划文件。独立命令可另外输出不激活、不属于真实 profile store 的候选分组 staging 清单；只有另行核验并明确确认后的分组名称、单个活跃候选的新空环境元数据，才可通过各自独立的原生审核应用入口添加到 Go 预览 store。计划可能含用户自己设置的名称和关联 ID，应仅在授权的私有后端流程中使用，不上传/分享/产生日志。

## 追加：候选分组元数据的显式、独立 staging

`StageGroupMetadata` 仅在可信本地操作员明确确认“仅选定分组元数据”时使用。通过同一个冻结源描述符重新生成完整计划，匹配独立持有的快照 SHA-256 和审核的 PlanSHA256；逐项要求用户明确选择的精确旧 ID 对应无阻塞纯 JSON 候选分组。对每个所选组转换出 source row、旧 ID、名称及基于准确源身份的确定性新 ID。未知、重复、opaque、大小写冲突等阻塞项拒绝整个请求；没有自动全选或跳过。原快照完整保留全部字段；导入新的 profile store、环境/浏览器数据、分组其他字段及跨文件关系均不在此次 staging 范围，不能据此宣称无损迁移。

仅向既有、独立、空私有目标根发布固定名 `legacy-group-metadata-stage-v1.json`。该类型化清单不是 profiledb 文件，`ApplyAllowed=false`，同一精确源/审核计划/选取集合内容一致，重复操作必须再次验证源及既有清单而不改写其字节；不同已存在清单、非独立目录、不相关文件或身份/私有权限不能证明时拒绝。发布前再次验证源哈希，暂存文件 flush/精确哈希及身份，无覆盖链接发布、删除前已核验的暂存链接、复核可见产物单链接与完整内容，Windows 目录持久性警告与未确认发布状态明确报告。原始快照、活动 preview 和未选文件不写入、不删除。清单虽未包含凭据，但名称可能是个人数据，只应保留在本地私有目录。CLI 回执仅有摘要、计数和字节数；见 [操作命令说明](../../cmd/legacy-snapshot/README.md)。

### 原生审核后，仅应用所选分组名称

主程序保留一次成功原生选择的私有快照目录和精确源/计划摘要（10 分钟，路径仅在可信后端）。另一个原生目录选择器选取独立分组清单根；固定私有描述符读取至多 16 MiB 清单，在原始快照的精确冻结视图重算计划，把清单旧 ID 仅当选择器，从实际候选记录重新生成 canonical JSON，并逐字节比较全部字段与摘要。不信任清单中的名称、目标 ID、自报源/计划摘要、重复键或其他额外字段。返回当前审核的明确组 rowid、旧 ID、目标 ID、名称、计数及源/计划/清单摘要，不返回路径或凭据。原生审核创建最多 5 分钟且不超过快照期限的一次性随机票据；更换快照/清单、取消、超时、重启或应用消费后旧票据无效。

用户必须针对显示的具体清单再次明确确认“仅添加分组名称”。应用只接收该票据、已审核清单摘要与确认布尔；不接受前端任意路径、JSON、名字/ID。随后再次核验原快照和清单，同票据中全部字段一致后在既有 profile store 业务锁、独占 store 锁和单次原子提交下**仅新增所选分组名称与确定性 ID**；持久回执与所有新分组同一快照发布。任何 ID（包含旧回执保留、现有 profile/数据目录/候选代）、规范化同名、缺少审核或身份冲突拒绝全部选组；已有恰好相同名称/ID但无证明回执，也不推断成已应用。先前有匹配回执的相同清单只检查并报告现存未变/已修改/已删除，不重新导入、恢复、覆盖、合并或修改任何现有组、环境或浏览器文件。发布后证明失败无成功回执；已确证可见但目录持久性不明（包括 Windows 新添加时无可移植目录 fsync）则返回明确警告，禁止盲目重试。历史回执只读重放不验证过往掉电持久性。

只读 plan 和 inert staging 清单的 `ApplyAllowed=false` 保持不变，不能直接加载/执行清单为真实 store。仅分组名称的原生授权添加不是全量迁移；分组下窗口、代理、凭据、cookie、其他字段、旧浏览器配置和实际目录均未导入。历史回执不保存已删除组的明文名称，但其本地摘要和 ID 不等同匿名或签名。原始快照、原旧版、清单仍保留且不修改。测试使用合成数据，另需 native 平台实测实际 ACL 与异常发布边界。

### 仅单个已审核 active 窗口记录：添加全新空预览环境

单条环境名称/目标绑定迁移是独立、受限的原生授权操作，**不是**旧浏览器环境数据迁移。用户先通过已有原生目录选择器审核完整冻结快照计划。在当前源/计划 SHA 下明确选中一个 sourceRow + legacyId，后端对原描述符复算完整只读计划、校验精确活跃候选（metadata_candidate、plaintext_object、family 明确、组关系无阻塞），仅允许既有“实际兼容性未验证、其它字段只归档、版本请求未指定/latest/未核验标签”的非阻塞 issue。旧版本或 latest 都不自动映射到目标安装代，未知/损坏/加密未解锁/归档/冲突候选不允许此操作。不会读取过任何旧 profile 目录、解锁 keyring、输出原始 payload、访问旧路径或导入 Cookie/凭据/历史/代理/浏览器设置/标识、UA 或自定义指纹。

- 用户明确选择旧名称或新名称、一个既有预览分组及当前 revision（或明确未分组，不自动匹配旧组名/旧ID），以及本机已安装且当前完整验真的 archive SHA-256、版本标签和匹配浏览器 family；beta 或无法确认正式版必须明确接受。后端会再次核验精确安装代的 manifest、实际完整树 SHA-256、tag/平台/family/归档摘要/发行状态，拒绝不明确或正在安装/发布未确认的同代。Review 不申请下载、不安装、不启动浏览器，也不自行创建 preview store 或 kernel cache；需由普通本地预览 inventory 已打开所需服务。
- Review 返回原精确候选信息和新映射、审核 SHA-256 与一次性短票据（最多五分钟且不晚于源计划到期）。用户必须明确确认仅创建新空环境且上述旧内容不迁移；Apply 不接受任意路径、JSON、源 profile 内容或启动参数，只接收票据、审核摘要与明确确认。旧票据取消、超时、换源/其它审核或调用应用后无效。
- 应用时重新冻结原描述符、再算计划并比对源/行/ID，持有该源描述符直到验证新目标和精确内核结束，再复核源内容；之后原子写入的是已经验证的冻结元数据，不读取变动后的新内容。先后复验 exact ref 安装任务/阻塞，最终短 metadata 提交期间持任务 registry 锁（不持该锁做耗时完整树哈希或下载）。组合应用内业务锁与 profile store 锁，检查目标组 revision、全局 active 及 archived 同名规范冲突和历史来源，独占随机新 DataDirID 创建空私有目录，仅原子提交新 profile 的名称/明确组/精确安装代和来源回执。不写旧库或旧浏览器目录，不激活 profile 或自动运行任何内核。此过程不是跨不同文件系统的全局原子事务，不能声称防同权限外部进程在最后验证后的一切篡改；保存的 pin 后续真正启动时仍须独立验证。
- 由于旧快照不含可信稳定旧安装 namespace，使用 domain-separated SHA-256 的旧 ASCII ID 小写值作为保守的**本地来源去重键**：同旧 ID 即使跨冻结快照、大小写变体也不能再次生成 profile。可能拒绝不同旧安装中本来独立而同旧 ID 的记录，以避免错误重复导入；不会凭名称或路径猜测不同来源是同一身份。持久回执与新 profile 同一原子 metadata 文件发布，保留已实际导入源 SHA、计划 SHA、行及新 profile/data ID 等证明，不额外保留旧名称/旧ID明文。独立的只读历史检查从当前已核验原候选查阅原持久回执，不需要历史安装代仍存在、不出票据，不写任何 profile。若同旧 ID 之前已导入，报告原实际源摘要/行、是否同一源及当前目标未变/修改/归档/缺失，只读、不覆盖、合并、恢复或再创建。Windows 新可见 metadata 但目录持久性无法证明时明确警告；发布状态无法确认不伪造成功回执，不盲目重试。
- 初次引入可选 profileImports 回执字段后旧预览严格 reader 会安全拒绝带新字段的状态；要回退须另保留预览数据的离线独立备份。原始快照、旧应用和未选记录仍完整留存。单条新空 profile 添加仅是 Go 预览元数据迁移切片，完整旧数据/系统凭据/真正浏览器文件兼容性及原用户环境仍未验收。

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
