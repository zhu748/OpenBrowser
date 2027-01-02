import { useMemo, useState } from 'react';
import type { Profile, ProfileBinding } from './data';
import type { CatalogRow } from './workspaceCatalog';

export function TagManagerDialog({
  binding,
  profiles,
  catalogRows,
  onClose,
  onUpdated,
  locale,
}: {
  binding?: ProfileBinding;
  profiles: Profile[];
  catalogRows?: Map<string, CatalogRow>;
  onClose: () => void;
  onUpdated: () => Promise<void>;
  locale: string;
}) {
  const isEn = locale === 'en';
  const [busy, setBusy] = useState(false);
  const [renameFrom, setRenameFrom] = useState('');
  const [renameTo, setRenameTo] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const tagCounts = useMemo(() => {
    const map = new Map<string, number>();
    if (!catalogRows) return [];
    for (const p of profiles) {
      const row = catalogRows.get(p.id);
      if (!row) continue;
      for (const tg of row.tags) map.set(tg, (map.get(tg) ?? 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [profiles, catalogRows]);

  const applyRename = async (oldTag: string, newTag: string) => {
    if (!binding?.SetPreviewProfileTags || !catalogRows) return;
    const cleanNew = newTag.trim();
    if (cleanNew === oldTag) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      let updated = 0;
      for (const p of profiles) {
        const row = catalogRows.get(p.id);
        if (!row || !row.tags.includes(oldTag)) continue;
        const nextTags = Array.from(new Set(row.tags.map(x => (x === oldTag ? cleanNew : x)).filter(Boolean)));
        await binding.SetPreviewProfileTags(p.id, row.tagRevision, nextTags);
        updated++;
      }
      setRenameFrom('');
      setRenameTo('');
      setNotice(isEn ? `Updated ${updated} profiles.` : `已更新 ${updated} 个窗口。`);
      await onUpdated();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ob-rec-backdrop" onClick={onClose}>
      <div className="ob-rec-dialog" role="dialog" aria-modal="true" aria-label={isEn ? 'Tag Management' : '标签管理'} onClick={e => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>{isEn ? 'Tag Management' : '标签管理'}</h2>
        {error && <p className="ob-rec-error" role="alert">{error}</p>}
        {notice && <p className="ob-rec-notice" role="status">{notice}</p>}
        {tagCounts.length === 0 ? (
          <p className="ob-rec-empty">{isEn ? 'No tags yet.' : '当前暂无标签。'}</p>
        ) : (
          <div style={{ display: 'grid', gap: 6, maxHeight: 280, overflow: 'auto' }}>
            {tagCounts.map(([tag, count]) => (
              <div key={tag} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', border: '1px solid var(--sh-line)', borderRadius: 6 }}>
                <span className="ob-rec-tag"><bdi>{tag}</bdi></span>
                <span style={{ fontSize: 12, color: 'var(--sh-muted)', marginRight: 'auto' }}>{count}</span>
                {renameFrom === tag ? (
                  <>
                    <input className="ob-rec-btn" style={{ width: 120, textAlign: 'left' }} value={renameTo} onChange={e => setRenameTo(e.target.value)} />
                    <button type="button" className="ob-rec-btn ob-rec-primary" disabled={busy || !renameTo.trim()} onClick={() => void applyRename(tag, renameTo)}>{isEn ? 'Save' : '保存'}</button>
                    <button type="button" className="ob-rec-btn" disabled={busy} onClick={() => setRenameFrom('')}>{isEn ? 'Cancel' : '取消'}</button>
                  </>
                ) : (
                  <>
                    <button type="button" className="ob-rec-btn" disabled={busy || !binding?.SetPreviewProfileTags} onClick={() => { setRenameFrom(tag); setRenameTo(tag); }}>{isEn ? 'Rename' : '重命名'}</button>
                    <button type="button" className="ob-rec-btn" disabled={busy || !binding?.SetPreviewProfileTags} onClick={() => void applyRename(tag, '')}>{isEn ? 'Remove' : '移除'}</button>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
          <button type="button" className="ob-rec-btn" disabled={busy} onClick={onClose}>{isEn ? 'Close' : '关闭'}</button>
        </div>
      </div>
    </div>
  );
}
