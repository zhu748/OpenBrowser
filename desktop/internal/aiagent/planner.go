package aiagent

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/zhu748/OpenBrowser/desktop/internal/automation"
)

var (
	httpURLRe   = regexp.MustCompile(`https?://[^\s"'<>]+`)
	waitRe      = regexp.MustCompile(`(?i)(?:等待|wait)\s*(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)?`)
	clickRe     = regexp.MustCompile(`(?i)(?:点击|click)\s+([^\s,，;；]+)`)
	typeRe      = regexp.MustCompile(`(?i)(?:输入|type|fill)\s+["']?([^"'\n]+)["']?`)
)

// PlanLocal converts a natural or structured prompt into validated automation
// steps deterministically without network access or API keys.
func PlanLocal(prompt string, attachedSkills []string) ([]automation.Step, string) {
	p := strings.TrimSpace(prompt)
	lower := strings.ToLower(p)
	steps := []automation.Step{}

	urls := httpURLRe.FindAllString(p, 5)
	for _, raw := range urls {
		raw = strings.TrimRight(raw, ".,;)")
		if automation.ValidHTTPURL(raw) != nil {
			continue
		}
		action := automation.ActionOpenTab
		if strings.Contains(lower, "navigate") || strings.Contains(p, "导航") || strings.Contains(p, "跳转") {
			action = automation.ActionNavigate
		}
		steps = append(steps, automation.Step{Action: action, URL: raw, Label: string(action) + " " + raw})
	}

	if m := waitRe.FindStringSubmatch(p); len(m) == 3 {
		if val, err := strconv.ParseFloat(m[1], 64); err == nil {
			ms := int(val * 1000)
			if m[2] == "ms" || m[2] == "毫秒" {
				ms = int(val)
			}
			if ms < 0 {
				ms = 0
			}
			if ms > 60000 {
				ms = 60000
			}
			steps = append(steps, automation.Step{Action: automation.ActionWait, WaitMs: ms, Label: "等待页面"})
		}
	}

	if m := clickRe.FindStringSubmatch(p); len(m) == 2 {
		steps = append(steps, automation.Step{Action: automation.ActionClickSelector, Selector: m[1], Label: "点击 " + m[1]})
	}
	if m := typeRe.FindStringSubmatch(p); len(m) == 2 {
		steps = append(steps, automation.Step{Action: automation.ActionTypeText, Text: strings.TrimSpace(m[1]), Label: "输入文本"})
	}

	if strings.Contains(p, "刷新") || strings.Contains(lower, "reload") || strings.Contains(lower, "refresh") {
		steps = append(steps, automation.Step{Action: automation.ActionReload, Label: "刷新当前标签页"})
	}
	if strings.Contains(p, "列出标签") || strings.Contains(p, "标签页列表") || strings.Contains(lower, "list tab") || strings.Contains(lower, "list_tabs") {
		steps = append(steps, automation.Step{Action: automation.ActionListTabs, Label: "列出标签页"})
	}
	if strings.Contains(p, "关闭标签") || strings.Contains(lower, "close tab") || strings.Contains(lower, "close_tab") {
		steps = append(steps, automation.Step{Action: automation.ActionCloseTab, Label: "关闭标签页"})
	}
	if strings.Contains(p, "标题") || strings.Contains(lower, "title") {
		steps = append(steps, automation.Step{Action: automation.ActionEvalRead, Expression: "document.title", Label: "读取页面标题"})
	}
	if strings.Contains(p, "正文") || strings.Contains(p, "内容") || strings.Contains(lower, "read page") || strings.Contains(lower, "read_page") || strings.Contains(lower, "innertext") {
		steps = append(steps, automation.Step{Action: automation.ActionEvalRead, Expression: "(document.body && document.body.innerText ? document.body.innerText : '').slice(0, 1200)", Label: "读取页面正文"})
	}
	if strings.Contains(lower, "cookie") {
		steps = append(steps, automation.Step{Action: automation.ActionExportCookies, Label: "统计 Cookie 数量"})
	}

	if len(steps) == 0 {
		skillNote := ""
		if len(attachedSkills) > 0 {
			skillNote = "\n已关联 Skill：" + strings.Join(attachedSkills, ", ")
		}
		return nil, "本地规划器未识别出可直接执行的浏览器动作。您可以直接输入例如：\n- 打开 https://example.com 并读取标题\n- 列出标签页\n- 刷新并读取正文\n- 点击 #submit\n- 统计 cookie\n也可在「设置」中配置 OpenAI 兼容接口进行自然语言规划。" + skillNote
	}
	summary := "已由本地规划器生成可执行步骤（默认需确认后执行）："
	if len(attachedSkills) > 0 {
		summary += "（已加载 Skill: " + strings.Join(attachedSkills, ", ") + "）"
	}
	return steps, summary
}
