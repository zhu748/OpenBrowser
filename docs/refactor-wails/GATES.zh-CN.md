# 原任务 30 项验收对照（开发预览，未签署整体完成）

第八轮审查修复与短周期双内核复测见[第八轮接续记录](RESUME-2027-01-02.zh-CN.md#第八轮接续深度审查修复与短周期双内核复测)；手工 UA、原子创建与 Linux 进程回收见[第七轮接续记录](RESUME-2027-01-02.zh-CN.md#第七轮远端接续)。

本页按原验收编号整理；同一行的编号共享证据，但不互相替代。**部分**表示有具体实现或实测，不表示整个要求通过。以链接所写的确切提交、平台、内核和数据为准，不将旧提交的安装包或截图当作今后提交的测试。暂不建议把旧版用户切换到此预览。

| 原编号 / 验收 | 当前证据 | 尚缺或边界 |
|---|---|---|
| 1、4、5 前端、原版外观/流程、全业务 | 部分。React/TS/Vite 完整接线 18 个此前遗漏在 `main.tsx` 的 Wails 绑定，并新增环境复制、JSON 配置导出/导入与代理批量测试。最新 [be0a8366 原生 Linux 20/20 截图](FINAL-REPORT.zh-CN.md)（10 路由 × 浅/深，1448×960，零错误/零清理错误）保留原布局、配色与导航；[先前两平台原生视觉证据](evidence/native-visual-2ca06b58.json)涵盖 40 张空状态 | 多语言、有数据弹窗截图对齐仍需补充；旧版云端跨团队转移、AI Agent、窗口同步、RPA 模板/任务/Skills 维持显式禁用。不能宣称像素一致或云业务等价 |
| 2、3 桌面运行、Go 核心 | 已在 Linux/Windows 验证主窗口运行与 Go 后端接管（含 [macOS 15.8.3 ARM64 构建及窗口启停](evidence/macos-native-76f4842d.json)）；全部 24 个 Go 包 `-race -tags legacyinterop`、三平台 `go vet` 与 Wails 绑定生成均通过。`OpenBrowser-preview` Linux 单二进制 27 MiB | macOS 仍未观察到 AX WebArea 与实际内核运行；活动环境使用修订式 JSON 文件存储，标签/启动时间使用 SQLite（未宣称全量合并为单一 SQLite） |
| 6、7、8、19 两内核接入、可启动停止及真实运行 | **Linux x86_64 双内核真实全链路已通过**（`Fingerprint Chromium 158.0.8127.107` & `Camoucat v159.0-beta.54`）：启动/停止、BiDi/CDP 标签页与 `#fragment`、Cookie 往返、扩展加载/卸载（Chromium）、32 KiB 附件下载 SHA-256 校验、HTTP/认证代理桥接、代理断开阻断（无直连泄漏）与同端口重连、`localapi` HTTP 端到端。Windows 见[Windows](evidence/native-loopback-d1c53618.json) | 非全平台/全版本认证。Camoucat 当前官方仅发布 beta；Windows 非提权 Camoucat 与 macOS 内核启动仍待目标机验证 |
| 9、10、11、12、23 随机 UA、自定义能力、持久性、不支持项、配置恢复 | **已实测通过**（[最终报告](FINAL-REPORT.zh-CN.md)）：两内核身份结构化持久化、创建/显式重随机/编辑保存、环境复制（可选保留或重随机）、配置导出/导入（不支持字段如 `deviceMemory`/`webglVendor` 显式列出）。真实页面读到 UA/平台/语言/时区/核心数/屏幕；**完整 App + `profiledb` 关闭重启后种子与元数据不变**；`SIGKILL` 异常退出重启后身份字段不变 | Camoucat `navigator.languages` 固定单语言且 `toDataURL` 重启间带噪声而 `getImageData` 保持一致（`577985953`），均系上游行为未打补丁；物理重启操作系统未单独实测 |
| 13、14、15、16 最新十个、下载、更新回退、多版本 | **真实双版本备份→升级→回滚已通过**（`fp-chrom-150 ↔ fp-chrom-158` 与 `camoucat-48 ↔ camoucat-54`）：修复 `profilebackup` 因 Chromium 顶层 `SingletonLock`/`SingletonCookie`/`SingletonSocket` 符号链接导致真实备份失败的缺陷；Cookie 与指纹均跨版本保留；SemVer `CompareTags` 与 `RemovePreviewKernel` 锁已修复 | 真实桌面仍需关注 Chromium `150.0.7871.186` 上游 `canvas.getImageData` 伪装挂死缺陷（`158.0.8127.107` 已修复，建议默认 158+）；Camoucat beta 不作为正式稳定版计入更新提醒 |
| 17 数据迁移 | 部分。分组名称导入与只读 SQLite 检查已实测（见 [USER-GUIDE.zh-CN.md](USER-GUIDE.zh-CN.md)）；新增便携配置 JSON 导出/导入（不含目录、Cookie 与代理密码，显式上报不支持字段与缺失引用） | 旧版加密 Cookie、扩展安装包、完整历史目录及账户数据库仍不自动迁入，禁止覆盖用户原始数据 |
| 18、20、21 崩溃隔离、连续启停、短并发 | **已通过**：双内核各 **50/50 连续启停（0 失败）**（Chromium 均值 0.29s，Camoucat 均值 0.16s）；**5/10/20** Chromium / **5/10** Camoucat 并发存活且独立停止互不影响；双内核真实 **`SIGKILL` 异常退出观察、清理确认（`CleanupUnconfirmed=false`）及同环境重启验证**通过 | 物理宿主断电或随机崩溃不可外推；Windows 短并发仍待目标机验收 |
| 22 8/24 小时连续运行 | **按用户指示不执行**，不标记通过；短并发与 50 次启停不替代时长测试 | 专机验收脚本 `OPENBROWSER_TEST_FP_SOAK=8h` 保留 |
| 24 新旧同条件性能 | **已完成同机 3 组交替配对实测**（Ubuntu 24.04 x64 4c15G、隔离 net/pid/mnt 命名空间、普通沙箱开启、`Xvfb` 96 DPI）：首次窗口 **1147.4 ms → 223.5 ms（−80.5%）**；关闭 **118.7 ms → 19.9 ms（−83.2%）**；总观察 RSS **986.3 MiB → 364.3 MiB（−63.1%）**；进程数 **7 → 3**；Electron dist **316 MiB** vs Wails 二进制 **27 MiB**。详见[最终报告](FINAL-REPORT.zh-CN.md) | 仅覆盖空工作台静态场景（默认路由不同，共享页可能重复计入 RSS，WebKitGTK 软件渲染空闲 CPU ~0.015 核 vs Electron ~0.000 核）；不包含 Windows WebView2 或浏览器负载对比 |
| 25、26、27 多轮审查/优化、清理旧依赖 | 已完成 6 轮深度审查修复（含 `main.tsx` 漏接 18 个绑定、`localapi` 5s `WriteTimeout` 截断慢启动、`profilebackup` Chromium 锁符号链接阻塞备份、`proxybridge` TLS/IPv6/POST 等）；新预览运行时完全不依赖 Electron/Node 后端 | 因未做生产全量切换与云功能迁移，保留 `Browserapp/` 旧入口供回退与对照；`crates/` 去留按 [ADR](../rust-core-decision.md) 执行 |
| 28、29、30 Windows 安装、其他平台和文档 | 已整理 [FINAL-REPORT.zh-CN.md](FINAL-REPORT.zh-CN.md)、[ARCHITECTURE.zh-CN.md](ARCHITECTURE.zh-CN.md)、[USER-GUIDE.zh-CN.md](USER-GUIDE.zh-CN.md) 与 [RESUME-2027-01-02.zh-CN.md](RESUME-2027-01-02.zh-CN.md)；随后通过 `[verify-preview-installer]` 触发最新 Windows x64 未签名 NSIS 安装包构建与上传 | 目标实机安装签名、正式 Release 与 macOS 内核实跑不在本轮完成范围 |

**接手下一项时**，先核对目标分支 tip 和工作区，读相应证据里记录的原始 run/job、artifact、版本与限制。新原生复测如失败，保留首次失败阶段和未执行步骤；只有新观察能更新本表的结论。不要改 main，不要用旧生产数据演练。

**eacd88f6 补充实证（9、10、11、12、18、20、21）**：[同一原生作业及三份原始回执对照](evidence/camoucat-short-native-eacd88f6.json)，仅确切 Ubuntu Linux amd64 Camoucat v159.0-beta.54 测试版。普通双环境生命周期 25/25；单一合成环境由严格归属证明的 pidfd 定向终止浏览器主进程后，实际确认异常退出、监督器清理并以同一环境重新打开和正常停止，13/13 阶段通过。它是**一次受控终止恢复**，不是随机崩溃、应用自身崩溃、用户浏览数据恢复或其他平台验收。普通网站外观仅两个独立环境实际默认浅色；原生深色选择控件未能确认，仍无显式浅/深切换及跨重开、另一环境不受影响的通过证据，不能据此认定功能不支持。整体作业因外观失败，不是全绿。
