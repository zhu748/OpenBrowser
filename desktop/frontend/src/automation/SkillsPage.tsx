import { useRef, useState } from 'react';
import { autoLabels, type AutoLocale } from './labels';
import type { AutomationBinding, AutomationSkill } from './data';

export function SkillsPage({
  binding,
  locale,
  skills,
  onReload,
  onBackToChat,
}: {
  binding?: AutomationBinding;
  locale: AutoLocale;
  skills: AutomationSkill[];
  onReload: () => Promise<void>;
  onBackToChat: () => void;
}) {
  const t = autoLabels(locale);
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [viewing, setViewing] = useState<AutomationSkill | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleSave = async () => {
    if (!binding || !name.trim() || !content.trim()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await binding.SaveAutomationSkill(name.trim(), content);
      setName('');
      setContent('');
      setNotice(t.saved);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (sk: AutomationSkill) => {
    if (!binding) return;
    setBusy(true);
    setError('');
    try {
      await binding.SetAutomationSkillEnabled(sk.id, !sk.enabled);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (sk: AutomationSkill) => {
    if (!binding || sk.builtin) return;
    setBusy(true);
    setError('');
    try {
      await binding.DeleteAutomationSkill(sk.id);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleZip = async (file?: File) => {
    if (!binding || !file) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 1) bin += String.fromCharCode(buf[i]!);
      const base64 = btoa(bin);
      const fallback = name.trim() || file.name.replace(/\.zip$/i, '');
      await binding.ImportAutomationSkillZip(fallback, base64);
      setNotice(t.saved);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div className="ob-auto-scroll">
      <h1 style={{ margin: '0 0 14px', fontSize: 22, fontWeight: 700 }}>{t.skills}</h1>
      {error && <p className="ob-auto-error" role="alert">{error}</p>}
      {notice && <p className="ob-auto-notice" role="status">{notice}</p>}

      <div className="ob-skill-form">
        <input
          className="ob-auto-input"
          aria-label={t.skillNamePh}
          placeholder={t.skillNamePh}
          value={name}
          onChange={e => setName(e.target.value)}
        />
        <textarea
          className="ob-auto-textarea"
          aria-label={t.skillContentPh}
          placeholder={t.skillContentPh}
          value={content}
          onChange={e => setContent(e.target.value)}
        />
        <div className="ob-auto-actions-row">
          <input ref={fileRef} type="file" accept=".zip" hidden onChange={e => void handleZip(e.target.files?.[0])} />
          <button type="button" className="ob-auto-btn" disabled={!binding || busy} onClick={() => fileRef.current?.click()}>
            {t.importZip}
          </button>
          <button type="button" className="ob-auto-btn ob-auto-btn-primary" disabled={!binding || busy || !name.trim() || !content.trim()} onClick={() => void handleSave()}>
            {t.saveSkill}
          </button>
          <button type="button" className="ob-auto-btn" onClick={onBackToChat}>
            {t.backToChat}
          </button>
        </div>
      </div>

      <div className="ob-auto-table-wrap">
        <table className="ob-auto-table" aria-label={t.skills}>
          <thead>
            <tr>
              <th>{t.colName}</th>
              <th>{t.colStatus}</th>
              <th>{t.colActions}</th>
            </tr>
          </thead>
          <tbody>
            {skills.map(sk => (
              <tr key={sk.id}>
                <td>{sk.name}</td>
                <td>{sk.enabled ? t.skillEnabled : t.skillDisabled}</td>
                <td>
                  <div className="ob-auto-actions-row">
                    <button type="button" className="ob-auto-btn" onClick={() => setViewing(sk)}>{t.view}</button>
                    <button type="button" className="ob-auto-btn" disabled={!binding || busy} onClick={() => void handleToggle(sk)}>
                      {sk.enabled ? t.disable : t.enable}
                    </button>
                    {!sk.builtin && (
                      <button type="button" className="ob-auto-btn ob-auto-btn-danger" disabled={!binding || busy} onClick={() => void handleDelete(sk)}>
                        {t.delete}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {viewing && (
        <div className="ob-auto-backdrop" onClick={() => setViewing(null)}>
          <div className="ob-auto-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={viewing.name}>
            <h2>{viewing.name}</h2>
            <pre className="ob-auto-pre">{viewing.content}</pre>
            <div className="ob-auto-actions-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="ob-auto-btn" onClick={() => { setName(viewing.name); setContent(viewing.content); setViewing(null); }}>
                {t.edit}
              </button>
              <button type="button" className="ob-auto-btn ob-auto-btn-primary" onClick={() => setViewing(null)}>{t.close}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
