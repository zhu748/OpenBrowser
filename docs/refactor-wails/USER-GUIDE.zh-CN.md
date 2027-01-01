# OpenBrowser React + Wails + Go 迁移预览使用说明

> 这是独立分支 `refactor/wails-go-react` 上的开发预览，不是正式 Release，也不是生产版的覆盖更新。保持现有 OpenBrowser 和其中的数据、登录状态及配置不变。尚未实现全部原版功能，未作像素级一致、性能提升比例或全量数据可迁移的保证。

## 一、Windows x64 预览安装包

已验证的一个阶段性安装包来自 Windows 原生 CI：
[Windows preview installer · run 53187017156](https://github.com/zhu748/OpenBrowser/actions/runs/53187017156)（[安装包下载](https://github.com/zhu748/OpenBrowser/actions/runs/53187017156/artifacts/18420242844)）。

它包含本次可选分组名称迁移，确切对应 `2ca06b58c299722aeaf42b5833dbc1e88f063abc`，源码树为 `e181c2ad9cf0afa2a1720352e7e8af5336558890`，不自动等同分支将来的最新提交。该 GitHub 工件保留至 2027-01-15 19:22 UTC；今后更新的预览包应以更新的通过原生测试的工作流及随包 JSON 清单为准。

下载 ZIP 后解压，使用 PowerShell 验证安装程序的 SHA-256：

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\OpenBrowser-Migration-Preview-x64-Setup.exe
```

本次包的 Setup.exe SHA-256：
`ef447d59c8b74fb4000ab774adcd18892018a10decf092c1a054605dd4c8b5b8`。

- 安装包未签名，校验值不是 Authenticode 签名。只在可信、隔离的测试环境中运行，不要关闭系统安全验证或使用管理员身份强行运行内核。
- 依赖现有兼容 WebView2 Runtime；预览不私自下载运行时或请求管理员权限。
- 安装路径固定为 `%LOCALAPPDATA%\Programs\OpenBrowser-Migration-Preview`。若目标已经存在，安装器拒绝覆盖。安装后可手动打开其中的 `OpenBrowser-preview.exe`。
- 预览数据使用独立的 `%APPDATA%\OpenBrowser-Migration-Preview`，与旧版 OpenBrowser 隔离。安装、卸载不删除旧版或预览数据。卸载可通过 Windows 已安装应用中的迁移预览项进行；先正常关闭预览及其所属浏览器。不要删除原程序或数据目录来解决安装冲突。
- 该阶段包已在真实 Windows x64 CI 中完成安装、启动、设置持久化、窗口关闭、静默卸载与数据保留测试。对应 Windows Go 内核发布回归通过；完整前端和原生界面验证见对应 CI。最终目标机器（正常用户权限）仍需实际验收。

## 二、当前分支的主要能力

- 原版风格的导航、内核、窗口、项目等页面；支持中、英、俄三语与浅色、深色、系统主题。Windows 与 Ubuntu 已完成两套主题下的 10 页面原生截图采集，但仍存在真实 UI 差异。
- 内核管理：按官方发布来源与平台适配筛选最近最多 10 个合格版本，不用不适配或不可信条目凑数；预发布需要明确选择。安装校验官方归档摘要，保存独立只读的已验证代际。下载或验证失败不会将不完整版本标为安装完成。可明确选择已校验的本地内核查看精确版本的静态兼容性记录；未审查项不假称支持，不应用浏览器设置。
- 窗口管理：创建隔离本地浏览器配置、指定已验证内核代际、编辑名称、项目、收藏和非敏感备注、执行受监督的本地启动/关闭；明确用户请求后的停止状态本地备份和选定备份核验。内核更新与回退需满足停止状态和明确确认的安全条件；不能确认进程清理或磁盘发布时先重新读取真实结果。新增停止窗口可逆归档与恢复（保留原数据），有活动或归档窗口引用的项目不可删除；空项目元数据删除需要输入完整项目名确认。
- 扩展中心：本地 ZIP/XPI 或扩展目录仅进入**不执行**的库存，预览不会自动安装或运行扩展。
- 代理 IP、平台账号、窗口模板：目前只管理必要的非敏感本地展示元数据。窗口模板仅保存确切、验证过的内核参考与名称/备注；不是自动化模板，不应用或启动浏览器。没有在预览中导入登录凭据、运行代理网络探测或配置网站自动化的能力。
- 旧版 SQLite 数据迁移预检：只接受明确选择的、已经备份并验证的离线快照。应用输出审核计划和摘要；不会自动查找、读取正在使用的旧版数据库，也不会解锁加密记录、应用计划或改动旧数据。请先保留一份独立恢复备份。当前不是全量迁移工具。

即使界面中保留原版功能的名称，未实现或未验证的操作也会明确禁用或报告不可用。暂不要用预览替换生产版。

### 只将选中的旧分组名称加入预览

先在独立私有目录准备冻结的数据库副本、恢复点及暂存清单，详见 [命令和逐步说明](../../desktop/cmd/legacy-snapshot/README.md)。
在「迁移预演」选择恢复点并核对摘要，再选择清单目录。逐页看完名称，勾选同意并点「添加已审核的分组」。这一步不会导入环境、Cookie 或凭据，也不会恢复改名或删除的分组。如果需要回到较早的预览版本，请先退出并另存整个预览数据目录。

## 三、内核运行环境

内核安装完整性、浏览器实际启动和 WebView 窗口能否运行是不同的验收项。

- 在 Windows CI 中曾完成 Fingerprint Chromium 的实际非自动化浏览器启动和所属进程清理；深安装路径可能超过 Windows 私有程序集路径预算，预览会在启动前明确拒绝已知超限情形。当前不会自动移动内核目录。
- Ubuntu CI 已有 Camoucat 实际启动与清理证据。130 提交版 [共享内核原生测试](https://github.com/zhu748/OpenBrowser/actions/runs/53178093317) 对确切的 Linux amd64 测试版 Camoucat v159.0-beta.54，在隔离运行时成功验证两个合成窗口共用同一不可变内核、独立数据目录、各自关闭和重启互不影响、本地内核树与版本绑定未发生改变；只证明此次有限、本地、两窗口的生命周期，不代表全部内核、平台或长时间并发。Chromium 在该 CI 中因正常沙箱/用户命名空间不可用失败；不得通过关闭沙箱绕过。
- Windows Camoucat 尚需普通非管理员用户的真实测试环境，不能把提升权限的 CI 执行视为已通过。
- 获取更完整的验证情况，请查看 [验收矩阵](ACCEPTANCE.md) 和 [进度与证据](STATUS.md)。

## 四、从独立分支构建（开发者）

源代码：<https://github.com/zhu748/OpenBrowser/tree/refactor/wails-go-react>。

在独立分支且工具链版本满足各自锁文件及 `desktop/go.mod` 的要求时：

```sh
cd desktop
go run -tags bindings .
cd frontend
npm ci
npm run build
cd ..
go test -race -tags legacyinterop ./...
go vet ./...
```

Windows 原生 Wails 构建（需要兼容 WebView2）：

```powershell
go build -tags desktop,production -ldflags "-s -w -H windowsgui" -o OpenBrowser-preview.exe .
```

Ubuntu 原生构建依赖 GTK3 和 WebKitGTK 4.1：

```sh
go build -tags desktop,production,webkit2_41 -o OpenBrowser-preview .
```

仍应通过仓库内实际 CI 测试和原生截图验证；单次编译成功不等于功能验收。Windows 安装包构建和原生测试见 [打包说明](../../desktop/packaging/windows/README.md)。性能测量工具见 [原生配对对比说明](../../desktop/frontend/scripts/native_perf/README.md)，必须在符合隔离条件的测试机器上实际运行才能得到可信性能结论。
