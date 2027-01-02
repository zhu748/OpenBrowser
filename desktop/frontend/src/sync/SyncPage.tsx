import { useCallback, useEffect, useState } from 'react';
import { syncLabels, type SyncLocale } from './labels';
import type { RunningProfileItem, SyncActionReport, SyncBinding, SyncPrefs, SyncStatus } from './data';

const defaultPrefs: SyncPrefs = {
  syncNavigate: true,
  syncReload: true,
  syncTabs: true,
  syncScroll: false,
  pollIntervalMs: 1000,
};

function SyncRingIllustration() {
  return (
    <svg className="ob-sync-empty-ring" viewBox="0 0 80 80" fill="none" aria-hidden="true">
      <circle cx="40" cy="40" r="24" stroke="url(#obSyncGrad)" strokeWidth="14" />
      <defs>
        <linearGradient id="obSyncGrad" x1="12" y1="68" x2="68" y2="12" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#8ed4ff" />
          <stop offset="55%" stopColor="#c7e8ff" />
          <stop offset="100%" stopColor="#eaf6ff" />
        </linearGradient>
      </defs>
    </svg>
  );
}

export function SyncPage({ binding, locale, active }: { binding?: SyncBinding; locale: SyncLocale; active: boolean }) {
  const t = syncLabels(locale);
  const [windows, setWindows] = useState<RunningProfileItem[]>([]);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [masterId, setMasterId] = useState('');
  const [followers, setFollowers] = useState<string[]>([]);
  const [prefs, setPrefs] = useState<SyncPrefs>(defaultPrefs);
  const [urlsText, setUrlsText] = useState('');
  const [sendText, setSendText] = useState('');
  const [selector, setSelector] = useState('');
  const [sendMode, setSendMode] = useState<'same' | 'different' | 'random'>('same');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [report, setReport] = useState<SyncActionReport | null>(null);

  const refresh = useCallback(async () => {
    if (!binding) return;
    try {
      const [st, profs, procs] = await Promise.all([
        binding.GetWindowSyncStatus(),
        binding.ListProfiles ? binding.ListProfiles() : Promise.resolve([]),
        binding.ListPreviewProcesses ? binding.ListPreviewProcesses() : Promise.resolve([]),
      ]);
      setStatus(st);
      if (st?.prefs) setPrefs(st.prefs);
      if (st?.running) {
        setMasterId(st.masterId);
        setFollowers(st.followerIds ?? []);
      }
      const runningSet = new Set(procs.filter(p => p.state === 'running').map(p => p.profileId));
      const runningRows = profs
        .filter(p => runningSet.has(p.id))
        .map(p => ({ id: p.id, name: p.name, family: p.family, version: p.version, state: 'running' }));
      setWindows(runningRows);
      setMasterId(cur => (cur && runningSet.has(cur) ? cur : runningRows[0]?.id ?? ''));
      setFollowers(cur => {
        const kept = cur.filter(id => runningSet.has(id));
        if (kept.length > 0) return kept;
        return runningRows.slice(1).map(r => r.id);
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [binding]);

  useEffect(() => {
    if (!active) return;
    void refresh();
    const id = window.setInterval(() => {
      void binding?.GetWindowSyncStatus().then(st => setStatus(st)).catch(() => {});
    }, 2000);
    return () => window.clearInterval(id);
  }, [active, binding, refresh]);

  const toggleFollower = (id: string) => {
    setFollowers(cur => (cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id]));
  };

  const selectedTargets = () => {
    const out = [masterId, ...followers.filter(id => id !== masterId)].filter(Boolean);
    return Array.from(new Set(out));
  };

  const handleToggleSync = async () => {
    if (!binding) return;
    setError('');
    setNotice('');
    if (status?.running) {
      setBusy(true);
      try {
        setStatus(await binding.StopWindowSync());
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
      return;
    }
    const f = followers.filter(id => id !== masterId);
    if (!masterId || f.length === 0) {
      setError(t.needTwo);
      return;
    }
    setBusy(true);
    try {
      setStatus(await binding.StartWindowSync(masterId, f, prefs));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSavePrefs = async () => {
    if (!binding) return;
    setError('');
    setNotice('');
    try {
      const saved = await binding.SaveWindowSyncPrefs(prefs);
      setPrefs(saved);
      setNotice(t.prefsSaved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const runBatch = async (fn: () => Promise<SyncActionReport>) => {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const res = await fn();
      setReport(res);
      setNotice(t.actionDone);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const enoughWindows = windows.length >= 2;
  const isRunning = !!status?.running;
  const canStart = isRunning || (enoughWindows && !!masterId && followers.some(id => id !== masterId));

  return (
    <section className="ob-sync-page" aria-label={t.title}>
      <header className="ob-sync-header">
        <h1 className="ob-sync-title">
          {t.title}
          <span className={'ob-sync-badge' + (isRunning ? ' is-running' : '')}>
            <span className="ob-sync-dot" aria-hidden="true" />
            {isRunning ? t.syncing : t.stopped}
          </span>
        </h1>
        <div className="ob-sync-row">
          <span className="ob-sync-win-meta">{windows.length} {t.runningCount}</span>
          <button type="button" className="ob-sync-btn" disabled={!binding || busy} onClick={() => void refresh()}>
            {t.refresh}
          </button>
        </div>
      </header>

      <div className="ob-sync-body">
        {!binding && <p className="ob-sync-error" role="alert">{t.unavailable}</p>}
        {error && <p className="ob-sync-error" role="alert">{error}</p>}
        {notice && <p className="ob-sync-notice" role="status">{notice}</p>}

        {!enoughWindows && !isRunning ? (
          <div className="ob-sync-empty-card">
            <div className="ob-sync-empty-inner">
              <SyncRingIllustration />
              <h2>{t.emptyTitle}</h2>
              <p>{t.emptyDesc}</p>
              <p>{t.notesTitle}</p>
              <ol>
                <li>{t.note1.replace(/^1\.\s*/, '')}</li>
                <li>{t.note2.replace(/^2\.\s*/, '')}</li>
              </ol>
            </div>
          </div>
        ) : (
          <div className="ob-sync-grid">
            <div className="ob-sync-card">
              <h2>
                <span>{t.master} / {t.followers}</span>
                <button
                  type="button"
                  className="ob-sync-btn"
                  disabled={isRunning}
                  onClick={() => setFollowers(windows.filter(w => w.id !== masterId).map(w => w.id))}
                >
                  {t.selectAll}
                </button>
              </h2>
              <div className="ob-sync-win-list">
                {windows.map(w => {
                  const isMaster = w.id === masterId;
                  return (
                    <div key={w.id} className={'ob-sync-win-row' + (isMaster ? ' is-master' : '')}>
                      <input
                        type="radio"
                        name="ob-sync-master"
                        aria-label={`${t.master}: ${w.name}`}
                        checked={isMaster}
                        disabled={isRunning}
                        onChange={() => {
                          setMasterId(w.id);
                          setFollowers(cur => cur.filter(x => x !== w.id));
                        }}
                      />
                      <input
                        type="checkbox"
                        aria-label={`${t.followers}: ${w.name}`}
                        checked={!isMaster && followers.includes(w.id)}
                        disabled={isMaster || isRunning}
                        onChange={() => toggleFollower(w.id)}
                      />
                      <span>{w.name}</span>
                      <span className="ob-sync-win-meta">{w.family === 'chromium' ? 'Chromium' : 'Firefox'} {w.version}</span>
                    </div>
                  );
                })}
              </div>

              <h2><span>{t.options}</span></h2>
              <label className="ob-sync-check">
                <input type="checkbox" checked={prefs.syncNavigate} onChange={e => setPrefs(p => ({ ...p, syncNavigate: e.target.checked }))} />
                {t.syncNavigate}
              </label>
              <label className="ob-sync-check">
                <input type="checkbox" checked={prefs.syncReload} onChange={e => setPrefs(p => ({ ...p, syncReload: e.target.checked }))} />
                {t.syncReload}
              </label>
              <label className="ob-sync-check">
                <input type="checkbox" checked={prefs.syncTabs} onChange={e => setPrefs(p => ({ ...p, syncTabs: e.target.checked }))} />
                {t.syncTabs}
              </label>
              <label className="ob-sync-check">
                <input type="checkbox" checked={prefs.syncScroll} onChange={e => setPrefs(p => ({ ...p, syncScroll: e.target.checked }))} />
                {t.syncScroll}
              </label>
              <div className="ob-sync-row">
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                  {t.pollInterval}
                  <input
                    className="ob-sync-input"
                    type="number"
                    min={400}
                    max={5000}
                    step={100}
                    style={{ width: 96 }}
                    value={prefs.pollIntervalMs}
                    onChange={e => setPrefs(p => ({ ...p, pollIntervalMs: Number(e.target.value) || 1000 }))}
                  />
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                  {locale === 'en' ? 'Typing delay (ms)' : '输入延迟 (ms)'}
                  <input
                    className="ob-sync-input"
                    type="number"
                    min={0}
                    max={500}
                    step={20}
                    style={{ width: 84 }}
                    value={prefs.typingDelayMs ?? 0}
                    onChange={e => setPrefs(p => ({ ...p, typingDelayMs: Math.max(0, Math.min(500, Number(e.target.value) || 0)) }))}
                  />
                </label>
                <button type="button" className="ob-sync-btn" disabled={!binding || busy} onClick={() => void handleSavePrefs()}>
                  {t.savePrefs}
                </button>
              </div>
              {binding?.WindowSyncApplyLayout && (
                <div className="ob-sync-row" style={{ marginTop: 8 }}>
                  <span style={{ fontSize: 12, color: 'var(--sh-muted)' }}>{locale === 'en' ? 'Layout (Chromium):' : '窗口排列（Chromium）：'}</span>
                  {(['grid', 'tile', 'cascade'] as const).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      className="ob-sync-btn"
                      disabled={busy || selectedTargets().length === 0}
                      onClick={() => void runBatch(() => binding!.WindowSyncApplyLayout!(selectedTargets(), mode))}
                    >
                      {mode === 'grid' ? (locale === 'en' ? 'Grid' : '宫格') : mode === 'tile' ? (locale === 'en' ? 'Tile' : '平铺') : (locale === 'en' ? 'Cascade' : '层叠')}
                    </button>
                  ))}
                </div>
              )}
              <p className="ob-sync-win-meta" style={{ marginTop: 8 }}>
                {locale === 'en' ? 'Shortcuts: Ctrl+F search · Ctrl+Shift+R reload synced windows (via toolbar).' : '快捷键提示：Ctrl+F 检索窗口 · 窗口位置排列基于 Chromium CDP（Firefox BiDi 会显式报告不支持）。'}
              </p>
            </div>

            <div className="ob-sync-card">
              <h2><span>{t.quickActions}</span></h2>
              <textarea
                className="ob-sync-textarea"
                aria-label={t.openSites}
                placeholder={t.openSitesPlaceholder}
                value={urlsText}
                onChange={e => setUrlsText(e.target.value)}
              />
              <div className="ob-sync-row">
                <button
                  type="button"
                  className="ob-sync-btn ob-sync-btn-primary"
                  disabled={!binding || busy || selectedTargets().length === 0 || !urlsText.trim()}
                  onClick={() => void runBatch(() => binding!.WindowSyncOpenSites(selectedTargets(), urlsText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)))}
                >
                  {t.openSites}
                </button>
                <button
                  type="button"
                  className="ob-sync-btn"
                  disabled={!binding || busy || selectedTargets().length === 0}
                  onClick={() => void runBatch(() => binding!.WindowSyncReloadAll(selectedTargets()))}
                >
                  {t.reloadAll}
                </button>
                <button
                  type="button"
                  className="ob-sync-btn"
                  disabled={!binding || busy || selectedTargets().length === 0}
                  onClick={() => void runBatch(() => binding!.WindowSyncCloseExtraTabs(selectedTargets()))}
                >
                  {t.closeExtraTabs}
                </button>
              </div>

              <input
                className="ob-sync-input"
                placeholder={t.selectorPlaceholder}
                value={selector}
                onChange={e => setSelector(e.target.value)}
              />
              <textarea
                className="ob-sync-textarea"
                aria-label={t.sendText}
                placeholder={t.sendTextPlaceholder}
                value={sendText}
                onChange={e => setSendText(e.target.value)}
              />
              <div className="ob-sync-row">
                <select className="ob-sync-select" style={{ width: 160 }} value={sendMode} onChange={e => setSendMode(e.target.value as 'same' | 'different' | 'random')}>
                  <option value="same">{t.modeSame}</option>
                  <option value="different">{t.modeDifferent}</option>
                  <option value="random">{t.modeRandom}</option>
                </select>
                <button
                  type="button"
                  className="ob-sync-btn ob-sync-btn-primary"
                  disabled={!binding || busy || selectedTargets().length === 0 || !sendText.trim()}
                  onClick={() => void runBatch(() => binding!.WindowSyncSendText(selectedTargets(), sendMode, selector, sendText.split(/\r?\n/)))}
                >
                  {t.sendText}
                </button>
              </div>

              {report && (
                <div className="ob-sync-report" role="status">
                  {report.results.map(r => (
                    <div key={r.profileId}>
                      {r.ok ? '✓' : '✕'} {r.profileId}: {r.detail ?? ''}
                    </div>
                  ))}
                </div>
              )}

              <h2>
                <span>{t.logs}</span>
                <span className="ob-sync-win-meta">
                  {t.stats}: {status?.syncCount ?? 0} · {t.errors}: {status?.errorCount ?? 0}
                </span>
              </h2>
              <div className="ob-sync-log">
                {(status?.logs ?? []).length === 0 ? (
                  <span style={{ color: 'var(--sh-muted)' }}>{t.noLogs}</span>
                ) : (
                  (status?.logs ?? []).slice().reverse().map((l, idx) => (
                    <div key={idx} className={'ob-sync-log-row' + (l.level === 'error' ? ' is-error' : '')}>
                      [{l.time.slice(11, 19)}] {l.action}: {l.detail}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      <footer className="ob-sync-footer">
        <button
          type="button"
          className={'ob-sync-cta' + (isRunning ? ' is-running' : canStart ? ' is-ready' : '')}
          disabled={!binding || busy || (!isRunning && !canStart)}
          onClick={() => void handleToggleSync()}
        >
          {isRunning ? t.stopSync : t.startSync}
        </button>
      </footer>
    </section>
  );
}
