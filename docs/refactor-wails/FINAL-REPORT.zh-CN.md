# OpenBrowser 重构最终交付报告（`refactor/wails-go-react`）

第九轮 `/goal` 专项（macOS ARM64 原生 Camoucat、Windows 非提权 Camoucat、`OBE1`/目录迁移工具与 Node 互操作、模拟重启恢复、fail-closed 签名脚本与禁用功能断言）见[第九轮接续记录](RESUME-2027-01-02.zh-CN.md#第九轮接续goal-专项落地与跨平台实测)；第八轮审查修复见[第八轮接续记录](RESUME-2027-01-02.zh-CN.md#第八轮接续深度审查修复与短周期双内核复测)。

- 日期：2027-01-02
- 分支：`refactor/wails-go-react`（未改动 `main`，未发布正式 Release，未删除用户数据与旧 `Browserapp/` 入口）
- 代码基准提交：`be0a83668fc7fbd3f96ee5297d3e4b169c6ab59a`（后续仅文档/标签文案与安装包 CI 触发提交）
- 验证范围：**除按用户指示跳过的 8h/24h 长时间稳定性测试外，其余可在 Linux x86_64 + CI 完成的项目均已实际运行验证。**

## 1. 新架构说明

| 层级 | 技术选型 | 说明 |
|---|---|---|
| 前端 | React 19 + TypeScript + Vite | 完整保留既有侧栏、顶栏、配色、深浅主题与 zh/en/ru 文案；`frontend/dist` 构建产物 1.1 MiB |
| 桌面框架 | Wails v2.17.8 | 沿用稳定 v2 绑定、原生选择器与生命周期（详见 [ARCHITECTURE.zh-CN.md](ARCHITECTURE.zh-CN.md)） |
| 后端 | Go 1.26 (`desktop/`) | 接管内核管理、环境配置持久化、进程守护、代理桥接、扩展分配、本地 API 与备份回滚 |
| 存储 | 修订式原子文件存储 + SQLite | 活动环境/代理/模板/设置采用带锁修订式原子写入；标签/最后启动时间及离线迁移使用 `modernc.org/sqlite` |
| 浏览器自动化 | CDP (`Fingerprint Chromium`) / WebDriver BiDi (`Camoucat`) | 仅连接 `127.0.0.1` 回环端口；无运行时 JS 注入补丁 |
| 可选原生模块 | `crates/openbrowser-core` (Rust) | 按 [ADR](../rust-core-decision.md) 维持独立门控保留，未引入预览运行时 |

正式预览运行完全不依赖 Electron 与 Node.js 后端（Node 仅用于前端构建与测试）。

## 2. 第六轮关键修复与补齐

1. **修复 [main.tsx](../../desktop/frontend/src/main.tsx) 遗漏 18 个 Wails 绑定**：此前 `CheckKernelUpdates`、`ClearPreviewKernelCache`、`RemovePreviewKernel`、`CheckPreviewProxy`、`GetKernelFingerprintCapabilities`、`RandomizePreviewProfileFingerprint`、`SetPreviewProfileFingerprint`、`SetPreviewProfileProxy`、`SetPreviewProfileExtensions`、`ExportPreviewProfileCookies`、`ImportPreviewProfileCookies`、`ListPreviewProfileTabs`、`OpenPreviewProfileTab`、`ClosePreviewProfileTab`、`ListPreviewProxies`、`ListPreviewExtensions`、`CreatePreviewProfilesBatch`、`PurgeArchivedPreviewProfile` 虽已实现并有单测，但未在 `main.tsx` 传入页面，现已全部接通。
2. **修复 [profilebackup/tree.go](../../desktop/internal/profilebackup/tree.go) 真实 Chromium 备份故障**：真实 Chromium 在 POSIX 下会遗留顶层 `SingletonLock`/`SingletonCookie`/`SingletonSocket` 符号链接，导致所有真实备份及版本升级/回滚均报 `backup source contains an unsafe entry`。现仅在持有 supervisor 停机租约扫描源目录（`skipLease=true`）时跳过这三个顶层符号链接；恢复端及子目录仍严格拒绝符号链接。
3. **修复 [localapi/server.go](../../desktop/internal/localapi/server.go) 与 [actions.go](../../desktop/internal/localapi/actions.go) 超时问题**：将 `WriteTimeout` 从 5s 提至 65s，并为动作路由设置独立上下文超时（`start`/`stop` 60s，`tabs`/`cookies` 30s），防止慢启动请求提前断流。
4. **新增环境复制、便携配置导出/导入与代理批量检测**：
   - [app_profile_config_ops.go](../../desktop/app_profile_config_ops.go) + [FingerprintEditor.tsx](../../desktop/frontend/src/profiles/FingerprintEditor.tsx) + [ProfileConfigImportDialog.tsx](../../desktop/frontend/src/profiles/ProfileConfigImportDialog.tsx)：支持复制环境（可选保留或重新随机指纹，独立 `ID` 与 `DataDirID`）、导出不含路径/Cookie/凭据的 JSON 配置，以及导入时显式提示 `unsupportedFields` 与缺失本地引用 `warnings`。
   - [ProxyPage.tsx](../../desktop/frontend/src/proxies/ProxyPage.tsx)：启用有界并发（最多 4 并发）的“测试全部代理 IP”。
   - [proxies/labels.ts](../../desktop/frontend/src/proxies/labels.ts)：更新过时文案，准确反映代理绑定与手动连通性检测已可用（凭据不在预览表单内录入）。

## 3. 双内核适配与版本兼容报告

测试环境：Ubuntu 24.04.5 LTS x86_64，4 vCPU，15 GiB RAM，`kernel.threads-max=127985`，`Xvfb` 96 DPI，浏览器正常沙箱开启，仅访问本地回环测试页。

| 内核 | 实测版本 | 自动化/配置协议 | 兼容性结论 |
|---|---|---|---|
| Fingerprint Chromium | `158.0.8127.107`（官方 tar.xz，SHA-256 `c2a1f0aa…0963`） | CLI flags + CDP | 全部通过；**推荐默认版本** |
| Fingerprint Chromium | `150.0.7871.186`（官方 tar.xz，SHA-256 `48eff860…`） | CLI flags + CDP | 启动/标签/Cookie/扩展/升级回滚均通过；但默认 canvas 伪装下调用 `canvas.getImageData` 触发上游渲染器挂死（`--disable-spoofing=canvas` 可绕过，158 已修复） |
| Camoucat | `v159.0-beta.54`（官方 zip，SHA-256 `120c0be0…4336`） | `CAMOU_CONFIG_*` + `user.js` + WebDriver BiDi | 全部通过（官方当前仅提供 beta） |
| Camoucat | `v159.0-beta.48`（官方 zip，SHA-256 `712e6b1c…`） | `CAMOU_CONFIG_*` + `user.js` + WebDriver BiDi | 全部通过 |

**真实双版本备份 → 升级 → 回滚**（`TestRealKernelVersionUpgradeAndRollback`）：
- Chromium `150.0.7871.186` → 备份 → `158.0.8127.107` → 回滚 → `150.0.7871.186`：**PASS (2.86s)**；UA 主版本随内核切换，语言（`th-TH`）、时区（`Asia/Bangkok`）、种子与 Cookie 全程保留。
- Camoucat `v159.0-beta.48` → 备份 → `v159.0-beta.54` → 回滚 → `v159.0-beta.48`：**PASS (9.30s)**；语言（`nl-NL`）、时区（`Europe/Amsterdam`）、种子与 Cookie 全程保留。

## 4. UA、自定义配置与持久化报告

- 身份仅在创建、显式重随机化、显式编辑保存时写入；启动路径确定性生成参数且从不写回。
- **真实回环页实测**（HTTP `User-Agent` == JS `navigator.userAgent`）：平台、语言、`Accept-Language`、时区、核心数、屏幕（Camoucat）、品牌/UA-CH（Chromium）、`navigator.webdriver=false` 均生效且可编辑切换。
- **完整重启持久化**（`TestRealAppLocalAPIAndRestartPersistence`）：通过真实 `localapi` HTTP 完成 `start` → `tabs` POST（`#localapi` hash 保留）→ `cookies` PUT/GET → `tabs/close` → `stop`，随后关闭并重新打开 `App`、`profiledb` 与 `Supervisor`，种子、备注与 `openBlankPage` 保持完全一致（Chromium 0.42s、Camoucat 2.51s）。
- **已记录的上游内核行为差异（不打补丁）**：
  - Camoucat：`navigator.languages` 固定返回 `[主语言]`（HTTP `Accept-Language` 仍含完整列表）；标准版 `CrossOSRendering=false`。
  - Camoucat：在 `SIGKILL` 崩溃重启前后，`getImageData` 像素哈希保持一致（`577985953`），但 `toDataURL()` 编码哈希每次启动不同（`102941296 → 774555340` / `4129118727 → 3290215022`）。
  - Chromium：不启用 `--fingerprint` 时 `--lang` 不生效。

## 5. 崩溃、下载、代理与并发压力测试报告

| 测试项 | Fingerprint Chromium `158.0.8127.107` | Camoucat `v159.0-beta.54` |
|---|---|---|
| 50 次连续启停 | **50/50 通过**，0 失败，均值 **0.29s** | **50/50 通过**，0 失败，均值 **0.16s** |
| 并发存活与独立停止 | **5/5、10/10、20/20** 全部存活 | **5/5、10/10** 全部存活 |
| `SIGKILL` 异常退出恢复 | **PASS (2.59s)**：`state=failed exitCode=-1`、`CleanupUnconfirmed=false`、重启后全身份与 canvas 哈希一致（强杀前 1.5s 写入的 Cookie 未刷盘） | **PASS (6.34s)**：`state=failed exitCode=-1`、`CleanupUnconfirmed=false`、Cookie 存活、身份与 `getImageData` 一致 |
| 多标签导航 + 关闭隔离 | **PASS**（2 标签并发加载、关其一另一存活） | **PASS** |
| 32 KiB 附件下载 SHA-256 | **PASS**（`743ef50a8a4a07d9`） | **PASS**（`743ef50a8a4a07d9`） |
| 代理断开阻断（无直连泄漏） | **PASS** | **PASS** |
| 代理同端口重连恢复 | **PASS**（命中 `9 → 11`） | **PASS**（命中 `7 → 9`） |
| 认证代理桥接（正确放行/错误拒绝） | **PASS**（第五轮） | **PASS**（第五轮） |
| 8h / 24h 长时间运行 | **按用户指示不执行** | **按用户指示不执行** |

## 6. 新旧架构同条件性能对比报告

环境：同一台 Linux x86_64（4 vCPU、15 GiB RAM、Ubuntu 24.04.5 LTS），隔离 `net`/`pid`/`mnt` 命名空间（`lo` 启用，`sit0@NONE` 保持 `DOWN` 且无地址无默认路由），浏览器正常沙箱开启，`Xvfb` 1920×1080×24 96 DPI、`openbox`、`zh-CN` 浅色主题。3 组交替配对（L/W、W/L、L/W），启动后静置 5s，每 0.5s 采样 6s。

| 指标（3 次中位数） | 旧版 Electron (`229d6b4c`) | 新版 Wails + Go (`be0a8366`) | 变化 |
|---|---|---|---|
| 首次窗口出现耗时 | **1,147.4 ms** (1147.4 / 1161.3 / 1108.9) | **223.5 ms** (230.3 / 220.1 / 223.5) | **−80.5%（5.1× 更快）** |
| 优雅关闭耗时 | **118.7 ms** (118.4 / 118.7 / 120.7) | **19.9 ms** (19.6 / 19.9 / 19.9) | **−83.2%（6.0× 更快）** |
| 主进程 RSS | **322.9 MiB** (322.8 / 324.4 / 322.9) | **159.0 MiB** (159.2 / 159.0 / 158.4) | **−50.8%（−163.9 MiB）** |
| 渲染/引擎子进程 RSS | **661.8 MiB** (660.2 / 661.8 / 664.8) | **205.1 MiB** (205.1 / 205.6 / 204.9) | **−69.0%（−456.7 MiB）** |
| 进程树观察总 RSS | **986.3 MiB** (983.0 / 986.3 / 987.8) | **364.3 MiB** (364.3 / 364.6 / 363.3) | **−63.1%（−622.0 MiB）** |
| 进程数量 | **7** | **3** | **−4 进程** |
| 空闲 CPU（6s 窗口） | **0.000 cores** (0.00 / 0.01 / 0.00 s) | **0.015 cores** (0.09 / 0.08 / 0.09 s) | 软件渲染下 WebKitGTK 略高 |
| 关闭后残留进程 | **0 / 3** | **0 / 3** | 均干净退出 |
| 应用体积 | **316 MiB** Electron dist + **60 MiB** `roxy-ui` | **27 MiB** 单二进制（依赖系统 WebKitGTK；`dist` **1.1 MiB**） | **−92.8%** |

**局限说明**：本组数据仅衡量空工作台静态场景（默认首页分别为旧版环境列表与新版内核管理）；共享内存页在 RSS 求和中可能重复计入；不能替代 Windows WebView2 或多浏览器真实负载下的实测。

## 7. 原生视觉截图验证

- 在 clean 提交 `be0a8366` 构建的 Linux 原生二进制上执行 `capture.py --include-proxies --include-extension-migration --include-catalogs --include-local-api`：
  - **20/20 张捕获**（10 路由 × light/dark，1448×960，scale 1，zh-CN），`errors: []`、`cleanupErrors: []`。
  - 人工核阅 `profiles-light.png`、`kernels-dark.png`、`proxies-light.png`、`localapi-dark.png`：侧栏、顶栏、主题配色及新增按钮（`检查更新`、`清理下载缓存`、`批量创建环境`、`导入配置`、`测试全部代理 IP`）均正常渲染；发现并修正 `proxies/labels.ts` 一处过时文案。
  - 说明：在 overlayfs `/tmp` 上运行截图时 `profiles-light.png` 显示 `无法核实本地标签和已保存的启动时间`（因容器 `/tmp` overlayfs `st_dev` 不一致导致 `workspacecatalog` 安全拒绝；在 tmpfs/ext4/NTFS 等标准文件系统下正常打开）。

## 8. 自动化测试汇总

- **Go**：`TMPDIR=/dev/shm/ob-test go test -race -tags legacyinterop ./...` → **24/24 包 PASS**。
- **静态检查与绑定**：`go vet ./...`、`GOOS=windows go vet ./...`、`GOOS=darwin go vet ./...`、`go run -tags bindings .` → 全部通过。
- **前端**：`npm run build`（`tsc --noEmit` + Vite）、`npm test`（16/16）、`npm run test:ui`（2/2）、全量模块 DOM 测试（含 `round4-dialogs` 6/6、`proxy-ui` 6/6，后批 **128/128 PASS**）→ 全部通过。

## 9. 未解决问题、风险与边界清单

1. **8h / 24h 长时间稳定性测试**：按用户指令跳过，未标记通过。
2. **Camoucat 版本成熟度**：官方仅发布 beta 分支（`v159.0-beta.*`），无正式 GA 版本；默认更新逻辑不把预发布当作正式更新；macOS 上游 `.app` 为 ad-hoc 签名未公证。
3. **Fingerprint Chromium `150.0.7871.186` 上游缺陷与 macOS 缺包**：默认 canvas 伪装下 `getImageData` 挂死渲染器（`158.0.8127.107` 已修复）；上游 `158/150/144` 无 macOS arm64 发行包。
4. **正式代码签名与公证**：Windows 非提权 Camoucat（CI `53293452047`）与 macOS `15.8.3` ARM64 原生 Camoucat（CI `53292185915`）已实跑通过；已新增 fail-closed 签名脚本与手动工作流，因缺少官方 Authenticode `.pfx` 与 Apple Developer ID `.p12`/公证凭据，无法在此签发正式签名包。
5. **旧版生产数据与禁用功能**：已完成 `OBE1` 纯 Go 解密（含 Node `credential-crypto.js` 互操作）与家族隔离 `stage-data-dir` 迁移工具；因缺少用户真实生产 DB 与 Electron `safeStorage`（`OBS1` 系统密钥环）原宿主环境，尚未对真实生产库执行迁移。窗口同步、AI Agent、模板商城、任务管理、我的模板、Skill 管理及跨团队“转移中”维持显式禁用。
6. **物理操作系统重启**：已在软件层通过完整 `App` + `profiledb` 重启、`SIGKILL` 崩溃恢复及 `TestRealDualKernelRebootSimulation` 模拟重启（Chromium 2.56s / Camoucat 6.47s）验证持久化；物理重启无法在远程 VM / 临时 CI 执行。
7. **安全提醒**：此前用户在对话中提供的 GitHub token 未写入仓库或配置文件，建议任务结束后及时在 GitHub 轮换撤销。
