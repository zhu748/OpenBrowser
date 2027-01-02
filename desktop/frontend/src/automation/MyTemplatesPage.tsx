import { useRef, useState } from 'react';
import { ShellIcon } from '../shell/icons';
import { autoLabels, type AutoLocale } from './labels';
import { stepLabelSummary, type AutomationBinding, type AutomationStep, type AutomationTemplate } from './data';

const defaultStepsJson = JSON.stringify(
  [
    { action: 'list_tabs', label: '列出标签页' },
    { action: 'eval_read', expression: 'document.title', label: '读取标题' },
  ],
  null,
  2,
);

export function MyTemplatesPage({
  binding,
  locale,
  templates,
  onReload,
  onCreateTaskFromTemplate,
}: {
  binding?: AutomationBinding;
  locale: AutoLocale;
  templates: AutomationTemplate[];
  onReload: () => Promise<void>;
  onCreateTaskFromTemplate: (tpl: AutomationTemplate) => Promise<void>;
}) {
  const t = autoLabels(locale);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('general');
  const [stepsRaw, setStepsRaw] = useState(defaultStepsJson);
  const [exportText, setExportText] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const openCreate = () => {
    setEditingId('');
    setName('');
    setDescription('');
    setCategory('general');
    setStepsRaw(defaultStepsJson);
    setError('');
    setModalOpen(true);
  };

  const openEdit = (tpl: AutomationTemplate) => {
    setEditingId(tpl.id);
    setName(tpl.name);
    setDescription(tpl.description);
    setCategory(tpl.category);
    setStepsRaw(JSON.stringify(tpl.steps, null, 2));
    setError('');
    setModalOpen(true);
  };

  const saveTemplate = async () => {
    if (!binding) return;
    setError('');
    let steps: AutomationStep[];
    try {
      steps = JSON.parse(stepsRaw) as AutomationStep[];
      if (!Array.isArray(steps)) throw new Error('steps must be a JSON array');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Invalid JSON');
      return;
    }
    setBusy(true);
    try {
      await binding.SaveAutomationTemplate({
        id: editingId,
        name: name.trim(),
        description: description.trim(),
        category: category.trim() || 'general',
        source: 'local',
        version: 'v1',
        steps,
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

  const handleDuplicate = async (id: string) => {
    if (!binding) return;
    setBusy(true);
    try {
      await binding.DuplicateAutomationTemplate(id);
      await onReload();
    } finally {
      setBusy(false);
    }
  };

  const handleExport = async (id: string) => {
    if (!binding) return;
    setExportText(await binding.ExportAutomationTemplateJSON(id));
  };

  const handleDelete = async (id: string) => {
    if (!binding) return;
    setBusy(true);
    try {
      await binding.DeleteAutomationTemplate(id);
      await onReload();
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async (file?: File) => {
    if (!binding || !file) return;
    setError('');
    try {
      await binding.ImportAutomationTemplateJSON(await file.text());
      setNotice(t.saved);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <>
      <div className="ob-auto-head">
        <h1>{t.myTemplates}</h1>
      </div>
      <div className="ob-auto-subbar">
        <span className="ob-auto-sub">{t.templatesCount(templates.length)}</span>
        <div className="ob-auto-actions-row">
          <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={e => void handleImport(e.target.files?.[0])} />
          <button type="button" className="ob-auto-btn" disabled={!binding || busy} onClick={() => fileRef.current?.click()}>{t.importJson}</button>
          <button type="button" className="ob-auto-btn" disabled={!binding || busy} onClick={openCreate}>
            {t.createTemplate}
          </button>
        </div>
      </div>

      <div className="ob-auto-scroll" style={{ paddingTop: 8 }}>
        {error && <p className="ob-auto-error" role="alert">{error}</p>}
        {notice && <p className="ob-auto-notice" role="status">{notice}</p>}
        {templates.length === 0 ? (
          <div className="ob-auto-empty">
            <ShellIcon name="myTemplates" size={30} />
            <h2>{t.emptyTemplates}</h2>
            <p>{t.emptyTemplatesDesc}</p>
          </div>
        ) : (
          <div className="ob-auto-table-wrap">
            <table className="ob-auto-table" aria-label={t.myTemplates}>
              <thead>
                <tr>
                  <th>{t.colName}</th>
                  <th>{t.description}</th>
                  <th>{t.actions}</th>
                </tr>
              </thead>
              <tbody>
                {templates.map(tpl => (
                  <tr key={tpl.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{tpl.name}</div>
                      <div className="ob-auto-sub">{tpl.category} · {tpl.version}</div>
                    </td>
                    <td>
                      <div>{tpl.description}</div>
                      <div className="ob-auto-sub" style={{ fontFamily: 'monospace' }}>{stepLabelSummary(tpl.steps)}</div>
                    </td>
                    <td>
                      <div className="ob-auto-actions-row">
                        <button type="button" className="ob-auto-btn ob-auto-btn-primary" onClick={() => void onCreateTaskFromTemplate(tpl)}>{t.toTask}</button>
                        <button type="button" className="ob-auto-btn" onClick={() => openEdit(tpl)}>{t.edit}</button>
                        <button type="button" className="ob-auto-btn" onClick={() => void handleDuplicate(tpl.id)}>{t.duplicate}</button>
                        <button type="button" className="ob-auto-btn" onClick={() => void handleExport(tpl.id)}>{t.exportJson}</button>
                        <button type="button" className="ob-auto-btn ob-auto-btn-danger" onClick={() => void handleDelete(tpl.id)}>{t.delete}</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {modalOpen && (
        <div className="ob-auto-backdrop" onClick={() => setModalOpen(false)}>
          <div className="ob-auto-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={t.createTemplate}>
            <h2>{editingId ? t.edit : t.createTemplate}</h2>
            {error && <p className="ob-auto-error" role="alert">{error}</p>}
            <label className="ob-auto-field">
              {t.templateName}
              <input className="ob-auto-input" value={name} onChange={e => setName(e.target.value)} />
            </label>
            <label className="ob-auto-field">
              {t.description}
              <input className="ob-auto-input" value={description} onChange={e => setDescription(e.target.value)} />
            </label>
            <label className="ob-auto-field">
              {t.category}
              <input className="ob-auto-input" value={category} onChange={e => setCategory(e.target.value)} />
            </label>
            <label className="ob-auto-field">
              {t.stepsJson}
              <textarea className="ob-auto-textarea" style={{ minHeight: 160, fontFamily: 'monospace' }} value={stepsRaw} onChange={e => setStepsRaw(e.target.value)} />
            </label>
            <div className="ob-auto-actions-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="ob-auto-btn" onClick={() => setModalOpen(false)}>{t.cancel}</button>
              <button type="button" className="ob-auto-btn ob-auto-btn-primary" disabled={busy || !name.trim()} onClick={() => void saveTemplate()}>{t.save}</button>
            </div>
          </div>
        </div>
      )}

      {exportText && (
        <div className="ob-auto-backdrop" onClick={() => setExportText('')}>
          <div className="ob-auto-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={t.exportJson}>
            <h2>{t.exportJson}</h2>
            <pre className="ob-auto-pre">{exportText}</pre>
            <div className="ob-auto-actions-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="ob-auto-btn ob-auto-btn-primary" onClick={() => setExportText('')}>{t.close}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
