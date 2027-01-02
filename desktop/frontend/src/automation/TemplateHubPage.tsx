import { useRef, useState } from 'react';
import { ShellIcon } from '../shell/icons';
import { autoLabels, type AutoLocale } from './labels';
import type { AutomationBinding, AutomationTemplate, HubItem } from './data';

export function TemplateHubPage({
  binding,
  locale,
  items,
  onInstalled,
  onInstallAndRun,
}: {
  binding?: AutomationBinding;
  locale: AutoLocale;
  items: HubItem[];
  onInstalled: (tpl: AutomationTemplate) => Promise<void>;
  onInstallAndRun: (tpl: AutomationTemplate) => Promise<void>;
}) {
  const t = autoLabels(locale);
  const [busyId, setBusyId] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const install = async (item: HubItem, runAfter: boolean) => {
    if (!binding) return;
    setBusyId(item.id);
    setError('');
    setNotice('');
    try {
      const tpl = await binding.InstallHubTemplate(item.id);
      if (runAfter) {
        await onInstallAndRun(tpl);
      } else {
        setNotice(`${t.hubInstalled}: ${tpl.name}`);
        await onInstalled(tpl);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handleImport = async (file?: File) => {
    if (!binding || !file) return;
    setError('');
    setNotice('');
    try {
      const text = await file.text();
      const tpl = await binding.ImportAutomationTemplateJSON(text);
      setNotice(`${t.hubInstalled}: ${tpl.name}`);
      await onInstalled(tpl);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <>
      <div className="ob-hub-banner">
        <div>
          <h1>{t.templateHub}</h1>
          <p className="ob-auto-sub" style={{ marginTop: 4 }}>{t.hubSubtitle}</p>
        </div>
        <div>
          <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={e => void handleImport(e.target.files?.[0])} />
          <button type="button" className="ob-auto-btn" disabled={!binding} onClick={() => fileRef.current?.click()}>
            {t.importJson}
          </button>
        </div>
      </div>

      <div className="ob-auto-scroll">
        {error && <p className="ob-auto-error" role="alert">{error}</p>}
        {notice && <p className="ob-auto-notice" role="status">{notice}</p>}
        <div className="ob-hub-grid">
          {items.map(item => (
            <article key={item.id} className="ob-hub-card">
              <div className="ob-hub-card-head">
                <div className="ob-hub-icon" aria-hidden="true">
                  <ShellIcon name="templates" size={18} />
                </div>
                <div style={{ minWidth: 0 }}>
                  <div className="ob-hub-card-title">{item.name}</div>
                  <div className="ob-hub-ver">{item.version}</div>
                </div>
              </div>
              <span className="ob-hub-badge">{item.badge}</span>
              <div className="ob-hub-desc">{item.description}</div>
              <div className="ob-hub-actions">
                <button type="button" className="ob-auto-btn" disabled={!binding || busyId === item.id} onClick={() => void install(item, false)}>
                  {t.hubGet}
                </button>
                <button type="button" className="ob-auto-btn ob-auto-btn-dark" disabled={!binding || busyId === item.id} onClick={() => void install(item, true)}>
                  {t.hubGetRun}
                </button>
              </div>
            </article>
          ))}
        </div>
      </div>
    </>
  );
}
