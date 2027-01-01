# Native 本地平台账号「显示元数据」目录（预览）

## 旧实现与范围

旧版 `Browserapp/automation/account-store.js` 的 `platform-accounts.enc` 通过 credential-crypto 加密，数据模型含 platform、url、name、username、password、totpSecret、remark、createdAt。旧版 `rebuild/accounts.js` 把平台名称、平台 URL、用户名、密码、EFA、备注和窗口绑定映射到默认工作台；`frontend/src/workbench/accounts/AccountsWorkbench.vue` 提供列表、搜索、编辑、备注、绑定及导入导出。旧账号变化与 profile 的登录资料存在单独的补偿事务/恢复日志。不能把这个旧库简化复制成几个新字段，或把不可读的账号当作无资料。

此预览包仅提供新建、浏览和编辑**人工输入的本地展示记录**。Schema 仅包含 label（显示标签，不是登录用户名）、platform（平台显示名称，不是连接目标）、remark（备注）、生成的随机 ID、revision、createdAt/updatedAt。标签和平台必填；100 Unicode 字符，备注上限 2,000 Unicode 字符，允许换行/tab；拒绝控制/格式字符及非法 UTF-8、所有字段的显式 URL scheme（含 :// 和 http(s)/ftp/file/mailto/ws(s)/data/javascript:）及标签/平台中的常见邮箱式登录标识，不改写用户输入。这是展示文本边界而非密钥识别，不能保证用户自由备注中不含机密。允许同名记录（各自生成 ID）。所有内容仅为显示文本。**没有 URL、用户名、密码、EFA/TOTP、令牌、cookie、会话、认证、网络调用、登录、自动化、绑定、导入导出或删除方法**，不要把机密粘贴进标签/备注。元数据私有本地保存，不是凭据库、凭据加密方案或账号登录状态管理器。

本模块不定位、打开、解密或修改实际旧账号文件；不把旧版账号导入/绑定实现中的网络和凭据逻辑移植过来。旧数据及相关恢复证据须由已有独立迁移恢复点/dry-run 流程保留；OBS1/OBE1 仍未解锁、旧版账号/关联域尚未迁移，不可宣称完成原账号管理功能。后续须经另行明确授权和系统凭据安全设计才可处理任何真实账号资料。

## 后端契约

```go
store, err := accounts.Open(trustedDedicatedPreviewDir)
defer store.Close()

record, err := store.Create(accounts.AccountDraft{
    Label: "示例项目",
    Platform: "示例平台",
    Remark: "仅供本地显示",
})
rows, err := store.List()
record, err = store.Get(record.ID)
updated, err := store.Update(record.ID, record.Revision,
    accounts.AccountDraft{Label: "新显示标签", Platform: record.Platform, Remark: record.Remark})
```

- `Open(dir)` 仅接受受信任应用已创建的 per-user preview 父目录内、绝对 clean 路径；不得把路径直接作为任意前端输入或旧用户目录。未知非空目录拒绝初始化。新建记录必须显式调用 Create；List/Get 只读、返回值副本、保留创建顺序，无数据写入。
- `Update` 完整提供最新 metadata draft 和上一 revision；`ErrStale` 后须 Get/List 刷新，不自动覆盖。真实变化修订递增，完全相同内容不写磁盘或更新时间。ID、创建时间固定；revision 保证 JS 安全整数范围。
- 私有专用文件 `preview-accounts-v1.json`（Unix 0600/0700、当前用户 owner，Windows 继承受信任 per-user 父目录 ACL），独占 OS 进程锁，不跟随符号链接/reparse point，也拒绝硬链接的状态/锁/暂存文件。每次访问核对目录及锁的文件身份。严谨读取完整 canonical schema、严格字段、版本、唯一 ID、UTF-8 与范围；未知/缺失/重复/大小写混用字段、非 canonical 或损坏记录均拒绝，不以空库替代。
- 最多 5,000 条和 32 MiB，超限显式失败；无批量接口。写入独占同目录暂存、同步完整文件，核对暂存内容及既有 primary 文件身份+SHA-256 后，以原生同目录原子替换发布整个元数据快照。Unix 同步目录；Windows 文件已同步且 root-relative 原子替换，不宣称跨平台断电真机验证。已发布但目录同步失败返回 `ErrDurabilityUncertain` 与新记录，必须读回确认而不能盲目重试 Create。未发布错误不会覆盖原有合法数据。
- 下次打开已有合法 primary 时，旧的私有可验证暂存文件只是未发布垃圾，不会重放，安全丢弃。若 primary 缺失/损坏/未知，则保留所有文件和恢复证据并提示；不自动生成空库。锁防止遵守同一协议的进程同时写入，不能防御拥有相同 OS 用户权限并故意篡改文件的进程。仅支持本地文件系统。

## 验证

`go test -race -count=3 ./internal/accounts`、`go vet ./internal/accounts`。合成记录覆盖 round-trip、仅允许 7 个 record 字段、无效/超限数据、稳定 revision/删除防护（没有定义删除 API）、真实跨进程锁与未 Close 退出、并发 CAS 写、硬链接/符号链接/目录替换、未知/损坏源、原子替换前失败/发布后同步故障、未发布暂存恢复、外部文件改写与 stage 内容校验、容量及最大 revision。Windows/macOS 交叉编译与实际运行分开报告；这些测试不包含任何真实用户资料或网络活动。

## Wails 预览入口

`app_accounts.go` 仅绑定 ListPreviewAccounts、GetPreviewAccount(id)、CreatePreviewAccount(label, platform, remark)、UpdatePreviewAccount(id, revision, label, platform, remark)。路径由可信 App 的 OpenBrowser-Migration-Preview 根下 accounts 子目录确定，不从 UI 接收。Mutation receipt 为 `{account, conflict, durabilityUncertain}`；revision 冲突返回实际已存的行供界面重新读/编辑，绝不默默提交；发布不确定返回已发布行并需读回。其它错误按原安全错误返回。App shutdown 关闭目录、释放 OS 锁；context 已取消时不重新打开。Wails DTO 只包含 ID/label/platform/remark/revision/createdAt/updatedAt，未扩展实际旧账号密码、身份、网址或登录功能。
