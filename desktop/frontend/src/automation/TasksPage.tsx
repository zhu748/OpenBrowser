import { useState } from 'react';
import { ShellIcon } from '../shell/icons';
import { autoLabels, type AutoLocale } from './labels';
import type { AutomationBinding, AutomationRun, AutomationStep, AutomationTask } from './data';

const defaultStepsJson = JSON.stringify(
  [
    { action: 'list_tabs', label: '列出标签页' },
    { action: 'eval_read', expression: 'document.title', label: '读取标题' },
  ],
  null,
  2,
);

export function TasksPage({
  binding,
  locale,
  tasks,
  runs,
  profiles,
  onReload,
}: {
  binding?: AutomationBinding;
  locale: AutoLocale;
  tasks: AutomationTask[];
  runs: AutomationRun[];
  profiles: Array<{ id: string; name: string; running: boolean }>;
  onReload: () => Promise<void>;
}) {
  const t = autoLabels(locale);
  const [tab, setTab] = useState<'tasks' | 'logs'>('tasks');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [name, setName] = useState('');
  const [selectedProfiles, setSelectedProfiles] = useState<string[]>([]);
  const [intervalSec, setIntervalSec] = useState(0);
  const [enabled, setEnabled] = useState(false);
  const [stepsRaw, setStepsRaw] = useState(defaultStepsJson);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [expandedRun, setExpandedRun] = useState<string>('');

  const openCreate = () => {
    setEditingId('');
    setName('');
    setSelectedProfiles(profiles.filter(p => p.running).slice(0, 1).map(p => p.id));
    setIntervalSec(0);
    setEnabled(false);
    setStepsRaw(defaultStepsJson);
    setError('');
    setModalOpen(true);
  };

  const openEdit = (task: AutomationTask) => {
    setEditingId(task.id);
    setName(task.name);
    setSelectedProfiles(task.profileIds ?? []);
    setIntervalSec(task.intervalSeconds ?? 0);
    setEnabled(task.enabled);
    setStepsRaw(JSON.stringify(task.steps, null, 2));
    setError('');
    setModalOpen(true);
  };

  const saveTask = async () => {
    if (!binding) return;
    setError('');
    let parsed: AutomationStep[];
    try {
      parsed = JSON.parse(stepsRaw) as AutomationStep[];
      if (!Array.isArray(parsed)) throw new Error('steps must be a JSON array');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Invalid JSON');
      return;
    }
    setBusy(true);
    try {
      await binding.SaveAutomationTask({
        id: editingId,
        name: name.trim(),
        profileIds: selectedProfiles,
        steps: parsed,
        intervalSeconds: Number(intervalSec) || 0,
        enabled,
        status: 'idle',
        createdAt: '',
        updatedAt: '',
      });
      setModalOpen(false);
      setNotice(t.saved);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const runTask = async (id: string) => {
    if (!binding) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await binding.RunAutomationTask(id);
      setNotice(t.running);
      window.setTimeout(() => void onReload(), 600);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cancelTask = async (id: string) => {
    if (!binding) return;
    await binding.CancelAutomationTask(id);
    await onReload();
  };

  const deleteTask = async (id: string) => {
    if (!binding) return;
    setBusy(true);
    try {
      await binding.DeleteAutomationTask(id);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="ob-auto-head">
        <h1>{t.taskManager}</h1>
        <div className="ob-auto-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'tasks'} className={'ob-auto-tab' + (tab === 'tasks' ? ' is-active' : '')} onClick={() => setTab('tasks')}>
            {t.tasksTab}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'logs'} className={'ob-auto-tab' + (tab === 'logs' ? ' is-active' : '')} onClick={() => setTab('logs')}>
            {t.logsTab}
          </button>
        </div>
        <p className="ob-auto-sub">{t.tasksSubtitle}</p>
      </div>

      <div className="ob-auto-subbar">
        <span className="ob-auto-sub">{tab === 'tasks' ? t.tasksCount(tasks.length) : `${runs.length}`}</span>
        <div className="ob-auto-actions-row">
          <button type="button" className="ob-auto-btn" disabled={!binding || busy} onClick={() => void onReload()}>{t.refresh}</button>
          <button type="button" className="ob-auto-btn ob-auto-btn-dark" disabled={!binding || busy} onClick={openCreate}>
            {t.createTask}
          </button>
        </div>
      </div>

      <div className="ob-auto-scroll" style={{ paddingTop: 8 }}>
        {error && <p className="ob-auto-error" role="alert">{error}</p>}
        {notice && <p className="ob-auto-notice" role="status">{notice}</p>}

        {tab === 'tasks' ? (
          tasks.length === 0 ? (
            <div className="ob-auto-empty">
              <ShellIcon name="tasks" size={30} />
              <h2>{t.emptyTasks}</h2>
              <p>{t.emptyTasksDesc}</p>
            </div>
          ) : (
            <div className="ob-auto-table-wrap">
              <table className="ob-auto-table" aria-label={t.tasksTab}>
                <thead>
                  <tr>
                    <th>{t.colName}</th>
                    <th>{t.targetProfiles}</th>
                    <th>{t.status}</th>
                    <th>{t.lastRun}</th>
                    <th>{t.actions}</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map(task => (
                    <tr key={task.id}>
                      <td>{task.name}</td>
                      <td>{task.profileIds.length}</td>
                      <td>{task.status}</td>
                      <td>{task.lastRunAt ? task.lastRunAt.slice(0, 19).replace('T', ' ') : '—'}</td>
                      <td>
                        <div className="ob-auto-actions-row">
                          <button type="button" className="ob-auto-btn ob-auto-btn-primary" disabled={busy || task.profileIds.length === 0} onClick={() => void runTask(task.id)}>{t.run}</button>
                          {task.status === 'running' && (
                            <button type="button" className="ob-auto-btn" onClick={() => void cancelTask(task.id)}>{t.stop}</button>
                          )}
                          <button type="button" className="ob-auto-btn" onClick={() => openEdit(task)}>{t.edit}</button>
                          <button type="button" className="ob-auto-btn ob-auto-btn-danger" onClick={() => void deleteTask(task.id)}>{t.delete}</button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : runs.length === 0 ? (
          <div className="ob-auto-empty">
            <ShellIcon name="tasks" size={30} />
            <h2>{t.noLogs}</h2>
          </div>
        ) : (
          <div className="ob-auto-table-wrap">
            <table className="ob-auto-table" aria-label={t.logsTab}>
              <thead>
                <tr>
                  <th>{t.colName}</th>
                  <th>{t.targetProfiles}</th>
                  <th>{t.status}</th>
                  <th>{t.lastRun}</th>
                  <th>{t.actions}</th>
                </tr>
              </thead>
              <tbody>
                {runs.map(r => (
                  <tr key={r.id}>
                    <td>{r.taskName}</td>
                    <td>{r.profileId.slice(0, 12)}</td>
                    <td>{r.status} ({r.currentStep}/{r.totalSteps})</td>
                    <td>{r.startedAt.slice(0, 19).replace('T', ' ')}</td>
                    <td>
                      <button type="button" className="ob-auto-btn" onClick={() => setExpandedRun(cur => (cur === r.id ? '' : r.id))}>
                        {t.view}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {expandedRun && (
              <pre className="ob-auto-pre" style={{ margin: 12 }}>
                {JSON.stringify(runs.find(r => r.id === expandedRun)?.logs ?? [], null, 2)}
              </pre>
            )}
          </div>
        )}
      </div>

      {modalOpen && (
        <div className="ob-auto-backdrop" onClick={() => setModalOpen(false)}>
          <div className="ob-auto-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={t.createTask}>
            <h2>{editingId ? t.edit : t.createTask}</h2>
            {error && <p className="ob-auto-error" role="alert">{error}</p>}
            <label className="ob-auto-field">
              {t.taskName}
              <input className="ob-auto-input" value={name} onChange={e => setName(e.target.value)} />
            </label>
            <div className="ob-auto-field">
              <span>{t.targetProfiles}</span>
              <div style={{ display: 'grid', gap: 4, maxHeight: 120, overflow: 'auto', border: '1px solid var(--sh-line)', borderRadius: 8, padding: 8 }}>
                {profiles.length === 0 ? <span className="ob-auto-sub">{t.noRunningWindows}</span> : profiles.map(p => (
                  <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                    <input
                      type="checkbox"
                      checked={selectedProfiles.includes(p.id)}
                      onChange={e => setSelectedProfiles(cur => e.target.checked ? [...cur, p.id] : cur.filter(x => x !== p.id))}
                    />
                    {p.name} {p.running ? '(running)' : ''}
                  </label>
                ))}
              </div>
            </div>
            <div className="ob-auto-actions-row">
              <label className="ob-auto-field" style={{ flex: 1 }}>
                {t.intervalSec}
                <input className="ob-auto-input" type="number" min={0} value={intervalSec} onChange={e => setIntervalSec(Number(e.target.value) || 0)} />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, marginTop: 18 }}>
                <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
                {t.enabled}
              </label>
            </div>
            <label className="ob-auto-field">
              {t.stepsJson}
              <textarea className="ob-auto-textarea" style={{ minHeight: 150, fontFamily: 'monospace' }} value={stepsRaw} onChange={e => setStepsRaw(e.target.value)} />
            </label>
            <div className="ob-auto-actions-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="ob-auto-btn" onClick={() => setModalOpen(false)}>{t.cancel}</button>
              <button type="button" className="ob-auto-btn ob-auto-btn-primary" disabled={busy || !name.trim()} onClick={() => void saveTask()}>{t.save}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
