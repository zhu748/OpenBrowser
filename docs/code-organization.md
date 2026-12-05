# 代码分类与维护入口

## 维护者导航：先找到源码，再决定改动范围

| 要改什么 | 首选入口 | 不要直接改 |
| --- | --- | --- |
| 默认工作台的页面、业务组件和表格 | `Browserapp/frontend/src/workbench/`；跨组件的表格请求规则见 `Browserapp/rebuild/workbench-table.mjs` | `Browserapp/frontend/workbench/` 的固定构建输入、`Browserapp/roxy-ui/` 的生成结果 |
| 独立 Vue 界面及工作台内嵌的 Vue 页面 | `Browserapp/frontend/index.html`、`Browserapp/frontend/src/` 下的独立入口和业务目录、`Browserapp/frontend/build.mjs` | `Browserapp/frontend/dist/` 与 `Browserapp/roxy-ui/source-frontend/` 的生成结果 |
| 桌面宿主窗口和原生界面资源 | `Browserapp/main.js` 负责 Electron 接线；窗口、托盘和 Dock 的图标及配色见 `Browserapp/main/desktop-chrome.js` | 不把界面策略混进 IPC 处理器，也不要在结构重构中顺便改变权限或启动顺序 |
| 旧版兼容界面 | `Browserapp/renderer.js` 与 `Browserapp/ui/` | 不把兼容层改动误当成默认工作台修复 |
| Rust 命令和私有进程 I/O | `crates/openbrowser-core/src/main.rs` 负责命令分发，`cli_io.rs` 负责进程输入和输出 | 不在结构重构中改变控制协议、消息格式或退出行为 |
| 代码分类及发布资源核对 | `Browserapp/scripts/module-inventory.js` 按路径分类，`runtime-manifest.js` 独立定义安装包资源资格 | `docs/rebuild/evidence/` 是历史验证记录，不是现行源码 |

先运行 `npm run inventory:modules` 查看维护分类和体积；固定构建输入、生成产物、
历史证据和手写代码应分开比较。`shipped` 表示安装包资源清单是否允许该路径，
不表示该文件一定打包，也不能据此判断运行时可达性。精简代码时优先合并契约
相同的纯逻辑；接口权限、默认值或失败处理不同的路径，先用测试记录差异再决定
是否合并。

### 账号搜索分页与编辑器加载复审（2026-12-05）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 账号库搜索和分页 | `automation/account-store.js` | 同一份账号数据最多保留最近 4 组筛选结果。关键词和精确网址条件共用分页入口，按原顺序切出当前页并进行脱敏。成功写入或重载后，查询使用新数据。 |
| 窗口编辑器的账号选项 | `frontend/src/workbench/profiles/fields/LinkedAccounts.vue` | 展开选择器时读取当前账号选项。关闭编辑器后忽略尚未返回的列表请求。 |

以本轮开始前的工作区为基线。`Browserapp/scripts/benchmark-workbench-lists.js` 在 Node 24.22.3 下使用 5,000 条账号。每次读取 20 条，重复分页在两个关键词间交错。两组对照按相反顺序运行，各预热 4 批，再取 7 批的中位数。

| Node 单页读取中位数 | 基线 | 优化后 |
| --- | ---: | ---: |
| 已用过的两个关键词交错翻页 | 0.7275–0.7940 ms | 0.0125–0.0173 ms |
| 按同一精确网址翻页 | 0.0583–0.0589 ms | 0.0088–0.0135 ms |
| 每次使用新关键词 | 0.6591–0.6966 ms | 0.6480–0.7427 ms |

真实 Electron 43.8.8 使用各 5,000 条账号和关联窗口。每组计时 200 次交错搜索翻页、100 次精确网址分页和 50 次新关键词查询，逐页核对记录顺序和总数。

| Electron 请求中位数 | 基线 | 优化后 |
| --- | ---: | ---: |
| 交错搜索翻页的主进程处理 | 0.6566–0.6909 ms | 0.0251–0.0293 ms |
| 交错搜索翻页的 IPC 往返 | 1.10–1.20 ms | 0.30 ms |
| 精确网址分页的 IPC 往返 | 0.50–0.60 ms | 0.30 ms |
| 新关键词的 IPC 往返 | 0.90–1.60 ms | 1.00–1.20 ms |

测量编辑器载入和首次展开时的账号列表请求，基线 4 次载入均读取 1 次、展开均读取 1 次。优化后 8 次载入均为 0 次、展开均为 1 次。重新展开时可以读取两次操作间更新的账号。

另做两组对照，在默认窗口页打开时交替绑定和解绑。变更当前页窗口后的账号列表 IPC 往返中位数为 26.15–27.60 ms 和 27.85 ms。变更其他页窗口时为 0.90–1.15 ms 和 1.00–1.10 ms。两个场景中，每次绑定变化均触发当前窗口页刷新，账号列表主进程处理约为 0.1 ms。

账号分页与基线对照通过 5,040 次，覆盖组合筛选、跨字段关键词、空结果、翻页及发布新数据后的缓存失效。工作台构建、ESLint、Vue 类型检查、模块清单生成及 8 项真实 Electron 验收通过。10、100、1,000 条窗口各通过 7 轮桌面性能门槛。

聚合自测 285 项通过、1 项部分通过、37 项跳过、1 项失败。`selftest:videoframecopy` 的跨上下文 `ArrayBuffer` 断言在基线和优化后均返回 50，预期值为 51。

### 账号关联与代理排序复审（2026-12-05）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 账号与窗口的关联索引 | `rebuild/account-bindings.js` | 根据窗口版本记录更新受影响的账号，按保存顺序生成关联摘要。回收站窗口仍可作为账号写入的目标。窗口新增、删除或变更记录超出保留范围时重建索引。 |
| 代理列表排序 | `rebuild/routes/proxies.js`、`automation/proxy-store.js` | 路由集中定义创建时间、地区和供应商的升降序规则。存储层为同一份代理数据复用这些排序，数据变化后重新排序。无缓存的筛选只排序匹配的记录。 |

以本轮开始前的工作区为基线。`Browserapp/scripts/benchmark-workbench-lists.js` 在 Node 24.22.3 下使用 5,000 条合成记录，基线和优化后各运行 3 组。每组预热 4 批，再取 7 批的中位数。账号场景在两个账号间切换一个窗口的绑定。代理场景按创建时间读取每页 20 条。

| Node 列表读取中位数 | 基线 | 优化后 |
| --- | ---: | ---: |
| 一处绑定变化后读取账号列表 | 1.9086–2.7766 ms | 0.0242–0.0465 ms |
| 按创建时间连续翻页 | 2.5459–2.6602 ms | 0.0072–0.0090 ms |
| 更换代理数据后首次按创建时间读取 | 2.5104–2.7725 ms | 2.4539–2.4825 ms |

真实 Electron 43.8.8 通过 IPC 写入账号、已关联的窗口和代理各 5,000 条。两组对照按相反顺序运行。默认窗口页可见时，每次运行计时并核对 20 次绑定或解绑后的列表读取，以及 250 页代理的完整顺序。

| Electron 请求中位数 | 基线 | 优化后 |
| --- | ---: | ---: |
| 账号列表主进程处理 | 1.8450–1.8733 ms | 0.0871–0.0938 ms |
| 账号列表 IPC 往返 | 20.90–22.05 ms | 22.65–23.10 ms |
| 代理排序分页主进程处理 | 0.3107–0.3238 ms | 0.0345–0.0521 ms |
| 代理排序分页 IPC 往返 | 0.60–0.70 ms | 0.30–0.40 ms |

将工作台切到账号页后，用相反顺序再做两组对照。绑定变化后的账号列表主进程中位数由 1.2386–1.2416 ms 降到 0.1381–0.1464 ms，IPC 往返中位数由 1.80–1.85 ms 降到 0.70–0.75 ms，P95 由 4.0–4.2 ms 降到 2.9–3.2 ms。

基线对照通过 1,000 次账号关联与写入目标检查，以及 3,520 次代理分页与筛选检查。工作台构建、ESLint、Vue 类型检查、模块清单生成及 8 项真实 Electron 验收通过。10、100、1,000 条窗口各通过 7 轮桌面性能门槛。聚合自测 285 项通过、1 项部分通过、37 项跳过、1 项失败。`selftest:videoframecopy` 的跨上下文 `ArrayBuffer` 断言在基线和最终版本均返回 50，预期值为 51。

### 交错分页与项目名搜索复审（2026-12-05）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 筛选条件和分页顺序 | `rebuild/profile-query.js` | 每个保存窗口索引最多保留 3 组最近使用的筛选顺序。首次读取只收集当前页，再次使用同一条件时收集完整匹配顺序，供分页和窗口引用共用。窗口版本或标签、项目目录变化时丢弃旧结果。运行状态和指定 ID 的查询使用各自的候选集。 |
| 项目名搜索 | `rebuild/profile-query.js`、`rebuild/profile-index.js` | 每个项目 ID 在一次搜索中只匹配一次目录名称。列表显示与搜索共用目录的精确 ID 和数字别名查找逻辑。目录无名称时逐条检查旧窗口保存的名称。 |

以本轮开始前的工作区为基线。Node 24.22.3 夹具包含 5,000 条窗口和 100 个项目。交错分页轮流读取两个筛选条件和普通列表。项目名测试每次换一个条件，复用已建立的索引。每组先预热 4 批，再取 7 批单次查询平均耗时的中位数。

| 查询 | 基线 | 优化后 |
| --- | ---: | ---: |
| 两个筛选条件与普通列表交错分页 | 0.0971–0.1398 ms | 0.0026 ms |
| 新项目名条件匹配 | 0.2423–0.2765 ms | 0.1000–0.1126 ms |
| 单一条件连续翻页 | 0.0021–0.0023 ms | 0.0029 ms |

整套列表基准的首次筛选中位数从 0.3443–0.4194 ms 到 0.5338–0.6307 ms。预建同样的索引、每轮作废筛选与排序缓存的独立对照各计时 1,000 次，两组中位数分别从 0.2043 到 0.2133 ms 和从 0.2075 到 0.2022 ms。

真实 Electron 43.8.8 使用存入 SQLite 的 5,000 条窗口和 50 个项目。每组对照包含 200 次交错筛选、100 次普通读取和 50 次项目名查找。

| IPC 主进程处理时间中位数 | 基线 | 优化后 |
| --- | ---: | ---: |
| 两个筛选条件交错读取 | 0.2478–0.2575 ms | 0.0541–0.0628 ms |
| 项目名查找 | 0.3129–0.3271 ms | 0.1282–0.1443 ms |
| 普通列表读取 | 0.0525–0.0539 ms | 0.0598–0.0664 ms |

项目名查询的 IPC 往返 P95 在两组对照中分别从 0.9 到 1.3 ms 和从 1.3 到 2.0 ms。千条窗口的标准桌面基准各跑 20 轮，搜索、翻页、全选 P95 分别从 243.1、292.2、118.9 ms 到 214.3、264.7、132.5 ms。10、100、1,000 条窗口各通过 7 轮桌面性能门槛。

工作台构建检查、ESLint、Vue 类型检查、模块清单及 8 项真实 Electron 验收通过。4,800 次查询对照中，窗口列表、表格投影和轻量引用与基线一致。聚合自测 285 项通过、1 项部分通过、37 项跳过、1 项失败。`selftest:videoframecopy` 的跨上下文 `ArrayBuffer` 断言在基线和最终版本均返回 50，预期值为 51。

### 全选、批量菜单与窗口引用复审（2026-12-04）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 当前页全选状态 | `frontend/src/workbench/shared/tables/use-browser-table.mjs` | 先核对同顺序的行对象，常规全选走直接比较。选择项顺序不同或来自另一批对象时，仍通过 ID 判断覆盖范围。 |
| 批量操作栏 | `frontend/src/workbench/shared/tables/BrowserDataTable.vue`、`SelectionToolbar.vue`、`browser-data-table.css` | 批量操作列表随选择状态计算，完整菜单按点击组装。进入和退出动效由 CSS 处理。 |
| 批量窗口引用 | `rebuild/profile-query.js` 的 `queryProfileReferences` | 根据运行记录确定内核类型来源。未运行窗口读取保存的类型，运行中的窗口读取当前状态。 |

以本轮开始前的工作区为基线。Node 24.22.3 使用 5,000 条合成窗口，按 ID 批量读取 500 个未运行窗口。两次对照中，单次读取的运行状态构建从 500 次降到 0 次，耗时中位数从 0.096–0.108 降到 0.073–0.075 ms。基准使用 `Browserapp/scripts/benchmark-workbench-lists.js`，可传入对照的 `Browserapp` 路径。

Electron 43.8.8 桌面夹具装入 1,000 条窗口。每个页大小预热 4 次，计时 20 次交替全选与取消全选，从渲染器触发点击计到表体选中状态完成更新。两组对照按相反顺序运行。

| 每页窗口数 | 基线 DOM 更新时间中位数 | 优化后 DOM 更新时间中位数 |
| --- | ---: | ---: |
| 10 条 | 35.80–36.25 ms | 26.95–27.50 ms |
| 100 条 | 55.15–57.00 ms | 46.40–49.85 ms |
| 500 条 | 54.10–55.90 ms | 46.25–47.25 ms |

每页 500 条时，20 次操作的渲染线程脚本耗时从 31.55–32.35 ms 降到 24.49–25.57 ms。每页 100 条的直接测量中，P95 两组一升一降。

默认 10 条一页的千条窗口标准桌面基准各跑 20 轮。全选 P95 从 107.4 降到 84.6 ms，翻页从 276.6 降到 260.1 ms，搜索从 225.5 升到 245.8 ms。最终版本在 10、100、1,000 条窗口下各通过 7 轮桌面性能门槛。

工作台构建、ESLint、Vue 类型检查、模块清单和 8 项真实 Electron 验收通过。回归覆盖顺序一致与重排的选择、末页批量菜单、账号关联，以及引用查询选用运行中窗口的内核类型。`npm run selftest:all -- --skip-native` 共 285 项通过、1 项部分通过、37 项跳过、1 项失败。`selftest:videoframecopy` 的跨上下文 `ArrayBuffer` 断言在基线和最终版本均返回 50，预期值为 51。

### 搜索渲染与隐藏表刷新复审（2026-12-04）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 搜索框交互 | `frontend/src/workbench/shared/AdvancedSearch.vue` | 只在搜索回调返回待完成任务时设置加载状态。主动提交已关闭建议列表时，立即结束焦点状态。 |
| 窗口状态图标 | `frontend/src/workbench/profiles/row/ProfileInfo.vue` | 代理和账号图标只在有提示内容时创建浮层组件。图标及其菜单入口使用原有的状态数据。 |
| 普通列表与回收站切换 | `frontend/src/workbench/profiles/use-profile-table.mjs`、`frontend/src/workbench/shared/tables/use-browser-table.mjs` | 隐藏窗口表时作废在途读取，后台变更仍使缓存失效。重新显示后，通过原有的当前筛选页加载最新数据。 |

基线是本轮开始前的本地工作区。Electron 43.8.8 在 1,000 条 SQLite 窗口中切换有结果、无结果和另一组结果的搜索条件。每组预热 4 次、计时 20 次，分别记录主进程查询耗时与渲染器收到响应后的 DOM 更新时间。另一组检查在回收站保持可见时修改普通窗口，分别计数普通列表和回收站发出的读取。

| 对照项 | 基线 | 优化后 |
| --- | ---: | ---: |
| 100 条一页，虚拟滚动挂载 20 行时的空提示组件 | 40 个 | 0 个 |
| 每次普通搜索分发时输入框禁用属性的变化 | 2 次 | 0 次 |
| 回收站可见时修改 6 次普通窗口，隐藏表读取次数 | 6 次 | 0 次 |
| 同一场景下可见回收站表的读取次数 | 6 次 | 6 次 |

10 条一页时，从无结果恢复到一页窗口的 DOM 更新时间中位数从 141.75 降至 136.60 ms。100 条一页时，同一场景的基线中位数为 217.65–252.50 ms，最终版本为 259.60 ms。行从无结果重新挂载和不同结果之间切换时的墙钟耗时均有波动。

使用 `node scripts/benchmark-workbench.js --sizes 1000 --rounds 20` 做了两组标准桌面对照。搜索耗时一组略升，另一组下降。最终版本在 10、100、1,000 条窗口下各通过 7 轮性能门槛。

| 标准桌面基准 P95 | 第一组基线 → 优化后 | 第二组基线 → 优化后 |
| --- | ---: | ---: |
| 搜索 | 250.9 → 256.5 ms | 275.2 → 214.6 ms |
| 翻页 | 255.8 → 271.3 ms | 282.6 → 281.4 ms |
| 全选 | 103.0 → 115.8 ms | 113.6 → 124.8 ms |

工作台构建、ESLint、Vue 类型检查、模块清单和 8 项真实 Electron 验收均通过。回归覆盖输入法、隐藏前发出的旧响应、回收站内更新和账号提示的显示与移除。`npm run selftest:all -- --skip-native` 共 285 项通过、1 项部分通过、37 项跳过、1 项失败。失败项 `selftest:videoframecopy` 的跨上下文 `ArrayBuffer` 断言在基线和最终版本均返回 50，预期值为 51。

### 翻页菜单与批量选择复审（2026-12-04）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 窗口行快捷操作与菜单 | `frontend/src/workbench/profiles/ProfileTable.vue`、`frontend/src/workbench/profiles/profile-table-options.mjs`、`frontend/src/workbench/shared/tables/RowActions.vue` | 行内按钮复用代理检测动作定义。点开更多操作时用当前行生成完整菜单，权限过滤仍由共用逻辑处理。 |
| 当前页选择与禁选 | `frontend/src/workbench/shared/tables/use-browser-table.mjs` | 禁选 ID 使用集合查询。没有禁选行时保留空状态，避免在表头选择之后重新计算一遍选择结果。 |
| 分页多选的样式 | `frontend/src/workbench/shared/tables/BrowserDataTable.vue` | 服务端分页多选表的行和复选框直接切换选中颜色，减少同一帧启动的表格颜色过渡。 |

同一个旧版本在两次千条窗口桌面基准中，全选 P95 分别为 180.2 和 139.4 ms。本轮同时记录实际工作量和渲染线程计数。Electron 43.8.8 使用 1,000 条 SQLite 窗口，重复切换第 1 页和第 2 页，以及全选和取消全选。每个场景预热 4 次、计时 20 次。通过 Chrome DevTools Protocol 读取脚本与样式重算累计耗时，DOM 计时从渲染器触发操作到行内容或选中状态更新。

| 每页 100 条，视口内挂载 20 行 | 基线 | 优化后 |
| --- | ---: | ---: |
| 翻页时生成的完整行菜单 | 20 份 | 0 份 |
| 全选或取消全选的 DOM 更新时间中位数 | 95.00–98.75 ms | 54.70–58.35 ms |
| 20 次全选或取消全选的样式重算耗时合计 | 1,261.52–1,284.04 ms | 298.92–323.45 ms |
| 翻页的 DOM 更新时间中位数 | 272.15–274.40 ms | 262.70–276.65 ms |

最终版本每次点开单行菜单时生成 1 份完整菜单。全选时，基线在复选框、选中行和固定列上同时启动 225 个颜色过渡，最终版本在这三处启动 0 个。隐藏批量工具栏的对照中，主要的样式重算开销仍然存在，因此调整集中在表格行和复选框。

默认 10 条一页的标准桌面基准使用同样的 1,000 条窗口，各跑 20 轮。全选 P95 从 139.4 降到 114.4 ms，翻页从 279.0 降到 265.4 ms，搜索从 213.3 升到 229.4 ms。直接测量 DOM 更新时间时，10 条一页的全选或取消全选中位数从 52.30–58.25 降到 33.75 ms，翻页中位数从 128.30–144.80 到 141.40 ms。最终版本在 10、100、1,000 条窗口下各通过 7 轮桌面性能门槛。

工作台构建、ESLint、Vue 类型检查、模块清单及 8 项真实 Electron 验收均通过。工作台回归覆盖行菜单读取更新后的收藏状态、末页全选、回收站清理和滚动恢复。`npm run selftest:all -- --skip-native` 共 285 项通过、1 项部分通过、37 项跳过、1 项失败。`selftest:videoframecopy` 的跨上下文 `ArrayBuffer` 断言在优化前和优化后均返回 50，预期值为 51。

```sh
cd Browserapp
node scripts/benchmark-workbench.js --sizes 1000 --rounds 20
node scripts/benchmark-workbench.js --sizes 10,100,1000 --rounds 7
```

### 单行更新与关联索引复审（2026-12-03）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 默认窗口表和项目详情 | `frontend/src/workbench/profiles/operations/profile-operations.mjs`、`rebuild/workbench-table.mjs` | 采用服务器返回的顺序，按 ID 匹配上次加载的记录。保存版本和表格数据都相同的行复用原对象，运行状态或目录字段变化时应用当前结果。 |
| 行内打开操作 | `frontend/src/workbench/profiles/BrowserOpenControl.vue` | 打开控件读取当前行和当前状态，行替换后能得到新数据。移除没有提示内容的组件外壳。 |
| 代理、标签与平台网址 | `rebuild/profile-index.js` | 三类关联按需构建，按各自字段失效。窗口改名影响同一代理下的名称展示，改标签更新标签绑定。活动窗口集合变化时随窗口索引重建。 |

以本轮开始前的本地工作区为基线。Electron 43.8.8 和 SQLite 夹具包含 1,000 条窗口，每页 100 条。通过正常保存接口修改视口内一个窗口的名称，记录这次更新引起的窗口信息组件更新次数。另用 Node 24.22.3 和 5,000 条合成窗口测量标签读取，每次对照先预热 4 批，再取 7 批单次操作耗时的中位数。

| 操作 | 基线 | 优化后 |
| --- | ---: | ---: |
| 修改一条窗口名称，更新的视口窗口信息组件 | 20 个 | 1 个 |
| 窗口索引已就绪，首次读取标签绑定 | 0.896–1.985 ms | 0.471–0.581 ms |
| 代理关联窗口改名后读取已有标签绑定 | 0.848–1.060 ms | 0.018–0.079 ms |

单行保存到 DOM 更新的中位数从基线的 126.65–136.60 ms 降到最终版本的 98.50 ms，包含持久化和界面更新。三类关联在同一次测试中首次全部读取时，从 0.781 ms 到 0.838 ms。

10 条一页的原生滚动试验做了两组交叉对照。渲染器内翻页中位数分别从 154.60 到 155.40 ms、从 160.15 到 166.60 ms。两种方式的布局次数接近，小页切换试验已撤回。最终版本的常规桌面测试在 10、100、1,000 条窗口下各通过 7 轮性能门槛。千条窗口各 20 轮对照中，搜索、翻页、选择的整段交互 P95 分别从 243.5、293.4、152.7 ms 到 233.4、295.0、180.2 ms。另一组直接读取 DOM 的测量中，翻页耗时有所上升。

工作台构建、ESLint、Vue 类型检查和 8 项真实 Electron 验证均通过，其中包括列表滚动恢复和打包目录启动。`npm run selftest:all -- --skip-native` 共 285 项通过、1 项部分通过、37 项跳过、1 项失败。失败项 `selftest:videoframecopy` 的跨 realm `ArrayBuffer` 断言在基线也可以复现。

```sh
cd Browserapp
node scripts/benchmark-workbench-lists.js /path/to/baseline/Browserapp
node scripts/benchmark-workbench-lists.js
node scripts/benchmark-workbench.js --sizes 10,100,1000 --rounds 7
node scripts/benchmark-workbench.js --sizes 1000 --rounds 20
```

### 大页表格与少量窗口读取复审（2026-12-03）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 默认窗口表、项目详情和回收站 | `frontend/src/workbench/shared/tables/BrowserDataTable.vue`、`use-browser-table.mjs` | 这些页面显式采用后端分页的行顺序。全选按当前页的窗口 ID 集合计算，虚拟滚动配置在视图更新期间复用。需要本地排序的页面使用组件默认模式。 |
| 窗口筛选 | `rebuild/profile-query.js` | 候选顺序已经就绪时，首次筛选只收集请求的那一页。相同筛选首次复用时再收集完整匹配顺序，后续请求直接取页。保存版本或目录变化时重新计算。 |
| 已打开窗口与兼容界面的批量状态 | `engine/profile-revisions.js`、`rebuild/routes/profiles.js`、`main/profile-ipc.js` | 少量 ID 通过已有修订记录中的插入位置恢复保存顺序，密集选择直接遍历。更新窗口保留位置，删除后重建会取得新位置。 |
| 工作台 IPC 自测 | `automation/selftests/workbench-ipc-selftest.js` | 保证异步夹具在组件挂载后可控制，加入未完成检查的退出断言，并验证 500 条一页的全选和换页清除。 |

以本轮开始前的工作区为基线。Linux x86-64 上用同一 Electron 43.8.8 和 SQLite 夹具保存 1,000 条窗口，将工作台设置为每页 500 条。全选测量包含复选框事件处理和 Vue 更新 DOM，统计预热后的 10 次操作。另用 Node 24.22.3 测量 5,000 条窗口，预热 4 批后取 7 批单次操作耗时的中位数。下表中的区间来自两个方向的基准顺序。

| 操作 | 基线 | 优化后 |
| --- | ---: | ---: |
| 全选 500 条窗口，DOM 更新中位数 | 168.8 ms | 90.2 ms |
| 全选时组件执行的逐对行比较 | 125,250 次 | 0 次 |
| 连续切换升序和降序时客户端额外排序 | 4 次 | 0 次 |
| 已有排序的 5,000 条窗口换用新筛选，读取第一页 | 0.242–0.256 ms | 0.200–0.207 ms |
| 5,000 条窗口中读取 3 个已打开窗口的列表数据 | 0.110–0.140 ms | 0.050–0.061 ms |

大页基准验证了当前页的选择、取消选择、后端排序和视口虚拟滚动。全选耗时的 P95 从 181.6 ms 降到 98.6 ms，视口内渲染行数为 20。

默认每页 10 条的整段桌面交互在 10、100、1,000 条窗口下各通过 7 轮性能门槛。千条窗口另外进行了两组各 20 轮的对照。选择 P95 分别从 150.8 降到 137.2 ms、从 183.3 降到 169.9 ms。搜索和翻页的整段耗时在两组样本中有所上升，最高 325.8 ms，门槛为 1,500 ms。对照中的主进程查询处理 P95 均为 0.2–0.4 ms。

工作台构建、ESLint、Vue 类型检查和 8 项 Electron 验收通过。4,800 次列表与轻量窗口引用的对照请求结果一致。324 项无内核聚合自测中，285 项通过、1 项部分执行、37 项跳过、1 项失败。唯一失败项 `videoframecopy` 在本轮基线复现了同一断言。

```sh
cd Browserapp
node scripts/benchmark-workbench-lists.js /path/to/baseline/Browserapp
node scripts/benchmark-workbench-lists.js
node scripts/benchmark-workbench.js --sizes 10,100,1000 --rounds 7
node scripts/benchmark-workbench.js --sizes 1000 --rounds 20
```

### 项目窗口数量与筛选分页复审（2026-12-03）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 活动窗口和项目数量 | `engine/profile-revisions.js`、`rebuild/routes/collections.js`、`rebuild/routes/profiles.js` | 窗口集合在发布增删、移动和回收状态变化时维护数量。窗口用量和项目列表直接读取这份统计。提供状态快照的调用方也可从快照取得项目数量。 |
| 桌面项目刷新 | `main.js` 的引擎事件订阅、`rebuild/workbench-table.mjs`、`rebuild/workbench-chrome.js` | 发布事件时比较窗口集合的项目归属版本。项目列表与侧栏用量可以跳过仅修改窗口详情的写入，移动、回收、恢复与回滚根据已发布状态更新数量。项目名和固定状态由项目元数据事件刷新。 |
| 窗口筛选分页 | `rebuild/profile-query.js` | 每份已保存窗口索引保留最近一次筛选的匹配顺序。相同筛选可以换页和读取轻量引用，窗口版本或目录变化后重新筛选。运行状态与正在使用的内核按实时数据判断。 |

以 `fc4c4580` 为基线。Linux x86-64 和 Node 24.22.3 使用 5,000 条合成窗口、100 个项目。每次对照预热 4 批，取 7 批单次操作耗时的中位数。下表列出两次对照的范围。

| 后端操作 | 基线 | 优化后 |
| --- | ---: | ---: |
| 尚未准备窗口索引时，读取 5 个项目的分页及数量 | 2.065–2.108 ms | 0.0117–0.0120 ms |
| 窗口索引就绪后，首次按关键词和标签筛选并排序 | 0.601–0.638 ms | 0.647–0.756 ms |
| 保持筛选和排序条件连续翻页 | 0.284–0.404 ms | 0.0024–0.0028 ms |

真实 Electron 和 SQLite 中，在项目列表打开时连续保存 12 次窗口备注，项目分页和侧栏用量读取合计从 24 次降到 0 次。随后将一个窗口移入默认项目时，两个版本都各执行 1 次项目分页与侧栏用量读取，项目表显示了新的窗口数量。写入失败的实测先通过项目元数据事件读到暂存移动，再确认回滚恢复显示。

在同一千条窗口夹具上固定筛选与排序，预热 10 次后连续请求 100 页。主进程 IPC 处理时间中位数从 0.0952 ms 降到 0.0616 ms，P95 从 0.1614 ms 到 0.2379 ms。

默认工作台在 10、100、1,000 条窗口下各通过 7 轮桌面交互门槛。千条窗口另做两组各 20 轮的交叉对照，搜索、翻页和选择的整段交互 P95 在这两组里都有上升，最高为 344.8 ms，门槛为 1,500 ms。桌面用例在清空搜索条件后测翻页，耗时包含界面操作和渲染。

构建、ESLint、Vue 类型检查和 8 项 Electron 验收通过。窗口列表与轻量引用共完成 4,800 次基线对照，结果一致。324 项无内核自测中，285 项通过、1 项部分执行、37 项跳过、1 项失败。唯一失败项 `videoframecopy` 在基线上复现了相同的跨上下文缓冲区断言。

```sh
cd Browserapp
node scripts/benchmark-workbench-lists.js /path/to/baseline/Browserapp
node scripts/benchmark-workbench-lists.js
node scripts/benchmark-workbench.js --sizes 10,100,1000 --rounds 7
node scripts/benchmark-workbench.js --sizes 1000 --rounds 20
```

### 窗口选择器、列表并发与代理查询复审（2026-12-03）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 账号与代理的关联窗口选择 | `frontend/src/workbench/profiles/ProfilePicker.vue`、`frontend/src/workbench/accounts/AccountsWorkbench.vue` | 显示页使用表格投影，恢复已关联的选择时通过 `profiles:references` 批量读取窗口引用。确认绑定按 ID 提交，沿用原窗口顺序和跨页选择。 |
| 表格请求与筛选 | `rebuild/workbench-table.mjs`、`rebuild/profile-query.js` | 同一视图和数据版本下，标量或列表参数完全相同且重叠的读取共用一次 IPC。前台读取加入后沿用前台的加载和选择处理。每次搜索编译一个筛选函数，候选排序和分页共用该函数。 |
| 代理记录定位 | `automation/proxy-store.js` | 已发布的代理快照按 ID 缓存记录位置。更新详情和保存检测结果时可以复用位置，增删、重新加载及修复旧 ID 时按当前快照建立索引。旧记录 ID 重复时按文件顺序读取第一条。 |

以本轮开始前的工作区为基线。Linux x86-64 上使用 Node 24.22.3 测量 5,000 条合成记录，预热 4 批后取 7 批单次耗时中位数。窗口选择器通过真实 Electron 43.8.8 和 IPC 读取相同的一组窗口 ID，响应大小按 UTF-8 JSON 计算。

| 操作 | 基线 | 优化后 |
| --- | ---: | ---: |
| 恢复 500 个已选窗口的响应 | 2,991,270 B | 44,414 B |
| 同一版本下重叠的自动刷新与手动查询，夹具中的实际读取次数 | 2 次 | 1 次 |
| 代理索引预热后按 ID 读取一条记录 | 0.0259 ms | 0.0014 ms |
| 按关键词和标签联合筛选窗口页 | 0.3662 ms | 0.3416 ms |

代理库换用新快照后，首次按 ID 读取包含建索引时间，本次从 0.0477 ms 到 0.5554 ms。代理位置缓存的收益主要来自同一快照内的重复查找。

Linux 上通过 ESLint、Vue 类型检查、工作台构建、账号和代理管理、项目与回收站、独立 Vue 工作台、打包目录启动以及兼容界面验收。默认工作台在 10、100、1,000 条环境下各通过 7 轮交互门槛。千条环境的搜索、翻页和选择 P95 分别从 300.0、283.9、119.8 ms 到 244.1、345.7、197.3 ms。千条环境单独各跑 20 轮时，三个值分别从 324.9、320.9、171.4 ms 到 250.0、328.5、167.5 ms。

324 项无内核聚合自测中，285 项通过、1 项部分执行、37 项跳过、1 项失败。唯一失败项 `videoframecopy` 在本轮改动前的工作区复现了同一跨上下文缓冲区断言。

```sh
cd Browserapp
node scripts/benchmark-workbench-lists.js /path/to/baseline/Browserapp
node scripts/benchmark-workbench-lists.js
node scripts/benchmark-workbench.js --sizes 10,100,1000 --rounds 7
node scripts/benchmark-workbench.js --sizes 1000 --rounds 20
```

### 窗口状态发布与账号库复审（2026-12-03）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 窗口保存与状态缓存 | `engine/profile-publication.js`、`engine/persistence.js`、`engine/status-api.js` | 保存、回收状态变更和回滚按受影响的 ID 刷新缓存。窗口集合或顺序变化时，按版本历史重建状态快照。写入通知将 ID 交给同一缓存入口。 |
| 兼容界面 | `ui/ui-status-controller.js`、`ui/ui-profile-state.js`、`renderer.js` | 回收、恢复和清空回收站通过现有游标读取状态。写入前发出的请求失去发布资格，写入后的读取基于最后一次已发布的游标更新列表。局部回复仅合并变化窗口。启动阶段提取界面元数据后释放第一次解析的旧窗口缓存，等待主进程确认窗口数据。 |
| 账号库与窗口关联 | `rebuild/account-bindings.js`、`rebuild/accounts.js`、`automation/account-store.js` | 列表和写入共享反向关联索引。绑定使用活动窗口，账号修改和删除处理关联的活动与回收站窗口。按原窗口顺序去重处理。启动读取加密账号库时逐条校验并填入 Map，在完成恢复后发布。 |

以本轮开始前的工作区为基线，使用 Linux x86-64、Node 24.22.3 和 Electron 43.8.8 对照。兼容界面在真实 IPC 和 SQLite 上将同一窗口移入回收站并恢复。字节按 UTF-8 JSON 计算，处理耗时是两次主进程状态处理函数耗时之和。账号场景含 5,000 条合成记录，预热 4 批后取 7 批耗时的中位数。

| 操作 | 基线 | 优化后 |
| --- | ---: | ---: |
| 千条环境中回收并恢复一个窗口，共两次状态响应 | 7,460,603 B | 7,730 B |
| 上述两次主进程状态处理 | 3.970 ms | 0.124 ms |
| 5,000 条记录中重新确认一个现有账号绑定 | 0.1228 ms | 0.0035 ms |
| 打开含 5,000 条记录的加密账号库 | 10.0924 ms | 9.2034 ms |

10 条与 100 条环境的回收和恢复响应均约为 7.7 KB。10 条环境的主进程处理从 0.135 ms 到 0.593 ms，小样本耗时有波动。兼容界面的首次授权读取和游标失效恢复可返回完整状态。

Linux 上通过 ESLint、Vue 类型检查、工作台构建和打包运行目录启动测试。默认和兼容界面均通过 10、100、1,000 条环境的 Electron 性能门槛。定向回归覆盖写入前的旧状态回复晚到、关联窗口去重、账号恢复日志，以及状态回滚后其他窗口继续复用缓存。

324 项无内核聚合自测中，285 项通过、1 项部分执行、37 项跳过、1 项失败。唯一失败项 `videoframecopy` 在本轮基线和优化后的工作区复现了相同的跨上下文缓冲区断言。

对照兼容界面时，两份工作区使用同一份 `scripts/benchmark-real-render.js`。

```sh
cd Browserapp
node scripts/benchmark-workbench-lists.js /path/to/baseline/Browserapp
node scripts/benchmark-workbench-lists.js
OPENBROWSER_DEFER_KERNEL_BOOTSTRAP=1 node_modules/.bin/electron --no-sandbox --disable-gpu \
  --ozone-override-screen-size=1440,900 scripts/benchmark-real-render.js \
  --headless --skip-kernel --sizes 10,100,1000 --render-budget-ms 350 --json
```

### 窗口表格、兼容界面与代理写入复审（2026-12-03）

| 维护范围 | 入口 | 本轮改动 |
| --- | --- | --- |
| 窗口查询和列表数据 | `rebuild/profile-query.js`、`rebuild/profile-dto.js`、`rebuild/profile-index.js` | 默认窗口表格、项目详情、回收站和独立 Vue 窗口页使用 `projection: table`。投影沿用同一套筛选、排序、标签和项目名称映射，提供行操作需要的字段及回收站复核所需的版本。编辑和导出按需读取完整配置。 |
| 表格渲染和状态 | `frontend/src/workbench/shared/tables/`、`frontend/src/workbench/profiles/operations/profile-operations.mjs` | 列配置变化时更新插槽参数，单元格复用这些参数。列表加载复用本次 IPC 返回的行，项目作用域与请求代次检查先于数据发布。账号编辑器持有本次读取的详情，列表行只接收可展示的账号字段。 |
| 兼容界面的运行状态 | `main/profile-ipc.js`、`renderer.js`、`ui/ui-proxy.js` | 批量删除确认、需要重启的批量网络切换按所选 ID 查询运行状态，并沿用已保存环境的顺序。回收站确认和无需重启的网络切换省去这次状态查询。 |
| 代理库查询和持久化 | `automation/proxy-store.js` | 热缓存的默认排序筛选在计算总数时只收集当前页。代理写入复制记录数组和变化记录，完成加密持久化后发布新快照。同批对同一记录的检测按提交顺序处理，每次返回各自的结果。 |

同一台 Linux x86-64 主机使用 Node 24.22.3 和 Electron 43.8.8，以本轮开始前的工作区为基线。数据量按 UTF-8 JSON 计算。

| 查询 | 基线 | 优化后 |
| --- | ---: | ---: |
| 默认工作台 10 个窗口的分页响应 | 59,727 B | 8,866 B |
| 兼容界面从 1,000 个窗口中读取所选的两个运行 ID | 3,689,462 B | 25 B |

默认工作台的 10、100、1,000 个窗口均通过 7 轮性能门槛。另以 1,000 个窗口对照运行 20 轮，搜索 P95 从 246.4 ms 降到 198.1 ms，翻页从 311.6 ms 降到 272.0 ms，选择从 184.9 ms 降到 149.3 ms。7 轮对照中，1,000 个窗口的搜索 P95 从 192.8 ms 到 197.7 ms，单次桌面对照受渲染和主机负载波动影响。

代理库使用 5,000 条合成记录。各操作预热 4 批，取 7 批耗时的中位数。下表为两次对照中的复测，写入时间包含本机临时文件的加密持久化。

| 操作 | 基线（毫秒） | 优化后（毫秒） |
| --- | ---: | ---: |
| 默认排序下读取筛选页 | 0.1132 | 0.0830 |
| 加密更新一条代理 | 39.10 | 35.78 |
| 合并写入 100 条检测结果 | 40.24 | 31.76 |

兼容界面冷启动仍依赖完整窗口配置。默认工作台全量窗口接口在千条夹具中的响应约为 6.02 MB，适用于需要完整配置的调用方。分页数据大小与桌面交互延迟分别测量。

Linux 上通过 ESLint、Vue 类型检查和源码可复现构建。Electron 验收覆盖默认和独立工作台、项目范围、账号和代理管理、兼容界面预加载 IPC，以及打包运行目录启动。代理持久化自测覆盖同一 ID 的并发检测、响应隔离、写入失败回滚与备份恢复。

324 项无内核聚合自测中，285 项通过、1 项部分执行、37 项跳过、1 项失败。唯一失败的 `videoframecopy` 在本轮改动前的工作区和本轮工作区均复现。Node 24.22.3 上跨上下文缓冲区断言实际返回 50，期望值为 51。

```sh
cd Browserapp
node scripts/benchmark-workbench-lists.js /path/to/baseline/Browserapp
node scripts/benchmark-workbench-lists.js
node scripts/benchmark-workbench.js --sizes 10,100,1000 --rounds 7
node scripts/benchmark-workbench.js --sizes 1000 --rounds 20
node scripts/benchmark-status-payload.js
```

### 工作台窗口查询与桌面启动审查（2026-12-03）

| 维护范围 | 入口 | 本轮结论 |
| --- | --- | --- |
| 默认工作台、独立 Vue 界面 | `frontend/src/workbench/`、`frontend/src/` | 侧栏一次读取总窗口数和运行数，并合并连续事件。真实 Electron 的列表交互仍主要消耗在渲染和交互等待上。 |
| 窗口查询、目录与本地存储 | `rebuild/profile-index.js`、`rebuild/profile-query.js`、`rebuild/local-service.js` | 窗口索引、项目和标签目录、关联映射按各自的数据变化更新。持久化读写由 `rebuild/local-store.js`、`automation/profile-store-sqlite.js`、`automation/account-store.js`、`automation/proxy-store.js` 负责。 |
| 桌面宿主 | `main.js`、`main/startup.js`、`main/window-tray.js` | 托盘、关闭提示和托盘实例生命周期集中在 `window-tray.js`。浏览器引擎与同步控制器在创建主窗口后进入初始化，自动化服务在 API 配置就绪时加载。 |
| Agent 后端与兼容界面 | `rebuild/agent-*.js`、`renderer.js`、`ui/` | 盘点将 Agent 后端归入 `agent-services`，渲染器入口清单引用的模块归入 `workbench`。兼容界面在千条窗口下首次全量回复约 3.69 MB，后续空闲的增量往返为 105 字节。 |
| 浏览器引擎、Rust 核心与发布工具 | `engine/`、`crates/openbrowser-core/`、`scripts/runtime-manifest.js` | 已核对运行时与发布边界。路径分类用于源码导航，安装包资源仍由发布清单决定。 |

`LocalService` 对已保存窗口使用 `TrackedProfileMap` 的更新历史。已有窗口修改时，只替换变更行，排序按字段失效，日期只重新解析变更位置。项目移动、回收状态变化、成员增删或历史过期时重建行索引。项目和标签改名只更新目录。代理、标签和平台网址的关联映射按需构建，备注等与关联无关的编辑可以继续复用已构建的映射。

单项目筛选直接读取项目索引。运行窗口数量较少时，从运行记录提取候选项，再按原窗口顺序或显式排序返回。详情读取直接查询项目和标签目录。新建标签和删除代理使用已保存字段核对，并计入回收站中的窗口。独立调用方可分别使用 `profiles:count` 和 `profiles:running-count`。

在 Linux x86-64、Node 24.22.3 下用同一脚本对照 `55bbe00e`。5,000 个合成窗口分布在 100 个项目，运行列表包含 3 个打开窗口。预热 4 批后，取 7 批单次操作平均耗时的中位数。下表测量的是后端查询与数据组装。

| 操作 | 基线（毫秒） | 优化后（毫秒） |
| --- | ---: | ---: |
| 编辑备注和更新时间后首次读取按编号排序的页面 | 4.2499 | 0.0154 |
| 单项目筛选后读取第二页 | 0.0679 | 0.0011 |
| 查询运行中的窗口 | 0.1505 | 0.0035 |
| 首次打开编辑器时组装单条窗口数据 | 3.9054 | 0.0234 |

真实 Electron 43.8.8 通过 10、100、1,000 条记录的 7 轮交互性能门槛。单独以 1,000 条记录复测 20 轮，搜索中位数从 173.6 ms 降到 162.1 ms，翻页从 230.2 ms 升到 278.6 ms，选择从 134.0 ms 到 133.1 ms。搜索、翻页和选择的 P95 分别从 241.9、292.6、167.5 ms 到 257.0、313.1、167.8 ms。该次后台查询处理时间 P95 不超过 0.6 ms，桌面渲染与交互等待占主要开销。

仍需区分全量接口的传输成本与分页查询的执行成本。真实 Electron 的全量窗口列表在千条夹具中约为 6.02 MB。兼容界面冷启动、全量列表调用以及账号和代理频繁写入有独立的数据和恢复约束，适合按对应负载继续测量。

Linux 上完成源码构建及复用检查、ESLint、Vue 类型检查、默认和兼容界面的 Electron 验收、运行目录打包启动验证、Rust 格式检查、Clippy 和 132 项 Rust 测试。324 项无内核聚合自测中，285 项通过、1 项部分执行、37 项跳过、1 项失败。失败项 `videoframecopy` 在基线 `55bbe00e` 上出现相同的跨上下文缓冲区断言。桌面交互与打包测试使用与性能基准一致的 Linux 无头屏幕尺寸。

```sh
cd Browserapp
npm run inventory:modules
node scripts/benchmark-workbench-lists.js /path/to/baseline/Browserapp
node scripts/benchmark-workbench-lists.js
node scripts/benchmark-workbench.js --sizes 10,100,1000 --rounds 7
```

### 列表热路径与维护边界

| 分类 | 维护入口 | 审查结果 |
| --- | --- | --- |
| 默认工作台与独立 Vue 界面 | `frontend/src/workbench/`、`frontend/src/`、`frontend/workbench-entries.json` | 盘点新增 `source-frontend` 分类，覆盖独立 Vite 入口及可嵌入工作台的页面。`legacy-ui` 继续标记兼容界面。 |
| 工作台服务与桌面宿主 | `rebuild/local-route-registry.js`、`rebuild/routes/`、`main/` | 路由声明执行顺序和回滚范围，桌面宿主负责 IPC 接线。新增列表读路径应在对应业务模块完成投影，仅把当前页需要的数据交给渲染器。 |
| 数据存储与投影 | `engine/profile-revisions.js`、`rebuild/account-bindings.js`、`automation/account-store.js`、`automation/proxy-store.js` | 账号列表、详情和含关联的导出复用活动环境绑定索引，保留环境顺序。代理列表基于已发布的存储快照查询。默认排序可在筛选后复用，自定义排序各自执行原有规则。 |
| 构建、发布与 Rust 核心 | `frontend/build-workbench.cjs`、`scripts/runtime-manifest.js`、`crates/openbrowser-core/` | 构建映射、维护分类和发布清单分别用于组装、导航和打包。Rust 核心通过工作区门禁独立验证。 |

同一台 Linux x86-64 主机使用 Node 24.22.3，对照 `9851f881` 测量 5,000 条合成记录。账号场景含 5,000 个账号与 5,000 个关联环境，代理场景使用 5,000 条更新顺序打散的代理。每页 20 条，预热后取 7 批单次耗时中位数。变更后首查分别模拟环境名称更新和代理快照替换。表中时间涵盖工作台后端查询和 DTO 组装，桌面绘制需单独测量。

| 查询 | 基线（毫秒） | 本次（毫秒） |
| --- | ---: | ---: |
| 账号分页，含环境绑定 | 0.2098 | 0.0178 |
| 账号分页，环境变更后首查 | 0.2299 | 1.3935 |
| 代理分页，默认排序 | 3.2481 | 0.0063 |
| 代理分页，快照替换后首查 | 3.0932 | 2.3132 |

```sh
cd Browserapp
node scripts/benchmark-workbench-lists.js /path/to/baseline/Browserapp
node scripts/benchmark-workbench-lists.js
npm run inventory:modules
```

#### 后续性能和维护重点

1. 这一轮以环境数据版本为整体失效依据，基准中的首次读取增加约 1.16 ms。后续版本对普通字段更新复用绑定索引，见下节。
2. 兼容界面的全量状态快照仍是独立性能热点。`benchmark-status-payload.js` 的 1,000 环境夹具中，首次响应约 3.69 MB，游标空闲往返为 105 字节。需要进一步改善兼容界面冷启动时，可先测量首屏实际字段和调用方，再设计兼容的分页入口。
3. 账号与代理仍以整库文件保存，写入路径包含快照序列化和恢复处理。先用批量导入或频繁编辑的实际负载测量写入和事件循环延迟，再评估迁移存储的收益与恢复成本。
4. `main.js`、`renderer.js` 和工作台的 `profiles/profile-inputs.mjs` 仍是较大的维护入口。新增功能应沿启动、窗口生命周期、列表和表单等已有边界落位，涉及拆分时应覆盖实际桌面入口及所用兼容模式。

无头 Electron 的账号和管理页回归覆盖了界面、IPC 与本地存储。管理页的文件交换验收已跟随当前无障碍标签和导出回执更新断言。
Linux 聚合自测结果为 285 项通过、1 项部分执行、37 项跳过和 1 项失败。`videoframecopy` 在 Node 24.22.3 上以原提交复现，当时的工作区用 Node 22.23.5 复测时也触发相同断言。上一轮通用桌面性能基准在原提交和当时的工作区都发生搜索超时。

### 绑定失效、代理分页与存储写入

- 账号绑定索引利用环境 Map 的有限变更历史检查受影响行，只比较环境 ID、编号和账号 ID。环境增删、顺序变化、真实绑定变化或历史过期时重新构建。工作台账号创建、更新和删除只返回调用方所需的结果，旧 IPC 的整库脱敏返回值仍可用。
- 独立 Vue 代理库通过 `proxies:summaries-page` 获取当前页，复用 `read-paged-list.ts` 的过期响应保护及页码修正。窗口编辑器仍通过 `proxies:summaries` 读取选择器数据。两条路由共用代理摘要字段，代理库名称、地址、备注和出口 IP 搜索在服务端执行。
- 代理库复用已建立的默认顺序筛选分页。保留已验证或已成功写入的主文件字节，写入时仍检查加密内容，只有字节变化才重新解析和规范化旧数据。重载时重新确认磁盘文件状态，缺失主文件时可从内容相同的有效备份恢复。`save()` 复用同一份序列化结果存盘并返回快照。
- Linux 无头 Electron 基准指定屏幕尺寸，并在工作台路由加载后获取窗口句柄。基准夹具使用当前的窗口总数控件，验证正常退出、错误和超时路径。

同机以该轮改动前的工作区为基线，用 `scripts/benchmark-workbench-lists.js` 对照 5,000 条合成记录。表格中的时间是单次操作中位数，存储测试使用临时加密文件。

| 场景 | 改动前 | 改动后 |
| --- | ---: | ---: |
| 改名后首次读取账号页 | 1.096 ms | 0.018 ms |
| 默认排序已缓存后的代理筛选页 | 1.690 ms | 0.145 ms |
| 代理库显式保存，内容未变 | 39.5 ms | 25.0 ms |
| 加密代理库单条更新 | 235.4 ms | 111.7 ms |
| 独立代理库首屏响应 JSON | 637,781 字节 | 2,557 字节 |

真实绑定变化仍可能触发全量重建。代理快照替换后的首次读取仍需排序，冷查询及磁盘写入耗时受运行负载影响。

默认工作台使用真实 Electron、IPC 与 SQLite，在 10、100、1,000 个环境上各测 7 轮。1,000 个环境时，搜索、分页和选择的 P95 分别为 579.5、415.7 和 305.7 毫秒，最终 DOM 保留 10 行。基准中的显式全量环境列表响应约 6.02 MB，后续缩减兼容路径的全量读取仍有价值。

### 窗口文件交换、账号关联与兼容界面状态读取

- 窗口文件交换通过 `transfer:roster` 获取活跃窗口的 ID、名称和项目名。完整的精简列表用于校验跨页选择，每页最多绘制 50 行。导出仍在用户选定文件后按选中 ID 读取配置和校验版本，单次上限为 200 个窗口。
- 账号列表的关联窗口展示使用 `profiles:references`，共用现有窗口筛选、排序和分页，只返回窗口 ID、编号及当前内核类型。打开关联窗口仍沿用现有启动前检查。
- 兼容界面首次状态读取通过 `profiles:status-delta` 获取完整状态和增量游标。后续持有有效游标时无需为每个窗口构造旧版版本映射，替换本地行或收到无效响应时仍按原规则回退。

Linux 无头 Electron 从实际 preload 和 IPC 返回值测量 JSON 大小。与完整列表或完整页查询相比，窗口文件交换列表减少 98.3%，账号关联页减少 98.5%。

| 请求 | 原完整数据 | 当前字段投影 |
| --- | ---: | ---: |
| 窗口文件交换列表，1,000 个活跃窗口 | 6,018,066 字节 | 104,801 字节 |
| 账号关联查询，10 个窗口 | 59,727 字节 | 892 字节 |
| 兼容界面第二次状态读取的请求参数，1,000 个窗口 | 36,784 字节 | 29 字节 |

第三行使用 `scripts/benchmark-status-payload.js` 的 1,000 环境夹具，比较序列化后的版本映射和增量游标。真实兼容界面通过 Electron 验证首次读取无游标、第二次读取携带游标。默认工作台在 1,000 个环境上测得搜索、翻页和选择的 P95 为 612.9、736.8 和 393.9 毫秒。全量配置接口继续兼容已有调用，状态首次响应仍携带兼容界面所需的完整状态。

### 列表性能与代码归属（2026-11-23）

| 维护任务 | 源码入口 | 约定 |
| --- | --- | --- |
| 环境与回收站分页 | `rebuild/profile-index.js`、`rebuild/profile-query.js` | 按项目保存行引用。原始顺序用于未排序分页，排序缓存最多保留四项，键包含项目、回收状态、字段和方向。 |
| 标签解析与搜索 | `rebuild/profile-fields.js`、`rebuild/profile-query.js` | 列表、编辑数据和标签管理复用相同的 ID 解析规则。按名称搜索时先匹配标签目录，再筛选环境的标签 ID。 |
| 账号列表 | `automation/account-store.js`、`rebuild/accounts.js` | 存储层在筛选后为当前页生成脱敏记录，服务层为返回的账号补充窗口关联。账号、代理和环境查询均通过 `rebuild/page-bounds.js` 校验分页，各入口保留自己的默认页大小。 |
| 下拉搜索 | `frontend/src/workbench/shared/inputs/select-options.mjs` | 每次搜索解析一次区域和匹配模式。一个字段命中后即可返回该选项。 |
| 分类盘点 | `scripts/module-inventory.js` | `workbench-services` 收录工作台本地服务。`rebuild/` 中由渲染器入口清单引用的模块归入 `workbench`。内置扩展、技能包和协议模块各有分类。 |
| 自测启动 | `scripts/selftest-all.js` | 单项、聚合和原生测试共用子进程启动参数。各入口负责自己的退出码和跳过策略。 |

项目索引为每个环境额外保存一个行引用，以便项目详情直接定位成员。本节历史账号基准使用空窗口关联，带关联的当前数据见上节。

以上路径相对于 `Browserapp/`。在该目录运行以下命令可重新生成分类清单，并测量索引构建、项目分页、标签搜索、下拉搜索和账号分页。基准使用 5,000 条合成记录，预热 4 批后取 7 批单次操作平均耗时的中位数。传入已安装依赖的另一份 `Browserapp` 目录可用同一脚本测量基线。

```sh
npm run inventory:modules
node scripts/benchmark-workbench-lists.js
node scripts/benchmark-workbench-lists.js /path/to/baseline/Browserapp
```

在同一台 Linux x86-64 主机、Node 24.22.3 上单独顺序运行基准，结果如下。每组 50 个环境，共 100 个项目。账号分页使用 5,000 个账号、空窗口关联和每页 20 条。桌面渲染另用 Electron 基准测量。

| 单次操作 | `8157c24c` 基线（毫秒） | 本次改动（毫秒） |
| --- | ---: | ---: |
| 构建环境索引 | 10.4394 | 4.6913 |
| 读取项目详情第二页 | 0.1463 | 0.0018 |
| 按标签名搜索 | 0.6847 | 0.2839 |
| 下拉框多字段搜索，首字段命中 | 1.0346 | 0.4195 |
| 账号列表分页 | 1.3004 | 0.0306 |

Electron 基准在 10、100、1,000 个环境上各执行 7 轮。与全套回归并行运行时，100 个环境的翻页 P95 为 1,837.2 毫秒。单独复测时，三种规模的搜索、选择及适用的翻页操作均通过仓库 1,500 毫秒门槛。1,000 个环境下，搜索、翻页、选择的 P95 分别为 701.1、731.9、569.6 毫秒。

同一台主机上的基线在 1,000 个环境下分别为 684.9、814.8、779.5 毫秒。100 个环境的翻页波动较大，7 轮基线和本次结果分别为 1,000.3、1,432.3 毫秒。单独以 100 个环境各跑 15 轮，结果分别为 1,673.4、970.6 毫秒。该对照支持列表数据处理的改进，整页交互仍受渲染和运行负载影响。

本次 Linux 验证包括工作台构建、ESLint、渲染器类型检查、项目与账号页面 Electron 验收。320 项聚合自测中 312 项通过、1 项部分执行、6 项跳过、1 项失败。失败的 MCP 超时用例在独立复测中通过，跳过的 Electron 启动用例在无头模式下通过。Rust 库测试通过 32 项，另对 Linux、Windows x64 GNU 目标和 macOS 两种架构进行了 Cargo 检查。

### 前次审查和后续工作

- **工作台**：两套表格共用分页、查询参数覆盖和排序格式化；普通表和紧凑表
  对零排序的处理仍不同。不要用共同的请求构造函数推导出共同的行操作权限、
  响应解包或缓存策略。下拉组件的选项匹配和过滤在 `select-options.mjs`；
  键盘交互、焦点和弹层定位仍由 `SelectInput.vue` 管理，拆分这些交互前应先补桌面验收。
  展开时，`0` 和 `false` 是合法选中值；`null` 和已被过滤掉的选项不参与初始聚焦。
- **桌面宿主**：图标优先级和配色已从 `main.js` 拆出。应用中心只读 IPC 由
  `main/app-center-ipc.js` 注册，限流及部分失败行为由 `store-fetch-selftest.js` 验证。`main/window-close.js`
  集中管理关闭询问：同一个窗口同时只有一个对话框，应用退出和窗口销毁后丢弃迟到的回答。
- **本地通知**：标记已读仍由本地写队列串行处理，实际状态变化才保存。重复点击、
  未知 ID 和空选择不再重复写盘；保存失败仍回滚。
- **Rust**：I/O 与命令分发分开，新增输入帧的换行、EOF 和 64 KiB 上限检查。
  下一步先跑 Cargo 门禁，再考虑消除进程锁的重复状态；锁实现需要 Linux、Windows
  分别验收，不能根据其中一个平台的表现推断另一个。
- **构建与测试**：盘点报告的前端固定输入和历史证据已分开。单项、聚合和原生测试的启动参数已在上节所述改动中统一。旧工作台 Chromium 夹具在启动时
  监听退出并保留错误日志，提前结束和清理超时不会被误报为应用的界面断言失败。

本轮新增的独立 Node 回归（在 `Browserapp/` 下运行）：

```sh
npm run selftest -- desktopchrome
npm run selftest -- windowclose
npm run selftest -- browserfixture
npm run selftest -- localroutes
npm run selftest -- workbenchipc
npm run selftest -- workbenchselect
node --test scripts/module-inventory.test.js
```

## 第五轮：MCP 连接并发、停用边界与资源释放（2026-11-16）

前四轮已完成执行/恢复边界、分记录加密与按需读取、流式事件合并、闲置会话回收及模板引用索引。进入本轮前，第四轮记录的 16 个文件哈希均与工作区一致；其最后一次完整回归为 266 通过、1 部分执行、6 跳过、0 失败。源码与生成资产仍是本地修改，未提交或推送。

- `rebuild/agent-mcp-pool.js` 按服务串行复用连接，同时最多进行 4 个不同服务的初始化/验证。同名服务不会重复握手；排队取消会释放等待项和名额，失败初始化不发布半成品工具快照。发现顺序仍与配置顺序一致，总工具数超过 200 时停止本次发现。
- 停用、删除或改配置会使该服务的旧连接代次失效。工具在等待连接完成后再次核对启用状态、配置和实际连接归属，不能在配置已停用但连接尚未关闭的间隙调用远端。已经发送的请求无法承诺撤销远端副作用。
- 窗口范围受限的任务立即返回空 MCP 工具列表，不等待无关的慢验证。退出会中止临时验证和排队/初始化操作，再关闭持有连接；清理失败仍保留所有权以便再次关闭。
- `rebuild/agent-mcp-connection.js` 独立处理 stdio/HTTP 传输。HTTP 错误、类型错误和会话错误都释放响应正文；请求校验响应 ID，SSE 支持多行、分块 CRLF、UTF-8 和服务端 ping，客户端回包可以正常接受 HTTP 202。无匹配结果的已结束响应及时报错；服务端请求回包同时最多 32 个，超过上限关闭连接，回包写入也有绝对期限。
- stdio 写入等待可取消，取消通知有自己的期限，stdin 背压不能无限阻塞退出。关闭共用同一结果，失败可重试；等待直接启动进程的退出并关闭继承管道，必要时强制结束该进程。不声明终止服务自行脱离的全部后台进程。
- `automation/selftests/agent-mcp-lifecycle-selftest.js` 使用真实 HTTP/子进程验证慢服务隔离、并发复用/上限、排队取消恢复、停用竞态、临时连接退出、失败关闭重试、工具预算、响应释放/ID/SSE，以及背压和继承管道。旧综合验收改为等待新的连接所有者操作，HTTP 夹具的释放支持重复调用。
- MCP 与授权桌面脚本在刷新后按实际入口重新打开 MCP 弹窗或会话；已加入三平台桌面 CI。新 Node 生命周期门禁使用上一轮补齐的生产依赖环境。

```sh
cd Browserapp
npm run selftest -- agentmcplifecycle
npm run selftest -- rebuild:mcp
node scripts/benchmark-agent-mcp.js --output ../work/agent-mcp/report.json
node rebuild/agent-mcp-ui-selftest.cjs
node rebuild/agent-approval-ui-selftest.cjs
```

MCP 基准使用 8 个本地服务夹具，每次握手等待 60 ms，取三次发现耗时的中位数；可用 `--baseline` 指定旧 MCP 模块对照。它不代表真实远端服务或模型推理速度。剩余结构工作仍包括超长单会话的分段读写、主进程已解密正文的回收、归档界面的逐步替换与原生跨平台发布验证。

## 第四轮：闲置会话回收与模板引用索引（2026-11-16）

- `rebuild/agent-conversation-cache.mjs` 统一闲置正文及运行事件的回收。保留原来的 3 条闲置会话预算，淘汰时同时释放消息、原始事件、运行状态和进度；元数据、未发送草稿、附件预览及排队提示词保留。当前查看、仍在运行和待审批的会话不参与淘汰，因此这不是进程总内存上限。
- `compiler/patch-workbench.cjs` 将上述规则接入原聊天界面；缓存命中时更新访问顺序，异步历史详情发布后重新登记缓存，防止迟到响应绕过上限。修改编译源并生成 `roxy-ui/assets/agent-conversation-cache.js`，不修改归档输入。
- `agent-state-store.js` 在加密 V2 索引的正文引用中附加可选 `templateReference`，正文保存时同步计算。模板编号不再为寻找检查点引用而展开全部会话；内存中已编辑的检查点仍优先参与编号计算，防止复用历史模板 ID。
- 早期 V2 索引没有该字段时，在第一次确实需要编号引用时校验并读取对应正文，临时提取引用而不展开惰性会话。后续成功的索引保存保留这些投影；失败或损坏不会当成零引用。新字段不更改正文加密格式，整个 `local-agent/` 目录及原密钥的备份规则继续适用。
- `automation/selftests/agent-retention-selftest.js` 同时覆盖独立策略、实际生成的缓存入口和详情发布代码、1000 条会话回收、当前/运行/审批保护、草稿保留、迟到响应以及旧索引兼容。真实桌面验收覆盖 10 个后台模型夹具回合、当前正文和草稿保留、淘汰后重新加载，以及 200 条历史下从原模板弹窗创建模板时零正文读取。
- CI 的 Node 22/24 三平台边界门禁安装锁定的生产依赖并禁用安装脚本。Agent 调度依赖 `cron-parser`，不能把服务级验收放进完全没有依赖的环境；该门禁不需要下载 Electron 或浏览器。

```sh
cd Browserapp
npm run selftest -- agentretention
node scripts/benchmark-agent-retention.js --output ../work/agent-retention/report.json
node rebuild/agent-conversation-cache-ui-selftest.cjs
node rebuild/agent-history-ui-selftest.cjs
```

保留量基准执行实际生成的缓存入口，使用普通状态夹具；序列化字节不是进程堆占用。模板编号基准比较相同加密记录上的原检查点扫描与索引投影，不含索引加载、保存和模型推理耗时。长时间保持打开的单个会话、活跃会话和用户草稿仍可能较大。

## 第三轮：流式事件与前端历史保留（2026-11-16）

- `rebuild/agent-content-emitter.js` 保持首个模型正文片段立即发布，后续片段按约 24 ms 或 8,192 个 UTF-16 码元的阈值合并，再由 Agent 分配连续的原子事件序号。阈值不拆分单个提供商片段；事件循环忙碌时定时器可能延后。正常结束、错误和取消都先排空待发布文字并清理定时器，定时发布失败会终止该模型请求。
- `run.partialAnswer` 与已发布序号一起更新，日志快照不包含尚未发布的尾部，避免打开日志后下一条增量重复显示。SSE/NDJSON 完成标记、响应预算与工具参数校验保持原有规则。
- 原界面的序号范围替换逻辑由 `compiler/patch-workbench.cjs` 校正：`startSequence === sequence` 是追加事件，只有真正的多序号范围才替换同键片段。修改编译源并重新生成，不直接改归档输入。
- `agent-channel.js` 仅为已打开且尚在缓存内的日志维护增量正文，未打开日志只保留摘要；已打开详情共用 `agent-task-history.mjs` 的 12 条缓存。加载期间的事件合并为一次尾随读取，不能用缺少前文的尾部覆盖完整快照。附件更新按用户消息 ID 合并，日志增量同时核对会话和运行 ID。
- 后端完成保存并淘汰超过 500 条上限的日志后，通知界面删除对应摘要和详情，避免持续运行时前端列表无限增长。
- `automation/selftests/agent-streaming-selftest.js` 验证真实 HTTP 分段、原子事件与范围回放、截断和取消、快照序号一致性、日志淘汰及前端缓存竞态。`rebuild/agent-streaming-ui-selftest.cjs` 使用真实 Electron，验证暂停提供商、重连和页面重载后的中文/emoji 正文与最终存储一致。

```sh
cd Browserapp
npm run selftest -- agentstreaming
node scripts/benchmark-agent-streaming.js --output ../work/agent-streaming/report.json
node rebuild/agent-streaming-ui-selftest.cjs
```

流式基准使用本地 HTTP 模型夹具和真实 Agent 事件序列化；可用 `--baseline` 指定先前的 completion 模块、`--channel-baseline` 指定先前的 channel 源码做对照。前端保留量来自实际 channel 源码和轻量 ref 夹具，序列化字节不等同于进程堆占用；耗时是本机单次样本，不作为推理速度或延迟保证。

## 第二轮：Agent 历史记录与按需读取（2026-11-16）

- `rebuild/agent-state-store.js` 将 `state.enc` 升级为加密的 V2 索引，会话正文/检查点和日志正文分别放在 `local-agent/records/` 的独立加密记录中。内容变化才生成新记录；索引原子替换后才提交内存状态。配置和已读等元数据保存不读取历史正文，模型运行只声明当前会话/日志的正文变更范围。
- 原 V1 文件在迁移前以 `state.legacy.enc` 保留，迁移中断不发布半成品索引。保存失败清理本次新记录且不更新指纹缓存；上一索引保存在 `state.previous.enc`，清理只回收当前及上一索引都不引用的旧记录。`records.initialized` 防止已经建立的空历史库在索引丢失时被误当新库。
- 启动只加载索引及检查引用文件是否存在；首次使用某条会话/日志时校验加密、记录身份和摘要并读取正文。损坏记录报错，不回退为空历史。存储所有者通过 `AgentService.writeQueue` 串行调用；不同实例的过期快照拒绝覆盖。成功的关闭共用结果，失败的关闭允许重试。
- 备份/转移必须包含整个 `local-agent/` 目录，不能只复制 V2 `state.enc`。旧程序不识别 V2；`state.legacy.enc` 是迁移时恢复点，不含迁移后的新增历史，不应自动覆盖当前索引。
- `rebuild/agent-history.js` 提供不含正文/输入/检查点的日志摘要，以及去除重复事件载荷的按需详情。原完整日志接口保留兼容；默认工作台重连使用 `taskLogs:summary`，打开日志才请求 `logs:detail`。界面读取会话分页时省略后端保留的检查点。
- `rebuild/agent-task-history.mjs` 管理详情请求合并、最多 12 条已打开详情的缓存、选择切换和重连/删除后的迟到响应。列表刷新保留当前详情；选中日志变化时合并一次尾随刷新。
- 附件正文及索引共用可靠文件写入函数，先同步正文再发布索引；索引提交失败回收新附件，临时读取失败可重试。

```sh
cd Browserapp
npm run selftest -- agentstore
npm run selftest -- agenthistory
node scripts/benchmark-agent-history.js --output ../work/agent-history-performance/report.json
node rebuild/agent-tasks-ui-selftest.cjs
node rebuild/agent-history-ui-selftest.cjs
```

历史基准使用模拟正文、真实加密和文件同步；分别记录一次性迁移成本、元数据读取及热保存成本，不能将其解释为真实大模型推理性能。新格式保留按会话读取的内存边界，超长单会话的正文仍会整体读取和保存。

## 执行边界与性能门禁（2026-11-16）

- `rebuild/agent-completion.js` 负责 OpenAI SSE/Ollama NDJSON 协议、响应预算与完成状态。提前结束、长度截断或拒绝不能发布完成，也不能执行收到一半的工具回合。
- `rebuild/agent-browser-tools.js` 持有每次工具调用的 CDP 客户端。取消会关闭该客户端并等待操作结束，保留用户浏览器；已发送的导航或已发生的副作用不能承诺撤销。
- `rebuild/context-window.js` 将压缩摘要保留在 tool 消息，兼容清理旧检查点生成的 system 摘要后缀。任务授权仍由执行层单独校验。
- 该轮 Agent 与工作台本地存储共用 `engine/state-storage.js` 的文件同步、原子替换及失败清理，保留当时的加密文件格式。本轮历史记录的 V2 迁移见上方章节。
- SQLite 的 `record_decode_failures` 保留损坏分组/扩展的原始记录，诊断只返回计数。批量扩展保存保留隔离记录与分配；导出拒绝静默缺项。修复后读取或显式删除会清理对应诊断。
- `profiles:count` 返回缓存投影中的未删除环境数量；`workbench-usage.mjs` 合并侧栏计数刷新，避免读取全量环境 DTO，并隔离卸载后的迟到响应。
- `scripts/selftest-all.js` 的原生条目必须声明 `runtimes`，可声明 `argsByRuntime`。`scripts/native-test-runner.js` 从同一注册表生成 Chromium/Firefox 门禁；跳过、部分通过及超时均阻止通过，CI 保留逐项报告和日志。
- `scripts/benchmark-workbench.js` 运行默认 `obui://app` 界面，测量真实搜索提交、翻页、选择和计数载荷，包含 IPC、SQLite 与绘制等待；旧 `benchmark-real-render.js` 继续覆盖兼容界面。交互预算与纯渲染预算分别维护。

```sh
cd Browserapp
npm run selftest -- agentboundaries
npm run selftest -- metadatarecovery
npm run selftest -- workbenchusage
npm run selftest -- nativeplan
OPENBROWSER_CHROMIUM_BINARY=/absolute/path/to/chrome node scripts/native-test-runner.js --runtime chromium
OPENBROWSER_FIREFOX_BINARY=/absolute/path/to/firefox node scripts/native-test-runner.js --runtime firefox
node scripts/benchmark-workbench.js --sizes 10,100,1000 --interaction-budget-ms 1500 --output ../work/workbench-performance/report.json
```

## 桌面 CI 耗时与失败诊断

- CI #187 的 macOS 工作台基准三次在清理临时目录时超时，总计 10 分 32 秒。桌面基准现在在 GitHub Actions 的 `RUNNER_TEMP` 中为每次尝试创建独立的合成数据目录，先关闭 Electron 并提交报告，目录由 runner 随任务回收。普通本地运行仍主动清理。每次尝试的报告可在 `work/workbench-performance/attempt-*/` 找到。 [GitHub Actions #187](https://github.com/zhu748/OpenBrowser/actions/runs/45189370444/job/137743343251)
- CI #188 的 macOS 桌面套件首次报出 Agent tasks UI 失败，重跑期间整项任务达到 25 分钟上限。套件现在只有一个重试名额，macOS 仅重试失败的检查。12 分钟桌面检查和 9 分钟基准分别设限。桌面 CI 与基准推迟自动内核下载，显式启动、安装和原生浏览器门禁继续走已有路径。 [GitHub Actions #188](https://github.com/zhu748/OpenBrowser/actions/runs/45194005201/job/137759489923)
- Smoke 使用 `--skip-native` 显式跳过已有独立门禁的原生条目，继续运行同一注册表中的 Node 自测。渲染器类型检查移至并行的 lint 任务。MCP 请求超时后的取消通知使用独立清理期限，回归通过较慢的本地 HTTP 确认响应验证。

## 当前模块边界与重构约束

默认工作台的业务界面维护在 `frontend/src/workbench/`。构建入口
`frontend/build-workbench.cjs` 编译界面，再由 `rebuild/compiler/` 审核
`roxy-ui/` 产物。旧版兼容界面在 `renderer.js` 和 `ui/`，由
`OPENBROWSER_ROXY_UI=0` 启用。`npm run inventory:modules` 按职责列出
源码、测试、构建输入和发布资源，同时统计 Vue 与 TypeScript 源码行数。

| 模块 | 职责与维护约束 |
| --- | --- |
| `rebuild/local-service.js` | 依赖接线、本地数据加载、原子保存、串行写入与失败回滚；不承载领域分发分支 |
| `rebuild/local-store.js` | 解码旧工作台文件，管理分文件提交、启动预读和中断恢复 |
| `rebuild/profile-dto.js` | 工作台与引擎字段转换；高级选项和噪声字段双向共用映射；原 `local-service` 导出保持兼容 |
| `rebuild/profile-fields.js` | 双向字段别名与窗口位置编码；不进行 I/O 或加载代理转发器 |
| `rebuild/profile-index.js`、`rebuild/profile-query.js` | 环境列表索引负责窗口与分组、标签、代理的关联。查询模块负责筛选、稳定排序和分页，只为当前页转换完整 DTO。 |
| `rebuild/extensions.js` | 扩展列表先筛选和分页，再读取当前页图标。图标缓存同时限制条数和占用空间，安装与分配沿用引擎的提交路径。 |
| `rebuild/sync-service.js`、`rebuild/sync-batch-text.js` | 同步服务持有串行调度。批量文本模块负责输入校验、目标 PID 匹配、原生写入和同步开关恢复。 |
| `rebuild/local-route-registry.js` | 注册领域处理器、执行策略和串行路由的回滚字段，校验重复路由和无效声明 |
| `rebuild/routes/` | `profiles`、`collections`、`preferences`、`host`、`proxies`、`transfer` 与现有服务委派；处理器显式接收 service，不反向导入宿主服务 |
| `engine/profile-store-api.js` | `commitProfiles` 在写入前从暂存记录生成回执，在提交后通知状态监听方。HTTP 创建、编辑和复制均使用该入口。 |
| `engine/atomic-file.js` | 引擎状态、RPA 和代理库存储共用临时文件同步与原子替换。各调用方决定重试、序列化、加密和备份策略。 |
| `automation/kernel/catalog.js` | 负责 Chromium 和 Firefox 版本目录的缓存、并发刷新和已安装标记。内核管理器提供已安装版本及经过校验的元数据请求。 |
| `main/sync-session.js` | 串行协调桌面、快捷键与 HTTP 的同步启停和窗口移除。实际同步成员与界面选中项独立记录。 |
| `main/sync-ipc.js` | 窗口状态、标签页和文本操作由同步工作台与桌面 IPC 共用。布局操作直接委派给现有排列入口。 |
| `main/startup.js`、`main/workbench-ipc.js` | 协调窗口加载与运行时初始化。工作台的早期 IPC 在创建窗口前注册，就绪后分派，启动期间退出时结束等待。 |
| `main/quit-cleanup.js`、`main/quit-browser-drain.js` | 退出开始后先停止服务接收请求，等待已接收的操作，再关闭浏览器并刷盘。浏览器重试受时限约束，残余进程按已知配置目录检查，只有确认关闭和刷盘成功才运行自动备份。 |
| `main/ipc-requests.js` | 工作台 IPC 与经典窗口、代理、扩展、账号、转移和 RPA 写入共用请求跟踪。退出后拒绝新的写入，协调器等待已接收的请求。文件选择完成后再次检查退出状态。 |
| `main/user-data-path.js` | 应用和启动、RPA 日志命令共用用户数据目录解析。日志命令还接受各自的显式文件路径。 |
| `scripts/installer-verification.test.js` | 在临时目录按安装清单模拟卸载和重装，从原用户目录读回 SQLite 窗口、浏览器会话和分文件保存的工作台设置。 |
| `frontend/src/read-paged-list.ts` | 独立前端的账号、扩展和窗口列表共用页码回退和过期响应检查。页面负责筛选、菜单与选中项。 |
| `frontend/src/profiles/api.ts` | 独立前端的窗口查询、编辑、创建与生命周期操作共用类型化 IPC 入口。永久删除时提交回收站时间戳和记录修订号。 |
| `engine/launch-profile.js` | 启动结果的修订号校验与持久指纹身份迁移；Chromium/Firefox 共用，不依赖具体启动实现 |
| `engine/launch-preparation.js` | 共用的代理准备、资源闸、出口定位、IP 策略及发布；启动器保留内核选择、进程创建和资源释放 |
| `main/fatal-error.js` | 未捕获异常的单次关闭与 15 秒退出上限；停止新 IPC，退出码为 1，跳过退出自动备份 |
| `automation/shutdown.js` | 独立限时关闭 RPA 和 API，门禁关闭后等待 API 与桌面已接收请求，再刷盘并汇总失败。偏好设置修改端口时可关闭后重新监听。 |
| `automation/fingerprint/persona-locale.js`、`persona-display.js`、`consistency.js` | 指纹语言链、GPU/屏幕投影与组装后诊断；生成器保留随机抽样顺序和历史 seed 语义 |
| `automation/fingerprint/persona-ua.js` | UA 与 Client Hints 意图解析、字段别名、严格模式及实际内核版本；无 I/O，不修改输入对象 |
| `automation/user-agent.js`、`automation/fingerprint/runtime/ua-bootstrap.js` | 宿主 UA 构建与浏览器安装分开维护；安装函数只接收 JSON 配置和私有 token，源码直接接受 lint |
| `rebuild/workbench-notifications.mjs` | 可独立 lint 和行为测试的通知状态、内容转义与已读操作；生成器只注入 Vue 绑定和导入 |
| `rebuild/workbench-table.mjs` | 表格只采纳当前请求的结果，失败时保留现有列表。环境列表合并后台刷新并校正已消失的页码。 |
| `rebuild/workbench-api-settings.mjs` | 按顺序保存 API 设置，使用主进程的确认更新表单，同时保留确认期间的输入。密钥轮换走独立 IPC。 |
| `rebuild/workbench-navigation.mjs`、`rebuild/workspace-windows.js` | 主进程分配原生功能窗口，渲染进程在初始路由完成后接收待处理的导航。 |
| `engine/launch-preferences.js` | Chromium 搜索偏好写入与启动数据清理；进程、锁和失败清理由启动编排持有 |
| `engine/launch-display.js` | 时区参数校验与桌面显示查询；旧引擎导出保持兼容 |
| `engine/browser-exit.js` | 两种浏览器的退出/错误清理接线，以及发布 running item 前发生的退出重放 |
| `shared/default-preferences.js` | 无 I/O 的偏好默认值和规范化；存储层不再反向依赖 profile runtime policy |
| `shared/seeded-random.js` | 确定性随机序列；变更必须保持既有 seed 的输出兼容 |
| `automation/font-subset-path.js` | 两种字体交付路径共用的资源定位顺序，不缓存工作目录 |
| `rebuild/compiler/patch-source.cjs` | 通用 AST 补丁；每个目标必须恰好命中一次，编辑不得重叠，输出语法通过后才能写入 |

代理转发实现是引擎的必需能力。模块加载错误保留原始异常，不安装空代理桥或
伪造直连配置；纯配置解析直接依赖 `network/proxy-config.js`。

`parallel` 用于独立的引擎或网络操作。本地 JSON 写入用 `serial`，并在领域表声明可能修改的顶层字段。
`LocalService` 在队列中复制这些字段，失败时恢复原值，并移除原先不存在的字段。
由引擎或独立存储提交、同时需要保序的操作用 `serial` 和空字段列表。
`read` 在同一队列等待先前操作完成，无需创建回滚快照。
跨引擎和本地元数据的关联变更由 `profile-relations.js` 补偿。删除标签时，标签列表和 ID 水位在同一次提交中更新。
设置、筛选器、通知和活动记录调用 `save("preferences")`。项目、模板、标签、记录 ID 和关联恢复日志调用 `save("metadata")`。
同时修改两部分时调用 `save()`。存储层先写入备用偏好文件，再原子替换主索引，已有读取继续使用旧索引指向的文件。
默认工作台和独立前端在引擎初始化期间预读工作台存储。API 启动与早到的默认浏览器请求可共用这次读取，首次加载 `LocalService` 时接管数据。迁移和窗口关联恢复在引擎就绪后执行，失败时下次加载重新读盘。工作台运行后，默认浏览器通过同一队列读取单个窗口 ID。
默认工作台的启动、导航和窗口列表从路由、菜单与窗口状态模块直接导入。Agent 页面加载时，状态组件才初始化事件订阅和握手。源码自测检查首页的静态依赖，Agent 重连验收从窗口列表进入 Agent 页面验证首次连接。
Agent 与 Cookie Robot 也通过领域表分发。Agent 使用自己的存储，Cookie Robot 等待本地元数据加载。
精确路由优先，嵌套命名空间按最长前缀分发。
ESLint 对新领域处理器执行 100 行函数上限，并检查 DOM 全局引用和反向依赖。

### 测试与构建入口

`rebuild/acceptance-manifest.json` 保留工作台验收清单；
`scripts/workbench-test-registry.js` 声明运行条件并供聚合门禁和独立验收共用。
全部 Node 工作台验收均自动进入 `scripts/selftest-all.js`。界面测试通过
`selftest-helpers.cjs` 在系统临时目录创建独立数据根，不依赖先前构建留下的目录。

```sh
cd Browserapp
npm run selftest -- localroutes
npm run selftest -- compilerpatches
npm run selftest -- enginedependencies
npm run selftest -- workbenchregistry
npm run selftest -- rebuild:skills
node rebuild/acceptance-runner.cjs --list
node rebuild/acceptance-runner.cjs --runtime node --output work/acceptance-node
npm run inventory:modules
npm run selftest:all
npm run lint -- --max-warnings 0
npm run rebuild:ui
```

日常构建、自测和独立验收默认将证据写入 `work/rebuild/evidence/`。
`OPENBROWSER_EVIDENCE_DIR` 可指定统一输出根目录，相对路径以仓库根目录解析。
独立验收的 `--output` 同样相对仓库根目录解析，并传递给全部子测试。
发布验收更新历史证据时显式指定 `--output docs/rebuild/evidence`；
构建和单项检查则设置同名环境变量。常规检查不改写受跟踪的历史结果。
每项验收有独立超时，记录退出码、终止信号及源码哈希；部分 runtime 的运行
结果明确标记范围，不能解释为完整桌面验收。已纳入通用 runner 的重复 npm
入口移除后，统一使用 `npm run selftest -- rebuild:<name>`。

需要浏览器的桌面验收可显式设置 `OPENBROWSER_TEST_KERNEL_BINARY` 为已安装的
独立浏览器路径。测试辅助函数通过生产内核管理器验证后，将该路径写入各自
临时数据根的内核元数据；不修改开发者的设置，也不依赖首次下载恰好先于表单
操作完成。未设置时保留原首次启动行为，系统浏览器路径仍按生产策略拒绝。

兼容层裁决：旧界面仍保留；`live-sync-v5.js` 继承 V4，不能单独删除 V4；
Rust 代理桥仍受开关控制，未接线库能力的后续裁决继续遵循
`rust-core-decision.md`。其他领域的大规模迁移应按能力对照逐项执行。

`inventory:modules` 按来源、职责、维护状态和安装包资源策略输出
`work/module-inventory.json`，包含新增但未忽略的源码。分类是路径清单，
不代替动态加载和功能可达性证明。`fingerprint-pool`、`task-queue`、
`aspect-manager`、`window-command-bus` 保留测试源码，明确排除出安装包。
旧 UI、V4/V5 同步基类与受门控 Rust 能力继续保留兼容契约。

新增的启动准备、异常边界、通知、语言/显示投影与证据定位模块使用
100 行函数上限及显式错误处理门槛。单项行为回归包括
`fatalerror`、`workbenchnotifications`、扩展后的 `localroutes`、
`compilerpatches`、`workbenchregistry` 和 `fpalign`。
`node rebuild/maintenance-ui-selftest.cjs` 验证真实 Electron 通知弹层、
内容转义、已读操作及异常退出码，并进入三平台桌面 CI。

### 第二轮：取消、关闭与构建边界

- 启动准备在异步资源检查、出口检测、持久化返回后重新检查生命周期和配置修订。
  进度监听回调触发的停止同样有效；取消后的网络结果不能发布或继续启动内核。
- `engine.beginShutdown()` 设置永久关闭屏障；普通 `stopAll()` 仍可停止后重启，
  应用退出后则拒绝新启动，并取消等待中的启动续程。
- 正常退出保留本地服务、浏览器、存储的原有关闭顺序。致命异常提前启动同一份
  浏览器排空 Promise，避免某个本地服务挂起时将外部浏览器留给已退出的宿主。
- 自动化关闭失败也会阻止退出备份；浏览器停止未确认时不读取浏览器数据。
  各自动化关闭步骤始终继续尝试，AggregateError 保留失败步骤和原始 cause。
- `patchComponentSetups` 与普通 AST 补丁共用单次匹配、重叠检查及语法检查。
  组件只替换 setup 行为并保留原 render 表达式，校验成功后才写回文件。
- 清单区分默认工作台 CSS 与兼容 UI，并细分内核、API、存储和原生集成。

新增 Node 回归：`launchpreparation`、`automationshutdown`；已有 `lifecycle`、
`compilerpatches`、`localroutes` 补充相应边界。真实挂起回归需要独立内核：

```sh
OPENBROWSER_TEST_KERNEL_BINARY=/absolute/path/to/chrome \
  node rebuild/quit-failure-selftest.cjs --fatal-hang
```

该用例也进入 Chromium 原生 CI，明确检查浏览器进程在宿主退出之前消失。

### 第三轮：UA 随机与跨上下文注入

- `automation/editor-ua.js` 负责编辑器请求与已保存配置的合并；省略 OS/版本时
  复用已有值，显式切换 OS 时不沿用旧系统版本。Firefox 移动端预览与实际启动
  使用同一支持范围。
- `automation/user-agent.js` 分开解析 Navigator 平台与 Client Hints 平台，校验
  随机池和 uint32 seed，复制品牌条目以免一次修改污染其他环境。
  有效 seed 保留原抽样顺序和权重；自定义矛盾配置继续由一致性校验拒绝。
- UAData 接收者由原生 getter 校验，兼容 Chromium 每次读取产生新对象的行为。
  不使用 `instanceof` 接受伪造对象；两个文档分支共用高熵结果构造。
- 文档与 Worker 的可选 `formFactors` 请求等待原生能力探测，CDP 与请求头
  使用相同设备分类。Worker 交付修订提升为 9，持久指纹算法仍为 1/2。

`uarandomcontracts` 验证配置合并、平台、随机池和数组隔离；`fprealms` 验证
新对象、首次异步请求、返回值隔离和非法接收者。`uarealmsnative` 使用真实内核，
对照未注入环境核对 Windows/Android 配置在文档、iframe、Dedicated Worker、
Shared Worker、Service Worker 中的 UA、Client Hints 和 HTTP 请求头，已加入
Chromium 原生 CI。内核路径通过 `OPENBROWSER_CHROMIUM_BINARY` 指定。

144 份既有生成结果在排除私有交付桥 token 后保持一致，覆盖六种 OS 和两种
持久指纹版本。该回归与真实 Linux Chromium 检查不代表已验证原生 Windows、
macOS、Gecko、WebKit 或物理移动设备。后续优先补齐这些平台的同类门禁，
并继续核实移动设备目录的数据来源。UA 运行时代码拆分见下一轮记录。

### 第四轮：UA 源码边界与双内核验证

- `user-agent.js` 从 1,200 余行缩减为约 570 行；约 640 行安装逻辑转为可直接
  lint 的函数源码，移除一个未使用的辅助函数。宿主保留数据构建、HMAC token
  和序列化，浏览器函数不引用 Node API。
- `persona-ua.js` 承接生成器中的 UA 意图阶段，保留随机抽样位置和权重。
  Client Hints 的驼峰与下划线别名在入口统一处理，已保存配置保持不变。
  先前被忽略的版本字段现在参与一致性检查，严格模式仍优先使用实际内核。
- 修正注入配置说明中过时的 metadata fallback 差异，保留真实的 realm 差异。
- Firefox Worker 门禁复用生产初始化时的首个标签页，覆盖三个 Worker 的
  prefs 字段、HTTPS Worker 脚本改写和带认证的上游代理链，已进入原生 CI。
  CI 安装 NSS 工具，通过临时 profile 的信任库导入测试 CA。

本轮用 AST 对比确认安装函数与原模板的有效逻辑一致；144 份完整指纹回放
连同私有交付桥字段保持一致。既有生成门禁继续覆盖 240 份 V1 身份、2,000
份 V2 配置及跨宿主回放。别名检查覆盖三个配置来源、自定义/生成 UA、规范
字段优先级、严格模式和矛盾版本拒绝。

本地原生验证使用 Linux Chromium 159 与 Playwright Firefox 159：前者覆盖
UA 跨 realm 及 Windows/Android/iOS 配置的原生 API 合约，后者覆盖 V1/V2
文档、iframe、HTTP UA、数据保留和上述 Worker 交付范围。这不证明原生
Windows/macOS、WebKit、物理移动设备或所有 Firefox Worker 来源已经通过。
后续优先将同类原生门禁扩展到其他宿主平台，继续拆分 Worker 模板中的共享
协议逻辑，并核实移动设备目录中的型号、系统版本和 GPU 来源。

## 配置一致性与恢复约定（2026-11-12）

- `engine/profile-publication.js` 是环境同步与编辑命令的统一发布/持久化入口。合并写入失败时，关联的失败编辑回滚到原始状态；已经成功的后续写入和独立扩展分配不被旧失败覆盖。
- UI 启动以引擎为配置来源，仅在空引擎时迁移旧 UI 数据。现有环境的 `profiles:sync` 必须携带读到的 `rev`；API 更新也经过维护/删除检查。新增、复制、导入、代理应用与批量偏好只发送选中环境，支持 `{delta:true}` 返回。
- 主窗口可提前绘制，但第一次 `system:info` 等待完整的存储/自动化/IPC 初始化屏障。`OpenBrowserApp.whenReady()` 可供真实桌面检查等待，不能用固定延时替代；`OPENBROWSER_USER_DATA` 可显式选择隔离的数据目录。
- `cloud-ops.createBackupPackage` 统一处理手动备份、文件导出与单环境推送。完整凭据由引擎读取，UI 只传 ID 和选项。包含浏览器文件时，环境必须停止；读取期间持有维护占用，未合并的 SQLite WAL 明确拒绝。超限或不可读条目记录在 `meta.skippedFiles` / `backupWarnings`，UI 显示不完整提示。
- `automation/cloud/restore-state.js` 在修改文件或元数据前保存加密的 `cloud-restore-pending.obstate`。恢复涉及的全部 ID（包括只有配置的环境）取得占用；代理库恢复另有维护令牌。失败会补偿文件、代理、分组、环境和扩展分配；补偿失败保留占用和原始恢复材料。
- 自动化 API 启动前检查恢复日志。未提交的操作补偿回滚，已持久化提交决定的操作完成清理；重试可重复执行。此流程依赖当前数据根、凭据密钥与文件系统可用，不构成跨设备的分布式事务。
- 状态 IPC 在实际接收的行上使用不透明游标；引擎保留最多 8 份只读版本索引。历史过期或未知实例回退全量，旧对象水位仍兼容；界面替换行数组后丢弃旧游标，在途旧响应不能覆盖新编辑。
- 指纹日志在写入端统一处理嵌套 URL 和敏感键。MCP 使用公共 HTTP 传输，认证重试共用总期限，并处理正文截断、取消及按字节限额。
- `automation/mac-launcher.js` 独立生成 Dock 启动脚本。环境编号外的路径使用 shell 字面量转义；启动器不自动补 `--no-sandbox` 或宽泛远程调试 origin。新增桌面 CI 在 Linux、Windows、macOS 上执行真实 Electron/IPC/SQLite/DOM 行为检查，供应商内核仍需对应平台验收。

新增回归入口：`optimizationintegration`、`restorejournal`、`diagnosticlauncher`、`mcptransport`、扩展后的 `statusrefresh`，以及需要 Linux 显示服务的 `appstartup`。验证摘要保存在 `dev-reports/2026-11-12-optimization-verification.json`。

环境补齐、Rust 连接池过期回收、原生测试清理和基准口径修正见 [环境与原生验证续轮](dev-reports/2026-11-12-environment-native-optimization.md)；工具路径与复现命令见 [开发环境说明](dev-environment.md)。

保存退避、代理并发与验证归属、共享通信隔离和出口状态一致性的四轮审查见 [2026-11-12 深度审查与优化](dev-reports/2026-11-12-review-boundaries.md)。改前改后对照脚本为 `Browserapp/scripts/benchmark-review-boundaries.js`。

调度公平性、状态响应精简与恢复跨重启保护见 [调度、状态响应与恢复中断保护优化](dev-reports/2026-11-11-queue-status-recovery-optimization.md)。

本轮凭据、存储完整性、RPA 并发与正则隔离、更新签名和性能测量见 [安全、执行边界与恢复优化](dev-reports/2026-11-11-security-runtime-optimization.md)。

- `automation/rpa/regex.js` 与 `regex-worker.js`：有界、可终止的自定义正则执行。
- `automation/event-loop-monitor.js`：直接读取事件循环直方图分位数，不对均值取分位数。
- `automation/storage-diagnostics.js`：对 UI 输出脱敏后的恢复提醒，原始失败记录保留在存储层。
- 所有 RPA 执行入口共用任务体调度；超时不能在底层工作结束前释放资源槽位。
- 环境加载和完整 UI 同步不能按显示数量截断；RPA 输入预算与环境存储完整性分别管理。

代理/RPA 退出排空、设置读写与恢复、API 密钥并发的后续四轮检查见 [持久化与并发优化记录](dev-reports/2026-11-11-persistence-concurrency-followup.md)。

DNS、下载连接、RPA 变量隔离和 CSV 导出的本次五轮检查见 [网络与 RPA 复核记录](dev-reports/2026-11-11-network-rpa-csv-review.md)。

本轮列表 DOM 更新、RPA 步骤契约与任务记录整理见 [2026-11-11 项目复审](dev-reports/2026-11-11-review-followup.md)。

后续队列、批量操作、同步文本和显示缓存的连续迭代见 [优化与复审记录](dev-reports/2026-11-11-iterative-optimization.md)。

本次执行边界、下载、DNS 与凭据备份的深度复核见 [六轮审查记录](dev-reports/2026-11-10-deep-review.md)。

CDP 连接复用、RPA 文件操作、API 嵌套凭据和状态索引的本次复核见 [通信与文件处理审查](dev-reports/2026-11-10-cdp-rpa-and-response-review.md)。

后续扩展同步、会话选择竞争与流式导入优化见 [同步与流式输入复审](dev-reports/2026-11-10-sync-session-and-streaming-review.md)。

本项目由 Electron 桌面宿主、浏览器环境引擎、UI、自动化服务、网络代理和可选 Rust 核心组成。下面按职责定位源码；生成数据、浏览器内核和检查工具分别维护。

| 类别 | 入口与目录 | 负责的工作 |
| --- | --- | --- |
| 桌面宿主 | `Browserapp/main.js`、`preload.js`、`host-bridge.js` | 窗口、IPC、退出顺序、宿主能力桥接 |
| 扩展 IPC | `Browserapp/main/extensions-ipc.js` | 扩展安装/分配/删除路由和有界重启；通过宿主传入的可信 IPC 注册函数挂载 |
| 内核 IPC | `Browserapp/main/kernel-ipc.js` | 14 个内核查询、下载、安装、校验、固定版本和文件选择频道；使用同一可信注册入口 |
| 环境 IPC | `Browserapp/main/profile-ipc.js` | 15 个环境管理频道，统一移除前的同步选择清理；同步状态由宿主持有并通过回调注入 |
| 自动化 IPC | `Browserapp/main/automation-ipc.js` | 22 个 RPA、模版、API Key 与 MCP 频道；注入可信注册入口，并在每次调用时获取当前自动化服务及窗口。临时步骤先校验再创建任务 |
| IPC 结果契约 | `Browserapp/shared/ipc-result.js` | 经典界面、默认工作台和源码工作台共用解包逻辑。通过普通对象传递错误详情，保留冲突修订、已完成数量和剩余记录 ID。 |
| 数值与坐标契约 | `Browserapp/shared/profile-values.js` | UI/Node 共用无宿主依赖的有限数值、经纬度及成对坐标校验；空值、布尔值及越界坐标不能成为有效位置 |
| 代理脱敏 | `Browserapp/shared/proxy-redact.js` | 浏览器与 Node 共用一份字符串脱敏实现；`automation/proxy-redact.js` 保留原有 require 入口 |
| UI 持久化 | `Browserapp/ui/ui-state-store.js` | 通过回调读写存储和当前状态，统一立即保存、日志/出口事件合并保存、退出排空、配额降级与凭据脱敏；降级保留规范的 note/tag 字段 |
| 编辑会话 | `Browserapp/ui/ui-profile-commands.js` | 打开与保存控制器通过明确回调访问状态；过期/取消的请求不显示。代理关联使用第一次保存返回的版本，不能借用后台刷新的新版本重试旧草稿 |
| UI 交互 | `Browserapp/renderer.js`、`ui/`、`renderer-*.js` | DOM、表单、交互状态、页面切换 |
| 分组界面 | `Browserapp/ui/ui-groups.js` | 分组页面、编辑对话框、删除分组、批量移动环境；事件绑定由 renderer 负责 |
| 列表数据逻辑 | `Browserapp/ui/ui-profile-list.js` | 搜索、分组过滤、收藏/运行状态筛选、高级筛选、排序、分页、统计；同时支持浏览器和 CommonJS |
| 列表行更新 | `Browserapp/ui/ui-profile-rows.js` | 维护显示字段的缓存键，按可见页 ID 复用、替换、移动及删除行；未变化的行保持原 DOM 位置；renderer 提供行构造和选择状态 |
| 环境批量集合 | `Browserapp/ui/ui-profile-batch.js` | 按 ID 集合线性移除、回收或恢复环境；保留顺序和已有记录引用，供批量操作与回滚共用 |
| 同步文本数据 | `Browserapp/ui/ui-sync-text.js` | 文本分行、顺序/随机分发及游标、会话数字排序；每次排序只建立一份会话索引，编号解析与 DOM 无关 |
| 环境状态合并 | `Browserapp/ui/ui-profile-state.js` | 启动时按 ID 合并环境并恢复匹配的备用代理凭据。轮询合并只复制变化行，未变化时保留数组和对象引用；明确的 null 清除旧出口信息 |
| 事件刷新调度 | `Browserapp/ui/ui-refresh-scheduler.js` | 合并事件、串行刷新、保留执行期间的迟到请求、暂停及恢复；不依赖 DOM |
| 引擎协调 | `Browserapp/engine.js` | 公开 `BrowserEngine`、生命周期协调、状态快照、持久化调度 |
| 引擎成员组合 | `Browserapp/engine/compose.js` | 安装前检查全部领域贡献的重名、访问器和继承成员覆盖；`BrowserEngine.methodOwners` 提供只读成员归属，保留原调用接口 |
| 环境维护占用 | `Browserapp/engine/profile-maintenance.js` | 同步检查并占用整批环境；恢复文件期间阻止启动、删除、回收、缓存清理和外部同步，内部提交使用持有者令牌 |
| 引擎状态投影 | `Browserapp/engine/status-api.js` | 脱敏快照、配置 Map 缓存版本和运行状态增量；statusRev 跟踪运行变化，rev 继续用于编辑冲突；可信 UI 响应省略其未使用的水位表，默认公开返回格式兼容 |
| 状态刷新控制器 | `Browserapp/ui/ui-status-controller.js` | 从真实行构造水位，共享直接/调度 IPC、线性合并增量并丢弃旧快照响应；full 响应直接复用 rows |
| 会话选择控制器 | `Browserapp/ui/ui-session-controller.js` | 无 DOM 的会话选择合并及串行刷新；响应返回后读取当前勾选和同步状态，迟到调用共享一次后续刷新并等待其完成 |
| 云恢复文件暂存 | `Browserapp/automation/cloud/file-restore.js` | 整批验证后暂存新文件，保留原文件用于失败回滚；清单/新文件落盘后才提交；跨重启检查未完成目录，成功提交/回滚的残留可自动清理 |
| 引擎领域模块 | `Browserapp/engine/` | 启动、Firefox 启动、清理、Profile CRUD、代理、指纹交付、资源限制、扩展管理 |
| 启动参数策略 | `Browserapp/engine/launch-arguments.js` | 构建基础与最终 Chromium 参数；通过输入传入代理端点、DPI 和窗口位置，返回拒绝的自定义参数。进程、锁和资源清理由启动编排持有 |
| 环境同步准备 | `Browserapp/engine/profile-sync.js` | 暂存校验、凭据恢复、代理合并、扩展继承和网络失效记录；整批成功后才发布到引擎 |
| 会话查询 | `Browserapp/engine/session-api.js` | 跨 UI/API 共享有界查询队列，合并同一运行实例的重叠查询，过滤退出及重启后的旧结果 |
| 扩展管理 | `Browserapp/engine/extensions-api.js` | 读取元数据、安装/重载/删除、分配、按扩展汇总环境；通过 prototype mixin 保持原调用接口 |
| 本地控制面 | `Browserapp/automation/local-api-server.js`、`mcp-server.js`、`protocol/` | HTTP/MCP 路由、输入和权限校验、协议转换 |
| API 路由定义 | `Browserapp/automation/api/route-registry.js` | 每组别名只定义一次 HTTP 方法及处理器；方法门禁与路由分发共用定义，构造服务时校验完整处理器集合 |
| API 领域处理器 | `Browserapp/automation/api/*-routes.js`、`controllers.js` | 环境/浏览器、代理、同步、RPA、应用/扩展分属独立控制器，各自显式持有依赖；HTTP 服务只负责传输、认证及分发 |
| API 输入与响应 | `Browserapp/automation/api/input.js`、`profile-ids.js`、`responses.js` | 外部字段别名转换、ID 选择解析、公共响应封装及凭据脱敏；输入规则与网络服务器分离 |
| API 嵌套凭据 | `Browserapp/automation/api/responses.js` | 主账号、多账号、2FA 和备用代理统一脱敏，保留引擎持有的原始数据；复制环境清空所有账号行 |
| API CDP 地址 | `Browserapp/automation/api/devtools.js` | 查询真实浏览器 GUID；列表查询最多并发 8 项，同一运行实例复用在途请求，退出/重启的旧结果丢弃。每次尝试的 600ms 期限落实到 HTTP 连接 |
| 自动化执行 | `Browserapp/automation/rpa-engine.js`、`rpa-store.js`、`task-queue.js`、`task-scheduler.js` | 步骤执行、任务记录、并发与排队 |
| 自动化调度 | `Browserapp/automation/task-scheduler.js` | 全局并发上限与每个 key 的 FIFO 共用队列；等待 key 不占执行槽，取消可从队列中直接移除；超时后仍等底层工作结束才释放 key 和槽位 |
| RPA 动作注册与分析 | `Browserapp/automation/rpa/step-registry.js` | 每个执行器集中声明动作别名；一次有界遍历同时提供未支持动作与敏感能力统计，执行图校验限制循环引用、深度和总步骤数 |
| RPA 步骤结构 | `Browserapp/automation/rpa/step-shape.js` | 执行器、校验器与模板预处理共用参数包和分支读取规则；支持 params.config，保持顶层数组优先及异常分支的既有语义 |
| RPA 任务记录 | `Browserapp/automation/rpa/task-records.js` | 单条与批量创建共用字段和默认值；按原顺序线性清理最旧终态记录，保留 pending/running 任务 |
| RPA 文件路径 | `Browserapp/automation/rpa/paths.js` | 输出与文件输入的物理路径校验；解析已存在的父目录，拒绝子路径中的外逃/悬空链接。表格导入保留 Desktop/Documents/Downloads、OneDrive 等明确允许的目录 |
| RPA 文件动作 | `Browserapp/automation/rpa/file-steps.js`、`rpa/csv.js` | 文本/CSV/JSON 文件动作与 CSV 编解码；保留 RpaEngine 的公开方法，导出按块写临时文件，成功后替换目标，失败或取消时清理临时文件 |
| RPA 流式输入 | `Browserapp/automation/rpa/file-input.js` | CSV/文本按 64 KiB 读取并检查取消，CSV 状态跨块保留；结果完成后才发布到变量，JSON 仍按完整文档读取 |
| RPA 容量策略 | `Browserapp/automation/rpa-store-budget.js` | 按 UTF-8 字节预算回收旧任务、日志与结果；保留最新任务、pending/running 任务及计划/模板 |
| RPA 变量 | `Browserapp/automation/rpa/variables.js` | 无浏览器依赖的变量复制、插值、条件值解析与结果快照；循环对象隔离可变子对象，BigInt 结果转为十进制字符串，特殊键不改变对象原型 |
| 持久化 | `Browserapp/engine/persistence.js`、`engine/state-storage.js`、`automation/profile-store-sqlite.js`、`local-settings.js`、`coalesced-writer.js` | 引擎保存/退出排空/导出、原子替换、SQLite、设置、合并写入、凭据加密 |
| 浏览器通信与同步 | `Browserapp/cdp.js`、`live-sync-v5.js`、`automation/window-sync-bridge.js`、`native-*.cs` | CDP、窗口/输入同步、原生平台能力 |
| CDP 长连接 | `Browserapp/network/cdp-connection.js` | RPA、池化命令与窗口同步共用握手、命令多路复用及退出结算；cdp.js 负责连接池和浏览器发现，live-sync-v4.js 保留构造参数及同步专用超时的兼容入口 |
| 扩展页面同步 | `Browserapp/automation/sync/extension-pages.js` | 当前分配对应的扩展身份、缓存、捕获许可、页面索引及连接生命周期；注入文本和 binding 名由同步宿主显式传入 |
| 扩展路径身份 | `Browserapp/automation/extension-identity.js` | 安装与同步共用路径比较和 Chromium 路径 ID；Windows 折叠比较大小写，POSIX 保留大小写 |
| 扩展安装通信 | `Browserapp/extension-pipe.js` | 安装器管道帧、命令结算、进程退出和扩展协调；EOF/写入错误立即清理并拒绝后续命令，关闭进程使用一个 5 秒等待期限 |
| 网络与代理 | `Browserapp/proxy-forwarder.js`、`automation/proxy-store.js`、`doh-resolver.js`、`downloader.js` | SOCKS/HTTP、代理探测、DNS、下载 |
| 地址与探测数据 | `Browserapp/network/address-policy.js`、`network/probe-results.js` | 共用主机名/IP 规范化、内网与 metadata 分类，以及无 I/O 的探测响应归一化和错误分类 |
| 代理配置 | `Browserapp/network/proxy-config.js` | 代理输入解析、规范化、浏览器端点与脱敏显示；proxy-forwarder.js 保留既有公开导出 |
| 代理身份 | `Browserapp/network/proxy-identity.js` | 纯端点、协议、账号身份比较及环境关联 ID 规则；原 engine/proxy-helpers.js 兼容转发，并保留重试编排 |
| 代理分配统计 | `Browserapp/automation/proxy-usage.js` | 分配容量校验和使用统计；每次快照建立关联 ID/端点索引，保持手填无协议端点的兼容匹配，不缓存跨快照的可变记录 |
| 云同步领域 | `Browserapp/automation/cloud/` | merge.js 处理配置冲突与远端来源；package-crypto.js 维护 OBE1 兼容和异步密钥计算；profile-data.js 处理有界文件读写；limits.js 共用写入/恢复限制；transport.js 适配共享 HTTP 传输 |
| 云同步编排 | `Browserapp/automation/cloud-sync.js`、`cloud-ops.js` | 前者保留包构建及提供商接口，后者协调宿主状态、设置和恢复。浏览器数据仅在远端配置被选中时恢复，代理保存失败必须上抛 |
| 通用出站请求 | `Browserapp/network/outbound.js` | 代理提取/刷新 URL 的校验、重定向与正文大小限制。与模板同步共用 socket 实际使用的 DNS 答案校验，metadata 始终禁止；内网策略由调用方显式决定 |
| HTTP 传输 | `Browserapp/network/http-request.js` | Node HTTP/HTTPS 的字节上限、完整响应读取、重定向与连接清理；一个绝对期限覆盖整条重定向链，支持 AbortSignal。代理出站、模板同步及内核元数据共同使用 |
| 内核归档 | `Browserapp/automation/kernel/archive.js` | 归档成员校验、解压、符号链接检查和安全安装路径；内核选择与安装编排仍由 browser-kernel.js 负责 |
| 内核发现 | `Browserapp/automation/kernel/discovery.js` | 平台路径、文件树查找、打包资源发现和版本清单读取；不下载、不启动进程、不修改安装元数据。browser-kernel.js 保持原有公开导出 |
| 内核摘要信任 | `Browserapp/automation/kernel/archive-trust.js` | 摘要读取、提取、原子文件写入与有界记录；同进程按目录串行合并 pin 写入，查询等待此前已入队的写入 |
| 内核元数据 | `Browserapp/automation/kernel/metadata.js` | 可信主机 JSON/文本读取；每跳校验目标，响应限额按 UTF-8 传输字节执行，内核选择与安装编排不再重复实现流读取 |
| 商店响应读取 | `Browserapp/chrome-store-metadata.js`、`automation/response-body.js` | 商店页面/图标/CRX 下载与缓存、正文读取字节限制和流取消 |
| 指纹构建与注入 | `Browserapp/automation/fingerprint/`、`user-agent.js`、`kernel-init-sync.js` | Persona 构造、主页面/Worker 注入、内核字段映射 |
| 注入运行片段 | `Browserapp/automation/fingerprint/runtime/`、`runtime-source.js` | 页面按 9 个领域、Worker 按 4 个领域组织；固定顺序拼接到原有 IIFE，不新增页面全局变量或额外函数作用域。构建配置、缓存及字体载荷编排保留在原入口 |
| Rust 核心 | `crates/openbrowser-core/src/{proxy,sync,process,tls}` | 可选代理桥、同步/进程/TLS 库；生产接线范围见 `rust-core-decision.md` |
| 构建与开发工具 | `Browserapp/scripts/`、`.github/workflows/` | 启动、打包、获取内核、检查注册表、性能基准、CI |
| 发布资源清单 | `Browserapp/scripts/runtime-manifest.js` | 显式列出顶层运行入口及资源领域，保留原生辅助程序和供应商树；排除开发、自测与审计工具，并检查复制后的目录 |
| 自动检查 | `Browserapp/automation/selftests/`（Node 自测统一位置）、`rebuild/*-selftest.cjs` | Node 单元/集成检查、真实内核检查；是否进入聚合执行由 SUITE 注册表决定；根目录不再存放自测脚本 |
| 手动审计工具 | `Browserapp/automation/*audit*.js`、`final-release-regression-runner.js` | 对抗审计和发布验收；运行前确认内核、系统、网络及数据目录前提 |
| 数据与资源 | `Browserapp/automation/data/`、`assets/`、`kernels/` | 生成语言数据、字体/图像、第三方内核；内核存在指针文件时仍需物化和校验 |

## 已建立的模块边界

- `renderer.js` 从 `window.OpenBrowserProfileList` 调用数据操作；DOM 创建和事件处理继续由 UI 层负责。`index.html` 必须先加载列表模块，加载顺序由自测检查。
- 列表行位置、显示缓存键和复用规则由 `OpenBrowserProfileRows` 维护；未变化页不得重新移动节点，选择变化只更新复选框。新增渲染字段需同步更新 `ui-profile-rows.js` 中的 `profileRenderKey()`。
- `OpenBrowserProfileState` 和 `OpenBrowserRefreshScheduler` 同样先于 renderer 加载，仅各暴露一个命名空间；数据合并和刷新调度可在 Node 中独立验证，无需添加跨脚本函数全局变量。
- 状态事件的刷新在前一个请求结束后再调度下一次；执行期间的多个事件合并为一次后续刷新。窗口隐藏时保留待办，重新可见时恢复。直接调用的其他刷新入口仍有各自行为。
- `filterProfiles` 的参数包含查询、分组、顶部标签、高级条件、运行状态查询和排序。字段定义集中在列表模块；高级标签筛选与字段搜索均支持 `tag` 和 `tags`。
- `summarizeProfiles` 每次调用构建新统计。一次列表渲染将同一份统计传给分组栏和标签栏，避免额外扫描，也能反映对 Profile 对象的原地修改。
- `extensions-api.js` 沿用引擎现有 mixin 方式。调用方继续使用 `engine.listExtensions()` 等方法；扩展分配修改负责失效状态缓存和发出通知。
- `persistence.js` 统一引擎保存、退出排空和状态导出。`flushPersistence()` 会传播写入失败，并等待执行期间新增的请求。通用合并写入器的 `keepAlive` 选项仅在请求等待期间维持命令行进程生命期。
- `syncProfiles()` 每次校验传入对象，不依据可变对象的引用跳过校验；写入只经过统一 `persist()`，避免在合并写入前重复扫描、哈希及保存。SQLite 元数据及扩展 UPSERT 通过 SQL 条件跳过内容相同的行，无需维护额外快照缓存。
- 同步准备阶段不修改 live Map 或已有分配 Set；全部输入通过后才发布。重复 ID 按输入顺序合并，后一个脱敏输入可继承前一个暂存记录的凭据。数据库失败时仍保留待重试的内存状态，输入校验的原子性与数据库原子性分别由各层负责。
- `ProfileStoreSqlite.saveEngineState()` 在一个外层事务内保存元数据、扩展、分配、Profile。11 处原事务模板共用同步 `withTransaction()`；嵌套调用使用保存点。回滚统一失效 Profile 哈希和分配快照，避免重试跳过未提交数据。分组和其他存储有各自的保存入口。
- Profile 哈希分两段写入 SHA-256，中间使用 NUL 分隔，避免对整个 Profile JSON 再做一次 JSON 转义。哈希仅用于内存差异缓存，关闭数据库连接时也会清空。
- `sessions()` 同一引擎最多并发查询 8 个环境，同一运行对象和端口的重叠调用共享请求。查询前后均检查运行实例，保持输出顺序和逐项错误。数量较大时有排队等待；CDP HTTP 的默认 5 秒绝对期限会真正销毁超时连接，调度器不会提前释放仍在执行 I/O 的名额。
- `ProfileStoreSqlite.saveAssignmentsDiffed()` 比较独立的 Set 快照，将变化的环境分配写入一个事务。直接分配、删除扩展/环境和关闭数据库会失效快照；返回给调用方的 Set 不与快照共享可变对象。
- UA 构建器直接生成规范的脚本，不再由 `engine.js` 在加载时替换导出函数；CDP 的旧脚本兼容修正仍保留。
- 异步任务的 `drain()` 等待调度器完成通知。它包含等待期间新入队的任务；`destroy()` 拒绝排队任务，等待正在运行的任务结算后才完成排空。
- RPA 分开记录运行与排队任务，支持排队取消；全部停止也覆盖正在创建记录的计划。正在执行的步骤仍按协作式取消处理，运行标记由 `finally` 释放。
- RPA 自动启动先发布共享 Promise，再进行可能异步的日志写入；同一环境的并发调用复用该 Promise。
- RPA 私有存储使用紧凑 JSON，容量回收与实际文件使用相同的字节口径。可回收历史记录采用批量移除，每条任务的尺寸在一次回收中缓存使用。
- 商店的页面、图标和 CRX 共用 `readResponseBuffer()`，按字节执行 4 MiB、2 MiB、120 MiB 限制。页面/图标的超时涵盖完整正文读取，拒绝或超限时取消流；不支持流的兼容适配器只能在缓冲完成后检查大小。

## 修改时的维护约定

1. 新增规则优先放入已有领域模块。无 DOM 的数据计算使用明确输入和返回值，避免再增加跨脚本全局变量。
2. 修改引擎 Profile、运行态或扩展分配时，检查 `status()` 快照缓存的失效时机。
3. 批量变更先校验完整输入，再修改状态；数据库支持整批事务时一次提交。磁盘目录删除与数据库事务仍是两个阶段，不能假定它们有共同回滚能力。
4. 新增内核无关自测登记在 `scripts/selftest-all.js` 的 SUITE 中，使用 `npm run selftest -- <name>` 调用。真实内核检查单独声明所需平台和内核。
5. 性能改动同时保留行为检查和可重复测量。`scripts/benchmark-review.js` 比较局部 CPU 路径，桌面性能另行记录事件循环延迟、IPC 载荷、内存和浏览器数量。
6. 修改命令的 `id` 必须与 `profile.id` 相同且目标已存在；创建环境继续使用现有创建/同步入口。不要通过全量同步绕开编辑版本冲突。
7. `profiles:apply-commands` 和 `profiles:editor-state` 返回 `{ ipcResult: 1, ok, value/error }`。preload 原样转发普通数据，renderer 在 contextBridge 之后调用 `unwrapIpcResult()`。其他既有 IPC 返回格式不变。
8. 状态轮询继续脱敏。每次打开编辑器，仅可信 UI 使用 `profileForEdit()` 获取完整字段及配对版本号；表单不能使用轮询缓存里的新版本号搭配本地旧字段。发生冲突时可刷新源数据供重新编辑，当前旧草稿不获得新版本号。调用方需要在编辑器打开后执行操作时，应 `await openProfileEditor()` 并检查返回值。
9. 新增顶层运行文件必须加入发布清单。自测应验证实际复制及本地 require/HTML 资源闭包；供应商内核、字体与扩展资源树保持原结构。
10. 新的后台模块不能依赖浏览器全局对象，UI 不能依赖宿主进程全局对象。ESLint 对 engine/main/network/kernel/API 与 UI/shared 的相应边界进行检查。
11. Profile revision 是引擎存活期间的单调序号，调用方只比较是否相同，不假设某一环境每次恰好加一。删除/重建与 clear 不重用旧序号；无需为所有历史 ID 保留永久计数表。
12. 出站 DNS 策略应直接作为 socket 的 lookup 使用，检查同一次查询的所有答案；不要先单独查询/检查，再让 socket 重新解析。该策略接线范围是 `network/outbound.js` 和模板同步；浏览器自身及代理上游的解析有各自策略。
13. HTTP 的 socket 空闲超时不能代替总期限。共享传输在响应 end 前保留绝对期限，并处理 error/aborted/提前 close；拒绝和跳转会销毁旧连接。跨 origin 跳转移除 Cookie、Authorization 等敏感头，每跳仍由调用方 URL 策略校验。模板请求保留原有不自动跟随跳转的行为。
14. 静态 RPA 执行图最多允许 64 层嵌套、10,000 个步骤，超过限制或包含循环引用时明确拒绝。任务在分配浏览器前检查；商店预处理也检查图形边界。动作是否可执行与图是否安全分别判断，便于展示暂不支持的商店模板。
15. RPA 文件路径必须同时满足逻辑目录和物理目录边界，新增文件也要检查已存在的父目录。允许的根目录本身可重定向到 OneDrive 等位置，但其子链接不能外逃。路径验证与后续文件操作仍是两个阶段，不构成防御其他进程并发替换路径的原子文件系统沙箱。
16. `syncProfiles()` 已等待持久化完成，创建/复制 API 不再补写第二次。直接修改 Map 的入口仍负责保存和缓存失效。
17. 自定义位置无效时不回退到其他来源，保持未知；合法的 `(0, 0)` 继续有效。API 的 `geolocation` 参数非法时返回 HTTP 400；旧数据清洗将非法坐标对转换为两个 null。
18. API 新处理器加入对应领域控制器和路由注册表；不再向 HTTP 服务添加业务方法。编辑器保存测试直接调用公开控制器，不截取 renderer 源码。
19. UI 初始化的首次脱敏保存必须发生在缓存和告警状态初始化后；日志与出口事件共用 `uiStateStore.request()`，立即保存会消费待写请求，pagehide/beforeunload 只排空待写状态。
20. 非显式 UI 同步中的多账号凭据只按相同行号和用户名恢复；明确的 credentialsAction=replace/clear 不恢复旧值。备用代理优先按行和端点恢复，唯一端点才允许跨行匹配。
21. 修改注入片段必须检查完整拼接后的脚本，保持片段顺序和共享词法变量可见性；单个片段本身并非独立运行脚本。
22. 云备份包流程调用异步加密/解密，原同步 encryptPayload/decryptPayload 只保留兼容入口。新旧 KDF 成本的 OBE1 包都必须可恢复，异步改动不能取消认证或复用 IV。
23. 云恢复配置和浏览器文件共用 mergeProfileState 的来源结果；local-wins 和本地时间较新的冲突不能写入远端文件。写入前检查整批 ID 及运行状态；文件、代理、设置和引擎存储仍不是一个共同事务。
24. 浏览器数据的写入和恢复使用 cloud/limits.js 的同一组上限；零剩余额度不能回退默认值。备份读取必须按实际字节限额，不能只相信先前 stat 的文件大小。

25. 恢复文件与配置的维护占用在第一次异步 I/O 前整批取得，并持续到回滚和元数据保存结束；失败回滚保留占用及恢复目录，不能继续启动该环境。跨重启补偿依靠加密恢复日志和文件清单，不能仅凭内存占用判定恢复完成。
26. 云恢复的旧 overwrite/remote-wins 参数现在明确表示“同 ID 云端优先，本地独有环境/分组/代理保留”。恢复只向引擎提交选中远端记录；引擎值优先于 renderer 脱敏快照，返回实际引擎列表。公开纯 mergeProfiles 的旧覆盖计算接口保留。
27. 状态水位使用 statusRev 的不透明字符串，包含引擎实例与运行状态版本；编辑命令继续比较数值 rev。启动/停止/端口/网络/扩展变化不能被配置版本未变而漏掉。
28. UI 游标绑定实际接收的内存行，不单独持久化；替换行后退回对象水位或完整同步。full 响应直接使用 rows，不能再请求一次完整状态。等待期间若编辑替换了行数组，旧响应必须丢弃。无变化增量保留数组引用。

29. 状态版本索引随快照数组复用，按只读对象传递；替换行或版本必须生成新数组。不得原地改写 status() 返回的数据或 UI 控制器持有的行。索引复用不改变脱敏、移除检测或旧响应丢弃规则。
30. CSV 引号内的换行、逗号、双引号和首尾空格是单元格数据；仅非引号字段继续 trim。CSV/文本输入按块解码，取消时不发布部分结果；导出按块写入并检查取消。JSON 输入及导入后的结果仍完整驻留内存，暂不添加输入大小上限。
31. 扩展捕获许可来自当前分配；空分配不允许捕获任何扩展页面。实际浏览器 ID 必须对应分配路径，不能把全部 loadedExtensions 当成授权。缺少实际 ID 时使用 manifest.key 或 Chromium 的路径身份算法。
32. 同步停止需要同时关闭已建立连接和在途握手；异步恢复点检查会话代次、主环境及连接归属，禁止旧连接回写新会话的 Map。
33. 会话列表刷新在响应提交时读取当前选择，避免回滚 IPC 期间的新操作；执行期间的新请求共享后续刷新，其 Promise 等待后续请求实际完成。
34. 扩展安装和同步使用同一份路径身份规则。不能在 POSIX 平台统一 toLowerCase；安装器退出监听在发送 Browser.close 前注册，进程退出后不再等待命令响应或重新创建退出等待。

## 本地检查

在 `Browserapp/` 执行，使用 Node 22.13+（22.x）或 24+，与 `package.json` 一致；
`TMPDIR` 需指向真实存在、可写的目录。

```bash
npm ci --include=dev --ignore-scripts
npm run lint
npm run selftest:all
npm run selftest -- profile-list
npm run selftest -- extensionsapi
npm run selftest -- profilebatch
npm run selftest -- sched
npm run selftest -- crx
npm run selftest -- ui-modules
npm run selftest -- enginepersistence
npm run selftest -- sqliteassignments
npm run selftest -- uabuilder
npm run selftest -- groupsui
npm run selftest -- rpalifecycle
npm run selftest -- rpabudget
npm run selftest -- rpaopen
npm run selftest -- extensionsipc
npm run selftest -- kernelipc
npm run selftest -- profilesync
npm run selftest -- profilestate
npm run selftest -- refreshscheduler
npm run selftest -- sqlitenoop
npm run selftest -- storeresponse
npm run selftest -- enginetransaction
npm run selftest -- enginesessions
npm run selftest -- cdpdeadline
npm run selftest -- profileipc
npm run selftest -- addresspolicy
npm run selftest -- profilecommands
npm run selftest -- editorsave
npm run selftest -- runtimemanifest
npm run selftest -- apiroutes
npm run selftest -- rpavariables
npm run selftest -- editoropen
npm run selftest -- outbounddns
npm run selftest -- archiveconcurrency
npm run selftest -- httpboundaries
npm run selftest -- rparegistry
npm run selftest -- rpapaths
npm run selftest -- profilevalues
npm run selftest -- apiinventory
npm run selftest -- launcharguments
npm run selftest -- automationipc
npm run selftest -- uistatestore
npm run selftest -- enginecompose
npm run selftest -- cloudmaintenance
npm run selftest -- statusrefresh
npm run selftest -- cloudrestore
npm run selftest -- cloudcrypto
npm run selftest -- cloudtransport
npm run selftest -- proxyusage
node scripts/benchmark-ui-polling.js 9ae738a 10000
node scripts/benchmark-review.js 0c06ae8
node scripts/benchmark-persistence.js
node scripts/benchmark-rpa-budget.js 0c06ae8
node scripts/benchmark-maintenance.js 65ddc51
node scripts/benchmark-session-persistence.js 65ddc51
node scripts/benchmark-snapshot-paths.js 0e66932
node scripts/benchmark-status-merge.js c8c4102
```

后续拆分重点及本轮证据见 [性能与可维护性审查](dev-reports/2026-11-10-performance-maintainability-review.md)。
继续优化的结果见 [第二轮持久化与模块边界优化](dev-reports/2026-11-10-round2-persistence-and-modules.md)。
RPA 与主进程的后续改动见 [第三轮 RPA 生命周期与容量回收](dev-reports/2026-11-10-round3-rpa-lifecycle-and-budget.md)。
本次同步、刷新、下载与分类复审见 [项目复审与优化记录](dev-reports/2026-11-10-project-review.md)。
下一轮查询并发、事务和哈希优化见 [会话与事务优化记录](dev-reports/2026-11-10-next-optimization.md)。
API 控制器、启动参数、内核发现和编辑保存的本轮调整见 [模块分类与校验优化记录](dev-reports/2026-11-10-modular-optimization.md)。
UI 状态持久化、注入领域片段及引擎成员组合见 [第二轮 UI 与注入模块优化](dev-reports/2026-11-10-round2-ui-and-injection.md)。
本轮云同步及代理统计优化见 [云同步与代理统计复审](dev-reports/2026-11-10-cloud-proxy-review.md)。

后续维护占用、文件回滚和运行状态增量修复见 [恢复与状态刷新优化](dev-reports/2026-11-10-restore-status-followup.md)。
