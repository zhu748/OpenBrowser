package automation

// BuiltinHub returns the curated local Template Hub items. There is no remote
// store dependency; all entries are OpenBrowser-owned and executable locally.
func BuiltinHub() []HubItem {
	return []HubItem{
		{
			ID:          "openbrowser-rpa-reference",
			Name:        "OpenBrowser 自动化流程参考",
			Description: "使用结构化浏览器步骤检查当前标签页并读取页面标题，避免依赖任意脚本沙箱。",
			Category:    "workflow",
			Badge:       "Skill",
			Version:     "v1",
			SkillName:   "automation-script-writing",
			Steps: []Step{
				{Action: ActionListTabs, Label: "列出当前标签页"},
				{Action: ActionEvalRead, Expression: "document.title", Label: "读取当前页面标题"},
			},
		},
		{
			ID:          "openbrowser-stable-interact",
			Name:        "OpenBrowser 稳定交互参考",
			Description: "先读取页面状态与正文摘要，再执行等待或后续交互步骤，每步记录耗时与结果。",
			Category:    "interact",
			Badge:       "Skill",
			Version:     "v1",
			SkillName:   "playwright-rpa-enhance-skills",
			Steps: []Step{
				{Action: ActionEvalRead, Expression: "location.href", Label: "读取当前地址"},
				{Action: ActionWait, WaitMs: 300, Label: "短暂等待页面稳定"},
				{Action: ActionEvalRead, Expression: "(document.body && document.body.innerText ? document.body.innerText : '').slice(0, 600)", Label: "读取页面正文摘要"},
			},
		},
		{
			ID:          "openbrowser-local-env",
			Name:        "OpenBrowser 本地环境管理",
			Description: "检查目标运行环境的标签页与 Cookie 数量（不记录明文 Cookie 值），核对本地运行状态。",
			Category:    "env",
			Badge:       "Skill",
			Version:     "v1",
			SkillName:   "openbrowser-localapi-skills",
			Steps: []Step{
				{Action: ActionListTabs, Label: "枚举运行中的标签页"},
				{Action: ActionExportCookies, Label: "统计 Cookie 数量"},
			},
		},
		{
			ID:          "openbrowser-browser-auto",
			Name:        "OpenBrowser 浏览器自动化",
			Description: "在目标环境打开指定本地或 http(s) 页面，等待加载后读取页面标题与文本确认。",
			Category:    "browser",
			Badge:       "Skill",
			Version:     "v1",
			SkillName:   "openbrowser-automation-skills",
			Steps: []Step{
				{Action: ActionReload, Label: "刷新当前标签页"},
				{Action: ActionWait, WaitMs: 500, Label: "等待交互就绪"},
				{Action: ActionEvalRead, Expression: "document.title", Label: "读取页面标题"},
			},
		},
	}
}

// BuiltinSkills returns the 4 built-in OpenBrowser-owned skills (no third-party
// vendor names).
func BuiltinSkills() []Skill {
	return []Skill{
		{
			ID:      "builtin-automation-script-writing",
			Name:    "automation-script-writing",
			Version: "v1",
			Content: "# Automation Script Writing\n\n使用 OpenBrowser 结构化步骤编写稳定、可重复的自动化流程：\n- 支持动作：open_tab、navigate、reload、close_tab、list_tabs、wait、click_selector、type_text、eval_read、export_cookies\n- URL 仅允许 http(s) 协议\n- 建议在关键交互前先执行 eval_read 确认页面状态",
		},
		{
			ID:      "builtin-playwright-rpa-enhance-skills",
			Name:    "playwright-rpa-enhance-skills",
			Version: "v1",
			Content: "# RPA Reliability Guidelines\n\n编写高稳定性页面交互步骤：\n- 优先使用唯一 CSS 选择器进行 click_selector / type_text\n- 每次页面跳转后插入适度 wait（<= 60000ms）\n- 记录步骤返回与耗时，失败时明确返回错误而非静默跳过",
		},
		{
			ID:      "builtin-openbrowser-localapi-skills",
			Name:    "openbrowser-localapi-skills",
			Version: "v1",
			Content: "# OpenBrowser Local API Guide\n\n本地工作台 API 与环境管理说明：\n- 仅监听 127.0.0.1 回环地址，需 Bearer Token 鉴权\n- 支持在独立窗口环境中管理标签页、Cookie 统计与生命周期\n- 所有数据与日志均保存在本机私有目录",
		},
		{
			ID:      "builtin-openbrowser-automation-skills",
			Name:    "openbrowser-automation-skills",
			Version: "v1",
			Content: "# OpenBrowser Dual-Kernel Automation\n\n双内核统一自动化控制参考：\n- Chromium 内核通过本地 CDP 协议执行导航、刷新、点击、输入与读取\n- Firefox/Camoucat 内核通过 WebDriver BiDi 协议执行相同结构化动作\n- 不修改内核二进制，不依赖第三方远程服务",
		},
	}
}
