# 原任务 30 项验收对照（开发预览，未签署整体完成）

第九轮 `/goal` 专项见[第九轮接续记录](RESUME-2027-01-02.zh-CN.md#第九轮接续goal-专项落地与跨平台实测)；第八轮审查修复与短周期双内核复测见[第八轮接续记录](RESUME-2027-01-02.zh-CN.md#第八轮接续深度审查修复与短周期双内核复测)。

本页按原验收编号整理；同一行的编号共享证据，但不互相替代。**部分**表示有具体实现或实测，不表示整个要求通过。以链接所写的确切提交、平台、内核和数据为准，不将旧提交的安装包或截图当作今后提交的测试。暂不建议把旧版用户切换到此预览。

| 原编号 / 验收 | 当前证据 | 尚缺或边界 |
|---|---|---|
| 1、4、5 前端、原版外观/流程、全业务 | 部分。React/TS/Vite 完整接线 Wails 绑定；`shell-ui.test.mjs` 已断言 `窗口同步`、`AI Agent`、`模板商城`、`任务管理`、`我的模板`、`Skill 管理` 维持 `disabled` 且点击零导航，`ProfileGroupPage.tsx:356` 保持 `transfer` 禁用；`53292185871` 视觉对比通过 | 多语言、有数据弹窗截图对齐仍需补充；云端/AI/同步/RPA 维持显式禁用 |
| 2、3 桌面运行、Go 核心 | Linux/Windows/macOS 主窗口与 Go 后端接管均通过；全部 24 个 Go 包 `-race -tags legacyinterop`、三平台 `go vet`、`darwin/arm64` 集成测试编译与绑定生成通过；CI `53293451969`（Ubuntu + Windows）通过 | macOS 预览仍未观察 AX WebArea；活动环境使用修订式 JSON 文件存储，标签/启动时间使用 SQLite |
| 6、7、8、19 两内核接入、可启动停止及真实运行 | **Linux x86_64 双内核全链路通过**；**macOS `15.8.3` ARM64 原生 Camoucat 通过**（[53292185915](https://github.com/zhu748/OpenBrowser/actions/runs/53292185915)，85.86s，含 custom UA、BiDi 标签/Cookie、重启、`SIGKILL`）；**Windows 非提权 Camoucat 通过**（[53293452047](https://github.com/zhu748/OpenBrowser/actions/runs/53293452047)，138.65s，`obstd` `Medium Mandatory Level`，含默认 UA 与生命周期） | Camoucat 官方仅发布 beta（上游 macOS `.app` 为 ad-hoc 未公证）；`adryfish/fingerprint-chromium` 无 macOS arm64 158/150/144 发行包 |
| 9、10、11、12、23 随机 UA、自定义能力、持久性、不支持项、配置恢复 | **已实测通过**：Linux 双内核与 macOS ARM64 Camoucat 均实测页面读到 UA/平台/语言/时区/核心数/屏幕；**完整 App + `profiledb` 重启**、**`SIGKILL` 崩溃恢复**与 **`TestRealDualKernelRebootSimulation` 模拟 OS 重启**（Chromium 2.56s / Camoucat 6.47s）均通过 | 物理操作系统重启无法在远程 VM / 临时 CI 执行；Camoucat 单语言 `navigator.languages` 与 `toDataURL` 噪声系上游行为未打补丁 |
| 13、14、15、16 最新十个、下载、更新回退、多版本 | **真实双版本备份→升级→回滚已通过**（`fp-chrom-150 ↔ fp-chrom-158` 与 `camoucat-48 ↔ camoucat-54`）；修复 `profilebackup` Chromium 顶层锁符号链接；SemVer `CompareTags` 与 `RemovePreviewKernel` 锁已修复 | Chromium `150.0.7871.186` 上游 `canvas.getImageData` 挂死（建议默认 158+）；Camoucat beta 不作为正式稳定版计入更新提醒 |
| 17 数据迁移 | 部分。分组名称导入、只读 SQLite 检查、**纯 Go `OBE1` 解密与真实 Node `credential-crypto.js` 互操作**、`inspect-obe1` 与家族隔离 `stage-data-dir`（修复 Windows `RUNNER~1` / macOS `/var→/private/var` 路径重叠缺陷，已过 CI）全部通过 | 缺少用户真实生产 DB 与 Electron `safeStorage`（`OBS1` 系统密钥环）原宿主环境，不能宣称已完成真实生产库无损迁移 |
| 18、20、21 崩溃隔离、连续启停、短并发 | **已通过**：Linux 双内核各 **50/50 连续启停（0 失败）**、**5/10/20** Chromium / **5/10** Camoucat 并发（第八轮 6/6）；Linux 双内核与 macOS ARM64 Camoucat 均通过真实 **`SIGKILL` 异常退出清理确认与重启** | 物理宿主断电不可外推；Windows 短并发仍待目标机验收 |
| 22 8/24 小时连续运行 | **按用户指示不执行**，不标记通过 | 专机验收脚本 `OPENBROWSER_TEST_FP_SOAK=8h` 保留 |
| 24 新旧同条件性能 | **已完成同机 3 组交替配对实测**：首次窗口 **1147.4 → 223.5 ms**；关闭 **118.7 → 19.9 ms**；总 RSS **986.3 → 364.3 MiB**；进程 **7 → 3**；独立二进制 **27 MiB** vs Electron dist **316 MiB** | 仅覆盖空工作台静态场景，不包含 Windows WebView2 或浏览器负载对比 |
| 25、26、27 多轮审查/优化、清理旧依赖 | 已完成 9 轮审查修复；新预览运行时不依赖 Electron/Node 后端 | 保留 `Browserapp/` 旧入口供回退对照；`crates/` 去留按 [ADR](../rust-core-decision.md) 执行 |
| 28、29、30 Windows 安装、其他平台和文档 | Windows x64 未签名 NSIS 安装包已通过（[53292185811](https://github.com/zhu748/OpenBrowser/actions/runs/53292185811)，artifact `18462994727`，`sha256:c5dfc63e…e834`）；已新增 **fail-closed 正式签名脚本、文档与手动工作流**（`Sign-ReleaseBinary.ps1`、`sign-and-notarize.sh`、`wails-signed-release.yml`、`CODE-SIGNING.zh-CN.md`） | 缺少正式 Authenticode `.pfx` 与 Apple Developer ID `.p12`/公证凭据，无法签发真实正式签名包 |

**接手下一项时**，先核对目标分支 tip 和工作区，读相应证据里记录的原始 run/job、artifact、版本与限制。新原生复测如失败，保留首次失败阶段和未执行步骤；只有新观察能更新本表的结论。不要改 main，不要用旧生产数据演练。

**eacd88f6 补充实证（9、10、11、12、18、20、21）**：[同一原生作业及三份原始回执对照](evidence/camoucat-short-native-eacd88f6.json)，仅确切 Ubuntu Linux amd64 Camoucat v159.0-beta.54 测试版。普通双环境生命周期 25/25；单一合成环境由严格归属证明的 pidfd 定向终止浏览器主进程后，实际确认异常退出、监督器清理并以同一环境重新打开和正常停止，13/13 阶段通过。它是**一次受控终止恢复**，不是随机崩溃、应用自身崩溃、用户浏览数据恢复或其他平台验收。普通网站外观仅两个独立环境实际默认浅色；原生深色选择控件未能确认，仍无显式浅/深切换及跨重开、另一环境不受影响的通过证据，不能据此认定功能不支持。整体作业因外观失败，不是全绿。
