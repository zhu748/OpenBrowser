import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { build } from 'vite';

const fixture = fileURLToPath(new URL('./fixture.tsx', import.meta.url));
const result = await build({
  configFile: false,
  logLevel: 'silent',
  build: { write: false, minify: false, lib: { entry: fixture, formats: ['iife'], name: 'Phase4Fixture' }, rollupOptions: { output: { inlineDynamicImports: true } } },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
});
const bundle = (Array.isArray(result) ? result[0] : result).output.find(x => x.type === 'chunk').code;

async function until(fn) {
  for (let i = 0; i < 120; i++) {
    if (fn()) return;
    await delay(10);
  }
  assert.fail('Expected Phase 4 UI state missing');
}

function setup(t) {
  const d = new JSDOM('<div id="app"></div>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://fixture.invalid' });
  const w = d.window;
  w.eval(bundle);
  t.after(() => { w.unmountPhase4Fixture(); w.close(); });
  return { w, doc: w.document };
}

test('SyncPage renders empty state when <2 windows running and controls when >=2', async t => {
  const { w, doc } = setup(t);
  let started = false;
  const baseBinding = {
    GetWindowSyncStatus: async () => ({ running: started, masterId: 'p1', followerIds: ['p2'], prefs: { syncNavigate: true, syncReload: true, syncTabs: true, syncScroll: false, pollIntervalMs: 1000 }, syncCount: 0, errorCount: 0, logs: [] }),
    SaveWindowSyncPrefs: async p => p,
    StartWindowSync: async (m, f, p) => { started = true; return { running: true, masterId: m, followerIds: f, prefs: p, syncCount: 0, errorCount: 0, logs: [] }; },
    StopWindowSync: async () => { started = false; return { running: false, masterId: '', followerIds: [], prefs: { syncNavigate: true, syncReload: true, syncTabs: true, syncScroll: false, pollIntervalMs: 1000 }, syncCount: 0, errorCount: 0, logs: [] }; },
    WindowSyncOpenSites: async () => ({ action: 'open_sites', results: [] }),
    WindowSyncSendText: async () => ({ action: 'send_text', results: [] }),
    WindowSyncReloadAll: async () => ({ action: 'reload_all', results: [] }),
    WindowSyncCloseExtraTabs: async () => ({ action: 'close_extra_tabs', results: [] }),
    ListProfiles: async () => [{ id: 'p1', name: 'Master', family: 'chromium', version: '158' }],
    ListPreviewProcesses: async () => [{ profileId: 'p1', state: 'running' }],
  };
  w.renderPhase4Fixture(w.Phase4.React.createElement(w.Phase4.SyncPage, { binding: baseBinding, locale: 'zh-CN', active: true }));
  await until(() => doc.body.textContent.includes('请先打开至少两个窗口'));
  assert(doc.querySelector('.ob-sync-cta').disabled);

  const twoBinding = {
    ...baseBinding,
    ListProfiles: async () => [{ id: 'p1', name: 'Master', family: 'chromium', version: '158' }, { id: 'p2', name: 'Follower', family: 'firefox', version: '54' }],
    ListPreviewProcesses: async () => [{ profileId: 'p1', state: 'running' }, { profileId: 'p2', state: 'running' }],
  };
  w.renderPhase4Fixture(w.Phase4.React.createElement(w.Phase4.SyncPage, { binding: twoBinding, locale: 'zh-CN', active: true }));
  await until(() => doc.body.textContent.includes('Master') && doc.body.textContent.includes('Follower'));
  await until(() => !doc.querySelector('.ob-sync-cta').disabled);
  doc.querySelector('.ob-sync-cta').click();
  await until(() => doc.querySelector('.ob-sync-cta').textContent.includes('停止同步'));
});

test('AgentConsole renders all 5 sub-routes with zero third-party vendor names', async t => {
  const { w, doc } = setup(t);
  const autoBinding = {
    ListHubTemplates: async () => [
      { id: 'h1', name: 'OpenBrowser 自动化流程参考', description: 'desc', category: 'workflow', badge: 'Skill', version: 'v1', steps: [{ action: 'list_tabs' }] },
    ],
    InstallHubTemplate: async () => ({ id: 't1', name: 'OpenBrowser 自动化流程参考', description: 'desc', category: 'workflow', source: 'hub', version: 'v1', steps: [{ action: 'list_tabs' }], createdAt: '', updatedAt: '' }),
    ListAutomationTemplates: async () => [],
    SaveAutomationTemplate: async x => x,
    DuplicateAutomationTemplate: async () => ({ id: 't2', name: 'copy', description: '', category: 'general', source: 'local', version: 'v1', steps: [], createdAt: '', updatedAt: '' }),
    DeleteAutomationTemplate: async () => {},
    ExportAutomationTemplateJSON: async () => '{}',
    ImportAutomationTemplateJSON: async () => ({ id: 't3', name: 'imp', description: '', category: 'general', source: 'import', version: 'v1', steps: [], createdAt: '', updatedAt: '' }),
    ListAutomationTasks: async () => [],
    SaveAutomationTask: async x => x,
    DeleteAutomationTask: async () => {},
    RunAutomationTask: async () => [],
    CancelAutomationTask: async () => true,
    ListAutomationRuns: async () => [],
    ListAutomationSkills: async () => [
      { id: 's1', name: 'automation-script-writing', content: 'guide', enabled: true, builtin: true, source: 'builtin', version: 'v1', createdAt: '', updatedAt: '' },
      { id: 's2', name: 'openbrowser-localapi-skills', content: 'api', enabled: true, builtin: true, source: 'builtin', version: 'v1', createdAt: '', updatedAt: '' },
    ],
    SaveAutomationSkill: async (name, content) => ({ id: 's3', name, content, enabled: true, builtin: false, source: 'local', version: 'v1', createdAt: '', updatedAt: '' }),
    SetAutomationSkillEnabled: async (id, enabled) => ({ id, name: 'x', content: 'x', enabled, builtin: true, source: 'builtin', version: 'v1', createdAt: '', updatedAt: '' }),
    DeleteAutomationSkill: async () => {},
    ImportAutomationSkillZip: async () => ({ id: 's4', name: 'zip', content: 'x', enabled: true, builtin: false, source: 'zip', version: 'v1', createdAt: '', updatedAt: '' }),
    GetAgentConfig: async () => ({ mode: 'local', baseUrl: '', model: 'gpt-4o-mini', hasApiKey: false, autoApprove: false }),
    SaveAgentConfig: async (mode, baseUrl, model, _k, _c, autoApprove) => ({ mode, baseUrl, model, hasApiKey: false, autoApprove }),
    ListAgentConversations: async () => [],
    CreateAgentConversation: async title => ({ id: 'c1', title, createdAt: '', updatedAt: '' }),
    DeleteAgentConversation: async () => {},
    ListAgentMessages: async () => [],
    SendAgentMessage: async () => ({ conversation: { id: 'c1', title: 't', createdAt: '', updatedAt: '' }, userMessage: { id: 'u1', conversationId: 'c1', role: 'user', content: 'hi', createdAt: '' }, assistantMessage: { id: 'a1', conversationId: 'c1', role: 'assistant', content: 'ok', createdAt: '' } }),
    ApproveAndRunAgentPlan: async () => ({ id: 'a1', conversationId: 'c1', role: 'assistant', content: 'ok', runStatus: 'completed', createdAt: '' }),
    ListProfiles: async () => [],
    ListPreviewProcesses: async () => [],
  };

  for (const [sub, expected] of [['agent', '有什么我能帮你的吗？'], ['templates', '模板商城'], ['tasks', '暂无任务'], ['myTemplates', '暂无模板'], ['skills', 'openbrowser-localapi-skills']]) {
    w.renderPhase4Fixture(w.Phase4.React.createElement(w.Phase4.AgentConsole, { binding: autoBinding, locale: 'zh-CN', subRoute: sub, active: true, onNavigateSub: () => {}, onBackToProfiles: () => {} }));
    await until(() => doc.body.textContent.includes(expected));
    assert.doesNotMatch(doc.body.textContent, /roxybrowser/i);
  }
});

test('TransferPanel lists local packages and exports profile package', async t => {
  const { w, doc } = setup(t);
  let exported = false;
  const tb = {
    ListTransferJobs: async () => exported ? [{ id: 'j1', direction: 'export', profileName: 'Demo', fileName: 'demo-1234.obpkg', encrypted: false, sha256: 'abcd'.repeat(16), sizeBytes: 120, status: 'completed', createdAt: '2027-01-02T00:00:00Z', updatedAt: '2027-01-02T00:00:00Z' }] : [],
    ListTransferPackages: async () => exported ? [{ fileName: 'demo-1234.obpkg', format: 'openbrowser-profile-transfer', version: 1, createdAt: '2027-01-02T00:00:00Z', encrypted: false, sha256: 'abcd'.repeat(16), sizeBytes: 120, profileName: 'Demo', family: 'chromium', kernelVersion: '158' }] : [],
    ExportProfileTransfer: async () => { exported = true; return { id: 'j1', direction: 'export', profileName: 'Demo', fileName: 'demo-1234.obpkg', encrypted: false, sha256: 'abcd'.repeat(16), sizeBytes: 120, status: 'completed', createdAt: '2027-01-02T00:00:00Z', updatedAt: '2027-01-02T00:00:00Z' }; },
    InspectTransferPackage: async () => ({ fileName: 'demo-1234.obpkg', format: 'openbrowser-profile-transfer', version: 1, createdAt: '2027-01-02T00:00:00Z', encrypted: false, sha256: 'abcd'.repeat(16), sizeBytes: 120, profileName: 'Demo', family: 'chromium', kernelVersion: '158' }),
    ImportTransferPackage: async () => ({ job: { id: 'j2', direction: 'import', profileName: 'Demo', fileName: 'demo-1234.obpkg', encrypted: false, sha256: 'abcd'.repeat(16), sizeBytes: 120, status: 'completed', createdAt: '', updatedAt: '' }, profile: { id: 'p2', name: 'Demo' } }),
    UploadTransferPackage: async () => 'up.obpkg',
    DownloadTransferPackage: async () => '',
    DeleteTransferJob: async () => {},
  };
  w.renderPhase4Fixture(w.Phase4.React.createElement(w.Phase4.TransferPanel, { binding: tb, locale: 'zh-CN', profiles: [{ id: 'p1', name: 'Demo', family: 'chromium', version: '158' }], defaultGroupId: '', onImported: async () => {} }));
  await until(() => doc.body.textContent.includes('导出 .obpkg'));
  [...doc.querySelectorAll('button')].find(b => b.textContent.includes('导出 .obpkg')).click();
  await until(() => doc.body.textContent.includes('demo-1234.obpkg'));
});
