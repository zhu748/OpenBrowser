# 原任务 30 项验收对照（开发预览，未签署整体完成）

本页按原验收编号整理；同一行的编号共享证据，但不互相替代。**部分**表示有具体实现或实测，不表示整个要求通过。以链接所写的确切提交、平台、内核和数据为准，不将旧提交的安装包或截图当作今后提交的测试。暂不建议把旧版用户切换到此预览。

| 原编号 / 验收 | 当前证据 | 尚缺或边界 |
|---|---|---|
| 1、4、5 前端、原版外观/流程、全业务 | 部分。React/TS/Vite 预览可操作窗口、分组、内核和安全的本地元数据；[两平台原生视觉证据](evidence/native-visual-2ca06b58.json)覆盖两种主题下 40 张真实 Wails 窗口空状态，28 组可和旧版页面截图比较。两侧截图取得方法不同：原版[基线脚本](../../desktop/frontend/scripts/baseline-legacy.mjs)读取 Electron 渲染页面，不证明旧版通过普通 X11 窗口/进程验收 | 多语言、有数据页面、表单和弹窗未全部对齐；12 个实测视图没有合适的原版配对。现有插画授权不能从代码可读推出，不能宣称像素一致或全功能 |
| 2、3 桌面运行、Go 核心 | 部分。原生 Windows 和 Linux 窗口实测；已有 Go 负责安装、进程、环境存储和 SQLite 标签等，见[架构](ARCHITECTURE.zh-CN.md) | Go/WEBVIEW 的部分功能能运行不等于旧应用所有业务已接管。活动环境仍有修订式文件存储，未声称全改 SQLite |
| 6、7、8、19 两内核接入、可启动停止及真实运行 | 已在不同合格平台实测：Windows Fingerprint Chromium 和隔离 Ubuntu Camoucat，分别见[Windows](evidence/native-loopback-d1c53618.json)、[Ubuntu](evidence/camoucat-summary-d1c53618.json) | 不是同机、全平台或全版本通过。正常沙箱下[Ubuntu 22.04 Chromium](evidence/chromium-jammy-runtime-88765b88.json)第一轮启动、存活和停止已证实；第二轮被安装完整性核验拒绝，尚未调用启动。Windows Camoucat 需要普通账户环境 |
| 9、10、11、12、23 随机 UA、自定义能力、持久性、不支持项、配置恢复 | 部分。环境精确绑定、显式本地启动页偏好、数据库标签等有核对，未证实的运行时能力不冒充已应用。Ubuntu 两次同环境启动仅测得[默认 HTTP/JS UA](evidence/native-loopback-bdab52c6.json) | 两种内核的随机/自定义 UA 未通过验收。保存字段或原生帮助信息不证明网页生效；不能用默认 UA、纯单测或重复启动替代完整的重启系统、异常恢复和升级后的配置观察 |
| 13、14、15、16 最新十个、下载、更新回退、多版本 | 部分。按当前平台最多十个适配版本，显式 beta，不用无效项补满；[四格官方版本安装/绑定测试](evidence/version-pair-d1c53618.json)覆盖两个平台、两个内核、不同版本共存、回退并重开元数据 | 精确安装代已可查询当前活动/归档窗口引用数，但这不检查备份、模板或进程，零引用不代表可删除。这四格不启动内核、不证明降级后的浏览数据兼容；Camoucat 测试版不能当成稳定版。安装逻辑字节、缓存逻辑字节、物理占用和可回收空间不同 |
| 17 数据迁移 | 部分。[f78f5b8e 原生 GTK 两分组名称导入](evidence/native-migration-chooser-f78f5b8e-evidence.json)已真实通过 11/11：独立冻结 SQLite/暂存目录选择、两个 Open、精确审核与显式添加、两分组/零环境读回、正常退出后同配置重开、存储 SHA 相同和三合成源文件不变。单条合格旧元数据创建全新空独立环境及幂等回执已实现，见[实际使用边界](USER-GUIDE.zh-CN.md) | 仅 Ubuntu x64 zh-CN 浅色的合成分组名称验收；单条旧元数据→新空环境的整段原生 UI 尚需单列，不传旧 Cookie、登录凭据、历史和浏览器目录，不等于全量无损迁移。旧 GTK 失败记录 [88765b88](evidence/native-migration-chooser-88765b88-evidence.json)、[76f4842d](evidence/native-migration-chooser-76f4842d-evidence.json)保留；独立合成 SQLite 编码/回读试验不等于生产库全面切换 |
| 18、20、21 崩溃隔离、连续启停、短并发 | 两个确切内核各有 **50 次实际启停**。Ubuntu Camoucat 有[5/10 同时运行和独立停止](evidence/camoucat-concurrency-summary-32eb1db9.json)；20 档资源门拒绝；[Windows 容量检查](evidence/windows-capacity-33604adc.json)没有启动浏览器 | [Ubuntu Camoucat 一次受控异常退出及同环境重开](evidence/abnormal-exit-eacd88f6.json)已实测，不能外推到偶发崩溃或别的平台。Windows Chromium 短并发以及双方多标签、下载、代理断开重连没有完整通过证据 |
| 22 8/24 小时连续运行 | **按用户指示暂缓**，不等待、不执行、不标记通过；短并发和 50 次启动不是时长替代品 | 专机验收程序保留。恢复此项需要单独的真实连续运行记录 |
| 24 新旧同条件性能 | [修正旧版最终文档标题后的 Ubuntu Jammy 实测](evidence/native-performance-linux-jammy-f78f5b8e.json)及[之前尝试](evidence/native-performance-linux-jammy-attempt3-33604adc.json)均只尝试旧程序启动 1 次，没有满足归属与可见性检查的真实窗口；有效配对 0 | 没有可发布的启动/RSS/CPU 加速比。不能把另一次 Wails 单方数据与失败旧程序相除。[SQLite 读取分配量优化](../../desktop/internal/workspacecatalog/READ-PROOF-BENCHMARK.md)有同机前后结果，但不是整应用的启动、CPU 或 RSS 对比 |
| 25、26、27 多轮审查/优化、清理旧依赖 | 多轮修复和重复回归已进行；开发预览不依赖旧 Electron/Node 后端；[接续记录](RESUME-2027-01-01.zh-CN.md)含修复和剩余问题 | 未达业务并行验收与切换门槛，保留原入口和用户数据。不能为了“清理”删除仍被旧版依赖的模块 |
| 28、29、30 Windows 安装、其他平台和文档 | [可核对的 Windows 包和使用说明](USER-GUIDE.zh-CN.md)、[架构](ARCHITECTURE.zh-CN.md)、[恢复点工具](../../desktop/cmd/legacy-snapshot/README.md)、[逐阶段证据](RESUME-2027-01-01.zh-CN.md) | 实际 Windows 安装包验证按具体版本列示；不是签名、正式 Release 或目标实机全验。其余平台与两内核需分别验，交叉构建不等于运行；整体文档及验收仍随迁移更新 |

**接手下一项时**，先核对目标分支 tip 和工作区，读相应证据里记录的原始 run/job、artifact、版本与限制。新原生复测如失败，保留首次失败阶段和未执行步骤；只有新观察能更新本表的结论。不要改 main，不要用旧生产数据演练。

**eacd88f6 补充实证（9、10、11、12、18、20、21）**：[同一原生作业及三份原始回执对照](evidence/camoucat-short-native-eacd88f6.json)，仅确切 Ubuntu Linux amd64 Camoucat v159.0-beta.54 测试版。普通双环境生命周期 25/25；单一合成环境由严格归属证明的 pidfd 定向终止浏览器主进程后，实际确认异常退出、监督器清理并以同一环境重新打开和正常停止，13/13 阶段通过。它是**一次受控终止恢复**，不是随机崩溃、应用自身崩溃、用户浏览数据恢复或其他平台验收。普通网站外观仅两个独立环境实际默认浅色；原生深色选择控件未能确认，仍无显式浅/深切换及跨重开、另一环境不受影响的通过证据，不能据此认定功能不支持。整体作业因外观失败，不是全绿。
