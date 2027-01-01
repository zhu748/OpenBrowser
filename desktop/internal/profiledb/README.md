# 新架构独立预览环境存储
`profiledb` 是 Go 原生的独立预览数据层（Linux 目录出生时间探测复用项目已有的 golang.org/x/sys）。仅存储明确创建的本地测试环境名称、分组、浏览器类型、用户明确选择的版本及已核验安装代的 SHA-256 摘要，以及随机 ID 和版本修订号。没有旧数据解密、用户凭据、代理、运行时注入或内核下载逻辑。

## 后端契约

- `Open(dir)`：只允许可信本地应用指定的已存在可信父目录下的绝对独立目录；持有父目录、存储根、浏览器数据根的真实目录句柄与 OS 独占锁，退出调用 `Close()`。未知非空目录拒绝初始化；旧版数据库不读取。目录定位不得由前端任意传入。主文件不完整或已经存在的数据库丢失锁文件时不能静默创建新库/新锁。首次目录创建后先同步父目录；失败时不提前创建元数据。
- 分组：`CreateGroup(name)`、`GetGroup(id)`、`ListGroups()`、`UpdateGroup(id, expectedRevision, name)`、`DeleteGroup(id, expectedRevision)`。不删除仍被引用的分组。
- 窗口：`CreateProfile(ProfileDraft{Name, GroupID, Family, Version, KernelDigest})`、`GetProfile(id)`、`ListProfiles()`、`UpdateProfile(id, expectedRevision, draft)`、`DeleteProfile(id, expectedRevision)`。GroupID 为空即未分组；必须指定 Chromium/Firefox、明确版本标签和安装代的归档 SHA-256（恰好 64 个小写十六进制字符）。三者作为同一窗口记录的一次原子提交，不能单独覆盖或自动重选；同标签的不同摘要也必须通过明确的 COW 代切换与 revision 校验产生，UpdateProfile 只允许修改名称和分组。字段仅持久化用户明确选择，不代表已下载、已验证或兼容。调用方必须从可信已安装发行代中核验对应关系，不能接受前端任意提交的摘要。
- 每条记录初始 revision=1；真实更新递增，内容相同保持 revision 和磁盘内容不变，写入必须携带前次读取的修订号。冲突返回 `ErrStale`。直接删除 profile 仅删除元数据，保留实际数据目录和已退役 ID。不同浏览器系列不允许在同一个数据目录上改类型。
- `DataRoot()` 提供 Supervisor 所需的受控根目录；`PrepareDataDir(id, revision)` 确认目录仍在且与本次打开/独占 mkdir 时记录的身份、当前 revision 以及可见绝对路径一致。DataRoot 仅为配置路径，不是有效性证明；可信调用方必须先经过 PrepareDataDir。批量恢复检查用 PrepareDataDirs，一次批量扫描前后各验证一次精确元数据证明；缺少条目即未知，不应猜测已停。不允许用任意前端路径。集成启动服务还需要在同一业务锁下核验版本、进程和 revision，避免修改/删除与启动交错；运行中版本切换须明确阻止或协调。

## 后端 COW 代切换（不对前端暴露）

- `PrepareGeneration(profileID, expectedRevision, KernelPin{Family,Version,KernelDigest})`：需由已核验的安装代和已停止的 profile 编排调用。仅分配新 32-hex 目录，在受控 browser-data 下独立私有空目录，返回进程内、不可伪造的单次 `*GenerationCandidate` 能力。目标 family 必须与原 profile 一致，完全相同 pin 不属于代切换，直接拒绝。一个 profile 至多一个未消费候选、每个 store 最多 32 个候选，持有源/新目录/父目录的文件句柄防止身份重用。不能由 UI 提供路径或 ID。已有 profile 指针和旧目录不变。
- `CommitGeneration(candidate, validator)`：必须由可信 backup orchestration 已持有停止租约，并将备份验证后的完整文件树复制和同步至候选目录；回调在 DB 锁内只复核候选内容/配对备份，不调用 DB 或修改目录。Store 在验证/同步前后复核可见及已持有的路径/目录身份，校验原始 revision 和 family、容量及能力所有权。单一元数据提交同时切换 pin、DataDirID、revision 和旧 DataDirID 的 retired 状态。旧目录永不删除、移动或覆盖。回滚选择旧 pin 也须由经过验证的备份恢复至另一个新候选目录，不能直接重用退役目录。
- 候选在 Commit 尝试即消费（失败后不得重试同一对象）；`DiscardGeneration(candidate)` 幂等，仅释放内存能力和句柄，从不删除任何路径。进程中断（metadata commit 之前）只留下未引用私有目录，重启保持原有效 pin 与 DataDirID，不自动采用孤儿目录；最终磁盘空间由可信备份编排预先检查，孤儿只能经明确授权处置。发布后仅在可见的完整指针仍被证实为实际发布结果且同步失败时返回 `ErrDurabilityUncertain` 和收据。原子替换后若可见身份/内容无法确认，则返回 `ErrPublicationUnconfirmed`、无权威收据，本次 Store 后续操作拒绝直到显式关闭并安全重新打开。不得自动重试。此模块不能独立证明备份内容完整、来历、实际安装代或进程已停止；这些由可信编排及生命周期租约负责。

## 一致性与验证边界

内部快照 schema=2，沿用已有的预览文件名；预览 schema=1 或缺少摘要的 profile 均拒绝打开，原文件和目录保持不变。不得静默选取当前版本或将任意摘要补写旧记录；实验旧库需要另行明确迁移或选择新的空预览目录。

最多 10,000 个分组和 10,000 个活动/退役窗口标识；32 MiB 元数据上限。只包含上述非凭据字段，应用私有目录（Unix 0600/0700；Windows 继承应用目录 ACL）。每次读取或变更都验证已持有且可见的父目录、根目录、锁及 browser-data 根身份，并将精确的当前元数据文件身份和 SHA-256 内容与已持有的主文件证明比对，不从被替换的文件静默采用新状态。提交先验证全快照、同步独占暂存文件，替换前重新验证原主文件及暂存文件的确切身份和内容，再由持有的根目录句柄完成同目录原子替换；仅清理确认为自身且未变化的暂存文件。Linux/macOS 同步目录；Windows 使用 Go 的根句柄相对 native rename，暂存文件已经同步，没有可移植目录 fsync，不声称断电下 rename 已持久化。若可见发布结果无法证明，`ErrPublicationUnconfirmed` 表示不得将返回视为已发布或未发布，也不得自动重试。若已经证明可见发布但同步失败，`ErrDurabilityUncertain` 附带真实发布收据，先读回核对。数据目录先于元数据创建，失败可能留下未引用的私有空目录，它不会被自动删除或再次分配。数据目录一旦缺失/失效，启动或打开数据库直接失败，不静默重建。

活跃数据目录在本次打开期间比较文件标识和创建时刻（支持出生时间的本地文件系统）；若不支持则持有实际目录句柄，受最大记录数和 OS 句柄容量限制，无法证明时拒绝。COW 候选持续持有源/目标目录句柄，外部备份编排须通过 CheckDataDirIdentity 和 CheckGenerationDirectory 复核所持有的实际目录，不能在 DB Commit 的同步校验回调中重入 DB 锁；停止租约由进程模块另行验证。既有 schema 不记录跨主机重启的持久目录身份，重启时仍须信任用户专属应用目录的管理边界。OS 锁防止其他遵守同一协议的进程同时写入。不支持网络共享盘上的锁/崩溃一致性保证，不防御另一个拥有同等用户写权限且故意篡改文件的进程。存储损坏必须由用户明确选择恢复流程；不会自动覆盖旧文件或恢复未知内容。该模块不是完整 OpenBrowser 数据迁移、浏览器真实运行或界面验收。

测试：`go test -race -count=3 ./internal/profiledb`，覆盖并发创建及同一 revision 写竞争、持久化与稳定数据目录、父目录/存储根/数据根/锁/主状态/暂存及候选路径替换、可见发布不确定性、常数次批量状态证明、非法输入、元数据删除、替换和同步故障、损坏/未识别根目录/缺失目录、真实子进程互斥及退出释放锁；用 `go vet` 检查。Windows/macOS 交叉编译与真机运行分开报告。
