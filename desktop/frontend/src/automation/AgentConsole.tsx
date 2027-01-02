import { useCallback, useEffect, useRef, useState } from 'react';
import logo from '../../../../Browserapp/assets/logo-pixel.png';
import { ShellIcon } from '../shell/icons';
import { autoLabels, type AutoLocale } from './labels';
import type {
  AgentConfigView,
  AgentConversation,
  AgentMessage,
  AutomationBinding,
  AutomationRun,
  AutomationSkill,
  AutomationSubRoute,
  AutomationTask,
  AutomationTemplate,
  HubItem,
} from './data';
import { AgentRail } from './AgentRail';
import { TemplateHubPage } from './TemplateHubPage';
import { TasksPage } from './TasksPage';
import { MyTemplatesPage } from './MyTemplatesPage';
import { SkillsPage } from './SkillsPage';

export function AgentConsole({
  binding,
  locale,
  subRoute,
  active,
  onNavigateSub,
  onBackToProfiles,
}: {
  binding?: AutomationBinding;
  locale: AutoLocale;
  subRoute: AutomationSubRoute;
  active: boolean;
  onNavigateSub: (next: AutomationSubRoute) => void;
  onBackToProfiles: () => void;
}) {
  const t = autoLabels(locale);
  const [hub, setHub] = useState<HubItem[]>([]);
  const [templates, setTemplates] = useState<AutomationTemplate[]>([]);
  const [tasks, setTasks] = useState<AutomationTask[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [skills, setSkills] = useState<AutomationSkill[]>([]);
  const [convs, setConvs] = useState<AgentConversation[]>([]);
  const [activeConvId, setActiveConvId] = useState('');
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [profiles, setProfiles] = useState<Array<{ id: string; name: string; running: boolean }>>([]);
  const [selectedProfiles, setSelectedProfiles] = useState<string[]>([]);
  const [prompt, setPrompt] = useState('');
  const [attachNote, setAttachNote] = useState('');
  const [pickWinOpen, setPickWinOpen] = useState(false);
  const [pickTplOpen, setPickTplOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [config, setConfig] = useState<AgentConfigView>({ mode: 'local', baseUrl: '', model: 'gpt-4o-mini', hasApiKey: false, autoApprove: false });
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const reloadAll = useCallback(async () => {
    if (!binding) return;
    try {
      const [h, tpl, tk, rn, sk, cv, cfg, profs, procs] = await Promise.all([
        binding.ListHubTemplates(),
        binding.ListAutomationTemplates(),
        binding.ListAutomationTasks(),
        binding.ListAutomationRuns(60),
        binding.ListAutomationSkills(),
        binding.ListAgentConversations(),
        binding.GetAgentConfig(),
        binding.ListProfiles ? binding.ListProfiles() : Promise.resolve([]),
        binding.ListPreviewProcesses ? binding.ListPreviewProcesses() : Promise.resolve([]),
      ]);
      setHub(h);
      setTemplates(tpl);
      setTasks(tk);
      setRuns(rn);
      setSkills(sk);
      setConvs(cv);
      setConfig(cfg);
      const runningSet = new Set(procs.filter(p => p.state === 'running').map(p => p.profileId));
      setProfiles(profs.map(p => ({ id: p.id, name: p.name, running: runningSet.has(p.id) })));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [binding]);

  useEffect(() => {
    if (!active) return;
    void reloadAll();
  }, [active, reloadAll]);

  useEffect(() => {
    if (!active || !binding || !activeConvId) {
      if (!activeConvId) setMessages([]);
      return;
    }
    void binding.ListAgentMessages(activeConvId).then(setMessages).catch(() => {});
  }, [active, binding, activeConvId]);

  const sendPrompt = async (overridePrompt?: string) => {
    if (!binding) return;
    const text = (overridePrompt ?? prompt).trim();
    if (!text) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const enabledSkills = skills.filter(s => s.enabled).map(s => s.name);
      const res = await binding.SendAgentMessage(activeConvId, text, selectedProfiles, enabledSkills, attachNote);
      setActiveConvId(res.conversation.id);
      setPrompt('');
      setAttachNote('');
      await reloadAll();
      setMessages(await binding.ListAgentMessages(res.conversation.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const approveAndRun = async (msg: AgentMessage) => {
    if (!binding) return;
    const targetIds = selectedProfiles.length > 0 ? selectedProfiles : (msg.profileIds ?? []);
    if (targetIds.length === 0) {
      setError(t.noRunningWindows);
      setPickWinOpen(true);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await binding.ApproveAndRunAgentPlan(msg.conversationId, msg.id, targetIds);
      setMessages(await binding.ListAgentMessages(msg.conversationId));
      await reloadAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const createTaskFromTemplate = async (tpl: AutomationTemplate) => {
    if (!binding) return;
    const target = selectedProfiles.length > 0 ? selectedProfiles : profiles.filter(p => p.running).slice(0, 1).map(p => p.id);
    await binding.SaveAutomationTask({
      id: '',
      name: tpl.name,
      templateId: tpl.id,
      profileIds: target,
      steps: tpl.steps,
      intervalSeconds: 0,
      enabled: false,
      status: 'idle',
      createdAt: '',
      updatedAt: '',
    });
    await reloadAll();
    onNavigateSub('tasks');
  };

  const saveConfig = async () => {
    if (!binding) return;
    setError('');
    try {
      const saved = await binding.SaveAgentConfig(config.mode, config.baseUrl, config.model, apiKeyDraft, clearKey, config.autoApprove);
      setConfig(saved);
      setApiKeyDraft('');
      setClearKey(false);
      setSettingsOpen(false);
      setNotice(t.saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAttach = async (file?: File) => {
    if (!file) return;
    try {
      const txt = await file.text();
      setAttachNote(`${file.name}:\n${txt.slice(0, 1500)}`);
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const runCount = profiles.filter(p => p.running).length;

  return (
    <section className="ob-auto-shell" aria-label={t.brandTitle}>
      <AgentRail
        locale={locale}
        active={subRoute}
        conversations={convs}
        activeConvId={activeConvId}
        onNavigate={onNavigateSub}
        onBackToProfiles={onBackToProfiles}
        onNewChat={() => { setActiveConvId(''); setMessages([]); setPrompt(''); }}
        onSelectConv={id => setActiveConvId(id)}
        onDeleteConv={id => {
          void binding?.DeleteAgentConversation(id).then(() => {
            if (activeConvId === id) { setActiveConvId(''); setMessages([]); }
            return reloadAll();
          });
        }}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <div className="ob-auto-main">
        {!binding && <div style={{ padding: '10px 18px 0' }}><p className="ob-auto-error" role="alert">{t.unavailable}</p></div>}
        {subRoute === 'templates' && (
          <TemplateHubPage
            binding={binding}
            locale={locale}
            items={hub}
            onInstalled={async () => { await reloadAll(); }}
            onInstallAndRun={createTaskFromTemplate}
          />
        )}
        {subRoute === 'tasks' && (
          <TasksPage binding={binding} locale={locale} tasks={tasks} runs={runs} profiles={profiles} onReload={reloadAll} />
        )}
        {subRoute === 'myTemplates' && (
          <MyTemplatesPage binding={binding} locale={locale} templates={templates} onReload={reloadAll} onCreateTaskFromTemplate={createTaskFromTemplate} />
        )}
        {subRoute === 'skills' && (
          <SkillsPage binding={binding} locale={locale} skills={skills} onReload={reloadAll} onBackToChat={() => onNavigateSub('agent')} />
        )}
        {subRoute === 'agent' && (
          <>
            <div className="ob-agent-top">
              <button type="button" className="ob-agent-pill" onClick={() => setGuideOpen(true)}>
                ? {t.guide}
              </button>
            </div>
            <div className="ob-auto-scroll" style={{ display: 'flex', flexDirection: 'column', paddingTop: 8 }}>
              {error && <p className="ob-auto-error" role="alert">{error}</p>}
              {notice && <p className="ob-auto-notice" role="status">{notice}</p>}
              {messages.length === 0 ? (
                <div className="ob-agent-hero">
                  <img className="ob-agent-hero-logo" src={logo} alt="OpenBrowser" />
                  <h1>{t.heroTitle}</h1>
                  <p>{t.heroSubtitle}</p>
                  <div className="ob-agent-cards">
                    {hub.slice(0, 4).map(item => (
                      <div key={item.id} className="ob-agent-card">
                        <div className="ob-agent-card-icon" aria-hidden="true">
                          <ShellIcon name="templates" size={18} />
                        </div>
                        <div className="ob-agent-card-body">
                          <div className="ob-agent-card-title">{item.name}</div>
                          <div className="ob-agent-card-desc">{item.description}</div>
                          <div className="ob-agent-card-foot">
                            <button type="button" className="ob-agent-use-btn" disabled={!binding} onClick={() => setPrompt(item.name + ' 列出标签页 并读取标题')}>
                              {t.use}
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  <button type="button" className="ob-auto-btn" style={{ marginTop: 4 }} onClick={() => onNavigateSub('templates')}>
                    <ShellIcon name="templates" size={14} /> {t.moreTemplates}
                  </button>
                </div>
              ) : (
                <div className="ob-agent-thread">
                  {messages.map(m => (
                    <div key={m.id} className={'ob-agent-msg is-' + m.role}>
                      <div>{m.content}</div>
                      {m.plan && m.plan.length > 0 && (
                        <div className="ob-agent-plan">
                          {m.plan.map((s, idx) => (
                            <div key={idx} className="ob-agent-plan-step">
                              {idx + 1}. {s.action} {s.url ?? s.selector ?? s.expression ?? (s.waitMs ? `${s.waitMs}ms` : '')}
                            </div>
                          ))}
                          <div className="ob-auto-actions-row">
                            <button
                              type="button"
                              className="ob-auto-btn ob-auto-btn-primary"
                              disabled={busy || m.runStatus === 'running'}
                              onClick={() => void approveAndRun(m)}
                            >
                              {m.runStatus === 'running' ? t.running : m.runStatus === 'completed' ? t.completed : t.approveRun}
                            </button>
                            {m.runStatus && <span className="ob-auto-sub">{m.runStatus}</span>}
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="ob-agent-composer-wrap">
              <div className="ob-agent-composer">
                <textarea
                  className="ob-agent-textarea"
                  aria-label={t.composerPlaceholder}
                  placeholder={t.composerPlaceholder}
                  value={prompt}
                  onChange={e => setPrompt(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void sendPrompt();
                    }
                  }}
                />
                {attachNote && <div className="ob-auto-sub" style={{ marginBottom: 4 }}>📎 {attachNote.split('\n')[0]}</div>}
                <div className="ob-agent-toolbar">
                  <div className="ob-agent-tools">
                    <button type="button" className={'ob-agent-chip' + (selectedProfiles.length > 0 ? ' is-active' : '')} onClick={() => { setPickWinOpen(v => !v); setPickTplOpen(false); }}>
                      @ {t.pickWindow}{selectedProfiles.length > 0 ? ` (${selectedProfiles.length})` : ''}
                    </button>
                    {pickWinOpen && (
                      <div className="ob-agent-popover">
                        {runCount === 0 && <span className="ob-auto-sub">{t.noRunningWindows}</span>}
                        {profiles.filter(p => p.running).map(p => (
                          <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <input
                              type="checkbox"
                              checked={selectedProfiles.includes(p.id)}
                              onChange={e => setSelectedProfiles(cur => e.target.checked ? [...cur, p.id] : cur.filter(x => x !== p.id))}
                            />
                            {p.name}
                          </label>
                        ))}
                      </div>
                    )}
                    <button type="button" className="ob-agent-chip" onClick={() => { setPickTplOpen(v => !v); setPickWinOpen(false); }}>
                      {t.pickTemplate}
                    </button>
                    {pickTplOpen && (
                      <div className="ob-agent-popover" style={{ left: 90 }}>
                        {hub.map(item => (
                          <button key={item.id} type="button" className="ob-auto-btn" style={{ justifyContent: 'flex-start' }} onClick={() => { setPrompt(item.name + ' 列出标签页 并读取标题'); setPickTplOpen(false); }}>
                            {item.name}
                          </button>
                        ))}
                      </div>
                    )}
                    <input ref={fileRef} type="file" hidden onChange={e => void handleAttach(e.target.files?.[0])} />
                    <button type="button" className="ob-agent-chip" onClick={() => fileRef.current?.click()}>
                      {t.attachFile}
                    </button>
                    <button
                      type="button"
                      className={'ob-agent-chip' + (!config.autoApprove ? ' is-active' : '')}
                      title={t.approvalTitle}
                      aria-label={t.approvalTitle}
                      onClick={() => void binding?.SaveAgentConfig(config.mode, config.baseUrl, config.model, '', false, !config.autoApprove).then(setConfig)}
                    >
                      🛡
                    </button>
                  </div>
                  <button type="button" className="ob-agent-send" aria-label={t.send} disabled={!binding || busy || !prompt.trim()} onClick={() => void sendPrompt()}>
                    ↑
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {guideOpen && (
        <div className="ob-auto-backdrop" onClick={() => setGuideOpen(false)}>
          <div className="ob-auto-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={t.guideTitle}>
            <h2>{t.guideTitle}</h2>
            <p style={{ margin: 0, lineHeight: 1.65, fontSize: 13 }}>{t.guideBody}</p>
            <div className="ob-auto-actions-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="ob-auto-btn ob-auto-btn-primary" onClick={() => setGuideOpen(false)}>{t.close}</button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && (
        <div className="ob-auto-backdrop" onClick={() => setSettingsOpen(false)}>
          <div className="ob-auto-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={t.settingsTitle}>
            <h2>{t.settingsTitle}</h2>
            <label className="ob-auto-field">
              {t.mode}
              <select className="ob-auto-select" value={config.mode} onChange={e => setConfig(c => ({ ...c, mode: e.target.value }))}>
                <option value="local">{t.modeLocal}</option>
                <option value="openai-compatible">{t.modeOpenAI}</option>
              </select>
            </label>
            {config.mode === 'openai-compatible' && (
              <>
                <label className="ob-auto-field">
                  {t.baseUrl}
                  <input className="ob-auto-input" placeholder="http://127.0.0.1:11434/v1" value={config.baseUrl} onChange={e => setConfig(c => ({ ...c, baseUrl: e.target.value }))} />
                </label>
                <label className="ob-auto-field">
                  {t.model}
                  <input className="ob-auto-input" value={config.model} onChange={e => setConfig(c => ({ ...c, model: e.target.value }))} />
                </label>
                <label className="ob-auto-field">
                  {t.apiKey} {config.hasApiKey ? `(${config.apiKeyPreview})` : ''}
                  <input className="ob-auto-input" type="password" value={apiKeyDraft} onChange={e => setApiKeyDraft(e.target.value)} />
                </label>
                {config.hasApiKey && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                    <input type="checkbox" checked={clearKey} onChange={e => setClearKey(e.target.checked)} />
                    {t.clearKey}
                  </label>
                )}
              </>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <input type="checkbox" checked={config.autoApprove} onChange={e => setConfig(c => ({ ...c, autoApprove: e.target.checked }))} />
              {t.autoApprove}
            </label>
            <div className="ob-auto-actions-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="ob-auto-btn" onClick={() => setSettingsOpen(false)}>{t.cancel}</button>
              <button type="button" className="ob-auto-btn ob-auto-btn-primary" onClick={() => void saveConfig()}>{t.save}</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
