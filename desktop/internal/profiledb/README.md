# 新架构独立预览环境存储
`profiledb` 是 Go 原生的独立预览数据层（Linux 目录出生时间探测复用项目已有的 golang.org/x/sys）。仅存储明确创建的本地测试环境名称、分组、浏览器类型、用户明确选择的版本及已核验安装代的 SHA-256 摘要，以及随机 ID 和版本修订号。没有旧数据解密、用户凭据、代理、运行时注入或内核下载逻辑。

## 后端契约

- `Open(dir)`：只允许可信本地应用指定的已存在可信父目录下的绝对独立目录；持有父目录、存储根、浏览器数据根的真实目录句柄与 OS 独占锁，退出调用 `Close()`。未知非空目录拒绝初始化；旧版数据库不读取。目录定位不得由前端任意传入。主文件不完整或已经存在的数据库丢失锁文件时不能静默创建新库/新锁。首次目录创建后先同步父目录；失败时不提前创建元数据。
- 分组：`CreateGroup(name)`、`GetGroup(id)`、`ListGroups()`、`UpdateGroup(id, expectedRevision, name)`、`DeleteGroup(id, expectedRevision)`。不删除仍被引用的分组（包含归档窗口）。显式空项目删除使用 `DeleteGroupContext(ctx,id,expectedRevision)`，在同一数据库锁内逐项复核引用及精确 revision，仅删除空分组的元数据记录，不级联删除/转移/重分配窗口或访问浏览器数据目录。取消在原子替换前阻止发布；替换后只有被证明的可见结果可返回删除收据。Wails 的 `DeleteEmptyPreviewGroup` 只返回 id、deleted、durabilityUncertain；状态无法确认时无收据且不得自动重试。
- 窗口：`CreateProfile(ProfileDraft{Name, GroupID, Family, Version, KernelDigest})`、`GetProfile(id)`、`ListProfiles()`、`UpdateProfile(id, expectedRevision, draft)`、`DeleteProfile(id, expectedRevision)`。GroupID 为空即未分组；必须指定 Chromium/Firefox、明确版本标签和安装代的归档 SHA-256（恰好 64 个小写十六进制字符）。三者作为同一窗口记录的一次原子提交，不能单独覆盖或自动重选；同标签的不同摘要也必须通过明确的 COW 代切换与 revision 校验产生，UpdateProfile 只允许修改名称和分组。字段仅持久化用户明确选择，不代表已下载、已验证或兼容。调用方必须从可信已安装发行代中核验对应关系，不能接受前端任意提交的摘要。
- 每条记录初始 revision=1；真实更新递增，内容相同保持 revision 和磁盘内容不变，写入必须携带前次读取的修订号。冲突返回 `ErrStale`。直接删除 profile 仅删除元数据，保留实际数据目录和已退役 ID。不同浏览器系列不允许在同一个数据目录上改类型。
- `DataRoot()` 提供 Supervisor 所需的受控根目录；`PrepareDataDir(id, revision)` 确认目录仍在且与本次打开/独占 mkdir 时记录的身份、当前 revision 以及可见绝对路径一致。DataRoot 仅为配置路径，不是有效性证明；可信调用方必须先经过 PrepareDataDir。批量恢复检查用 PrepareDataDirs，一次批量扫描前后各验证一次精确元数据证明；缺少条目即未知，不应猜测已停。不允许用任意前端路径。集成启动服务还需要在同一业务锁下核验版本、进程和 revision，避免修改/删除与启动交错；运行中版本切换须明确阻止或协调。

## 已审核旧分组名称的独立原子添加

`ApplyReviewedGroupBatchContext(ctx, batch)` 仅供可信 Go 后端，原生审核必须先对同一已批准私有旧快照、计划、具体 staging 文件及精确选中行重验；不能由前端提交任意 group draft。此操作在现有 store 锁内校验全批、所有既存组及 profile/数据目录/候选代 ID、历史保留 ID、Unicode 规范化及大小写/边缘空格等价名称，拒绝任何冲突；不合并，不覆盖，不把已存在恰好相同名称/ID当成之前导入。一次原子提交同时添加所有分组（名称、确定性 ID、revision=1）和回执。已存在同清单精确来源回执只读返回当前未变、修改或删除状态；不会恢复被删除组、改回名称或修改已归档/在用组下的任何 profile、浏览器目录或数据。取消在替换前阻止提交，确证可见但目录持久性未确认有单独警告，未确认发布无成功回执。Windows 现有 native rename 无可移植目录 fsync，新组添加即使已验证可见与回读也明确返回持久性不确定警告；历史回执重放无写入，只证明当前可见状态，不证明过往断电持久性。

可选 schema=2 `groupImports` 仅在首次导入后持久保存清单/源/计划 SHA-256 及排序的目标 ID、原名 SHA-256；历史名字不额外保存明文，摘要仍是私有完整性标识，不是匿名或认证。即使用户之后重命名或删除分组，记录仍保留并阻止同一 ID 在别的清单中重用；历史总记录最多 10,000，达到上限拒绝而不是清除来源证明。旧无此字段 schema-2 快照正常读取并原样省略字段；较早版本的严格 decoder 读取带新字段的预览库会安全拒绝，不能把已导入后的数据直接回退给旧版本（先保存独立预览备份）。未涉及旧应用目录、环境导入、凭据或旧浏览器数据；不是完整迁移。

## 可逆本地归档 / 恢复（非永久删除）

- `SetProfileArchived(ctx, id, expectedRevision, archived)`：只有明确选择的本地预览环境可归档或恢复，必须携带精确当前 revision 且改变归档状态。操作只修改 `archived` 和 revision（+1），保留名称、分组、收藏、备注、浏览器系列、版本、内核摘要、DataDirID 与全部浏览器内容。不退役目录、不移动或复制数据、不清理、不设过期策略、不自动下载/更新/启动/关闭浏览器；恢复仅使原环境重新可用，不等同于从备份恢复内容。
- DB 自行从可见且已核验身份的直系受控数据目录获取进程 Supervisor 使用的真实非阻塞排他停止租约，并通过相同锁 inode 和持有目录确认恢复标记不存在（必要时仅创建监督租约基础文件）。该租约贯穿元数据原子替换和发布后核查；存在候选代、运行占用、恢复标记或身份变化时拒绝。应用编排仍应持业务锁，并保守拒绝内存中正在运行/停止/清理未确认的进程状态；没有进程观测不等于已停。
- 归档状态禁止启动路径解析、普通元数据改动（含收藏/备注）、删除 profile、COW 候选和版本切换、创建新的活数据备份/恢复阶段。内部 GetProfile/ListProfiles 仍包含归档记录和分组关联；批量恢复状态扫描仍可读取归档目录身份，旧有私有备份的只读历史/独立校验仍可用。归档/恢复 revision 递增使此前为旧 revision 准备的回滚阶段失效。
- 仍为 schema=2，缺少可选布尔 `archived` 时表示未归档；显式 null、非布尔或重复键拒绝，不能默认为活动。旧版严格解码器遇到新归档字段将安全拒绝打开；不会静默忽略为活动状态。全部恢复后写出文件省略 false 字段，仍需旧版同时支持其余现代字段才可读取。无需迁移或改动任何已有目录。不提供永久清空回收站入口。

## 后端 COW 代切换（不对前端暴露）

- `PrepareGeneration(profileID, expectedRevision, KernelPin{Family,Version,KernelDigest})`：需由已核验的安装代和已停止的 profile 编排调用。仅分配新 32-hex 目录，在受控 browser-data 下独立私有空目录，返回进程内、不可伪造的单次 `*GenerationCandidate` 能力。目标 family 必须与原 profile 一致，完全相同 pin 不属于代切换，直接拒绝。一个 profile 至多一个未消费候选、每个 store 最多 32 个候选，持有源/新目录/父目录的文件句柄防止身份重用。不能由 UI 提供路径或 ID。已有 profile 指针和旧目录不变。
- `CommitGeneration(candidate, validator)`：必须由可信 backup orchestration 已持有停止租约，并将备份验证后的完整文件树复制和同步至候选目录；回调在 DB 锁内只复核候选内容/配对备份，不调用 DB 或修改目录。Store 在验证/同步前后复核可见及已持有的路径/目录身份，校验原始 revision 和 family、容量及能力所有权。单一元数据提交同时切换 pin、DataDirID、revision 和旧 DataDirID 的 retired 状态。旧目录永不删除、移动或覆盖。回滚选择旧 pin 也须由经过验证的备份恢复至另一个新候选目录，不能直接重用退役目录。
- 候选在 Commit 尝试即消费（失败后不得重试同一对象）；`DiscardGeneration(candidate)` 幂等，仅释放内存能力和句柄，从不删除任何路径。进程中断（metadata commit 之前）只留下未引用私有目录，重启保持原有效 pin 与 DataDirID，不自动采用孤儿目录；最终磁盘空间由可信备份编排预先检查，孤儿只能经明确授权处置。发布后仅在可见的完整指针仍被证实为实际发布结果且同步失败时返回 `ErrDurabilityUncertain` 和收据。原子替换后若可见身份/内容无法确认，则返回 `ErrPublicationUnconfirmed`、无权威收据，本次 Store 后续操作拒绝直到显式关闭并安全重新打开。不得自动重试。此模块不能独立证明备份内容完整、来历、实际安装代或进程已停止；这些由可信编排及生命周期租约负责。

## 一致性与验证边界

内部快照 schema=2，沿用已有的预览文件名；预览 schema=1 或缺少摘要的 profile 均拒绝打开，原文件和目录保持不变。不得静默选取当前版本或将任意摘要补写旧记录；实验旧库需要另行明确迁移或选择新的空预览目录。

最多 10,000 个分组和 10,000 个活动/退役窗口标识；32 MiB 元数据上限。只包含上述非凭据字段，应用私有目录（Unix 0600/0700；Windows 继承应用目录 ACL）。每次读取或变更都验证已持有且可见的父目录、根目录、锁及 browser-data 根身份，并将精确的当前元数据文件身份和 SHA-256 内容与已持有的主文件证明比对，不从被替换的文件静默采用新状态。提交先验证全快照、同步独占暂存文件，替换前重新验证原主文件及暂存文件的确切身份和内容，再由持有的根目录句柄完成同目录原子替换；仅清理确认为自身且未变化的暂存文件。Linux/macOS 同步目录；Windows 使用 Go 的根句柄相对 native rename，暂存文件已经同步，没有可移植目录 fsync，不声称断电下 rename 已持久化。若可见发布结果无法证明，`ErrPublicationUnconfirmed` 表示不得将返回视为已发布或未发布，也不得自动重试。若已经证明可见发布但同步失败，`ErrDurabilityUncertain` 附带真实发布收据，先读回核对。数据目录先于元数据创建，失败可能留下未引用的私有空目录，它不会被自动删除或再次分配。数据目录一旦缺失/失效，启动或打开数据库直接失败，不静默重建。

活跃数据目录在本次打开期间比较文件标识和创建时刻（支持出生时间的本地文件系统）；若不支持则持有实际目录句柄，受最大记录数和 OS 句柄容量限制，无法证明时拒绝。COW 候选持续持有源/目标目录句柄，外部备份编排须通过 CheckDataDirIdentity 和 CheckGenerationDirectory 复核所持有的实际目录，不能在 DB Commit 的同步校验回调中重入 DB 锁；停止租约由进程模块另行验证。既有 schema 不记录跨主机重启的持久目录身份，重启时仍须信任用户专属应用目录的管理边界。OS 锁防止其他遵守同一协议的进程同时写入。不支持网络共享盘上的锁/崩溃一致性保证，不防御另一个拥有同等用户写权限且故意篡改文件的进程。存储损坏必须由用户明确选择恢复流程；不会自动覆盖旧文件或恢复未知内容。该模块不是完整 OpenBrowser 数据迁移、浏览器真实运行或界面验收。

测试：`go test -race -count=3 ./internal/profiledb`，覆盖并发创建及同一 revision 写竞争、持久化与稳定数据目录、父目录/存储根/数据根/锁/主状态/暂存及候选路径替换、可见发布不确定性、常数次批量状态证明、非法输入、元数据删除（仅旧有内部 API，不作为归档路径）、可逆归档/恢复与真实停止租约、归档字段兼容性、替换和同步故障、损坏/未识别根目录/缺失目录、真实子进程互斥及退出释放锁；用 `go vet` 检查。Windows/macOS 交叉编译与真机运行分开报告。


## 每个环境的启动页请求

`SetProfileOpenBlankPage(id, expectedRevision, wanted)` 保存一个布尔的、明确选择的下次启动参数。省略字段或 `false` 表示保留浏览器原生启动行为。`true` 只请求固定的本地 `about:blank`；不修改原生浏览器设置，不接受网址、命令、脚本、标识或任意参数，不启动/关闭现有进程。归档环境不能修改；旧 revision 拒绝；相同值不重写。更新仅影响此环境的字段与 revision，不改变其他环境、数据目录和内核锁定。后续 COW 及回滚保留该设置；在更新设置前准备的旧 generation candidate 因 revision 不一致而拒绝提交。Schema 2 仍可读取旧快照的缺省字段；显式 `null`、非布尔、重复字段拒绝。运行态实际页面由浏览器决定，需另行原生验证，不能把参数传递测试视为浏览器页面验证。

## 逐条复核的旧环境空元数据导入

`InspectReviewedProfileImport(sourceKey, sourceSHA256, planSHA256, sourceRow)` 和 `ApplyReviewedProfileImportContext(ctx, ReviewedProfileImport)` 只供可信 Go 迁移编排调用，不直接绑定前端。外层必须从已验证的本地冻结源产生稳定域分隔旧 ID 摘要、复核源/计划/行及精确安装代（归档 SHA 与展开树 SHA）。来源键跨快照永久保留；原始旧 ID、不需要的旧数据、浏览器配置、Cookie、凭据/扩展等不传入此存储。若缺可信旧库命名空间，同一个规范旧 ID 的重复来源应保守拒绝重建。

- 新导入仅包含已复核名称、明确目标分组、所选的内核系列与安装代锁定。分组存在且 revision 精确一致；未分组要求 revision 0。与现有活动或归档环境名称 NFC/case/trim 等价时拒绝，不合并或覆盖。
- 和普通新建共享独占随机 profile/data ID 分配。一笔 `commitContext` 同时发布新 Profile 和不可变 `profileImports` receipt；发布前后从受控根重新打开核对数据目录身份与**空目录**，不接受任何旧浏览器文件，不启动浏览器。不清理无法确证的未引用目录或文件。
- receipt 保留已实际导入的来源摘要、行号、review/安装树摘要、随机目标 ID、初始 DataDirID 与 DTO 摘要；源名称不在 ledger 重新存储。旧源重新出现时只返回原实际来源 receipt 和当前元数据状态 (`present_unchanged`、`modified`、`archived`、`missing`)，`exactSource` 指当前源三元组是否与原 receipt 一致。即使目标改名、回滚、归档或删除，仍不重建、不复活、不申请新目录。`present_unchanged` 仅指 profile 元数据未变，不代表浏览器数据仍为空。
- schema 2 缺省 `profileImports` 与旧版兼容；显式 null / 空 ledger / 缺失或未知 proof 字段 / 非规范 sourceRow / 标识冲突视为损坏。既存 ledger 在所有后续 commit 保留；已删除导入 profile ID 也永久禁止重新分配或被 reviewed group stage 复用。仅确认可见发布才返回 created；Windows 新发布提示 `ErrDurabilityUncertain`（无可移植目录 fsync），其他发布不确认返回空结果并要求人工重新观察，不自动重试。

`go test -race -run '^TestReviewedProfileImport' ./internal/profiledb` 覆盖导入后真实重开、跨快照重复、归档/改名/删除、源冲突、目标组陈旧、并发同源、空目录 proof、取消、可见/不可确认发布及损坏 receipt。平台交叉编译不等同于真实 native 文件系统验收。

## 新预览窗口编号（非旧版编号）

旧版 `Browserapp/renderer.js:nextProfileNumber()` 使用已有 number 最大值
和会话 nextProfileNumber。本预览不读取或冒充旧应用 number；不根据 UUID、行序、
创建时间或旧迁移来源值推测。只对启用本功能后本库**新创建**的窗口分配编号：
普通窗口、静态模板所开启的普通新建窗口草稿在保存时、单条旧记录经审核映射
为全新空窗口，均在同一 `createProfileLocked` 及状态原子提交内递增
`previewNumberHighWater`（从 1 起，最高 2^53−1），同时保存新行
`previewNumber`。旧 schema-2 无字段的记录仍然未知，编辑也不补写。
编号不作为 ID、权限、内核选择或修改接口参数；已知才在 App 投影返回
`previewNumber`，未知省略。名称修改、收藏、备注、分组、归档/恢复、
COW 代更新与回滚都不修改编号；删除不降低水位。同一旧来源历史回执
保留目标原编号（包括删除后的历史记录），不因重放分配新编号。旧历史回执
未编号时仍保持未知。拒绝重复编号、历史回执与当前行不一致、缺水位或越界、
显式 null/0/非规范整数、重复/变体字段，达到安全整数或既有行容量上限
拒绝新增，不回绕。原子状态提交同时验证既存窗口编号不变，只有新增一行
才允许水位加一；未确认发布不得自动重试。

编号水位属于这份独立预览元数据库的持久历史。可选新字段保持 schema-2
和无编号的旧文件可读；早期严格 decoder 遇新增字段会安全拒绝，应使用
支持该字段的版本打开，绝不能删字段强行回退。普通的手动窗口备份/
恢复只处理受控浏览器数据及内核代，不倒回 profile 元数据库，现有窗口
编号保持不变；历史备份不提供新序号或要求恢复旧序号。人工复制整份较早
profile 元数据库会丢失后来发生的水位/历史（甚至编号可能在新的分支复用），
不是支持的恢复流程，也不提供跨不同目录、不同库或任意人工元数据库
回退的全局唯一承诺。保存完整当前预览状态和所有关联目录，保留只读
历史副本，不覆盖既有库；如有不确定状态，应单独明确审查恢复，而不是
自动修改或重算水位。
