import { useCallback, useEffect, useRef, useState } from 'react';
import { transferLabels, type TransferLocale } from './transferLabels';

export type TransferJob = {
  id: string;
  direction: string;
  profileId?: string;
  profileName: string;
  fileName: string;
  encrypted: boolean;
  sha256: string;
  sizeBytes: number;
  status: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
};

export type TransferPackageInfo = {
  fileName: string;
  format: string;
  version: number;
  createdAt: string;
  encrypted: boolean;
  sha256: string;
  sizeBytes: number;
  profileName?: string;
  family?: string;
  kernelVersion?: string;
  cookieCount?: number;
};

export type TransferImportResult = {
  job: TransferJob;
  profile: { id: string; name: string };
  warnings?: string[];
};

export type TransferBinding = {
  ListTransferJobs: () => Promise<TransferJob[]>;
  ListTransferPackages: () => Promise<TransferPackageInfo[]>;
  ExportProfileTransfer: (profileId: string, passphrase: string, includeCookies: boolean) => Promise<TransferJob>;
  InspectTransferPackage: (fileName: string, passphrase: string) => Promise<TransferPackageInfo>;
  ImportTransferPackage: (fileName: string, passphrase: string, overrideName: string, groupId: string) => Promise<TransferImportResult>;
  UploadTransferPackage: (fileName: string, base64Data: string) => Promise<string>;
  DownloadTransferPackage: (fileName: string) => Promise<string>;
  DeleteTransferJob: (id: string) => Promise<void>;
};

export function TransferPanel({
  binding,
  locale,
  profiles,
  defaultGroupId,
  onImported,
}: {
  binding?: TransferBinding;
  locale: TransferLocale;
  profiles: Array<{ id: string; name: string; family: string; version: string }>;
  defaultGroupId: string;
  onImported: () => Promise<void>;
}) {
  const t = transferLabels(locale);
  const [jobs, setJobs] = useState<TransferJob[]>([]);
  const [pkgs, setPkgs] = useState<TransferPackageInfo[]>([]);
  const [selectedProfile, setSelectedProfile] = useState(profiles[0]?.id ?? '');
  const [exportPass, setExportPass] = useState('');
  const [includeCookies, setIncludeCookies] = useState(false);
  const [importPass, setImportPass] = useState('');
  const [overrideName, setOverrideName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!selectedProfile && profiles[0]?.id) setSelectedProfile(profiles[0].id);
  }, [profiles, selectedProfile]);

  const reload = useCallback(async () => {
    if (!binding) return;
    try {
      const [j, p] = await Promise.all([binding.ListTransferJobs(), binding.ListTransferPackages()]);
      setJobs(j);
      setPkgs(p);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [binding]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleExport = async () => {
    if (!binding || !selectedProfile) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const job = await binding.ExportProfileTransfer(selectedProfile, exportPass, includeCookies);
      setExportPass('');
      setNotice(`${t.doneExport}: ${job.fileName}`);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleUpload = async (file?: File) => {
    if (!binding || !file) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 1) bin += String.fromCharCode(buf[i]!);
      await binding.UploadTransferPackage(file.name, btoa(bin));
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleInspect = async (fileName: string) => {
    if (!binding) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const info = await binding.InspectTransferPackage(fileName, importPass);
      setNotice(`${t.doneInspect}: ${info.profileName ?? ''} (${info.family ?? ''} ${info.kernelVersion ?? ''}) SHA-256 ${info.sha256.slice(0, 12)}…`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async (fileName: string) => {
    if (!binding) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await binding.ImportTransferPackage(fileName, importPass, overrideName, defaultGroupId);
      setOverrideName('');
      const warn = res.warnings?.length ? ` (${res.warnings.join('; ')})` : '';
      setNotice(`${t.doneImport}: ${res.profile.name}${warn}`);
      await reload();
      await onImported();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async (fileName: string) => {
    if (!binding) return;
    try {
      const b64 = await binding.DownloadTransferPackage(fileName);
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div style={{ padding: '14px 16px', display: 'grid', gap: 14, overflow: 'auto', minHeight: 0, flex: 1 }}>
      <div>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>{t.title}</h2>
        <p className="ob-rec-notice" style={{ margin: '6px 0 0' }}>{t.subtitle}</p>
      </div>
      {!binding && <p className="ob-rec-error" role="alert">{t.unavailable}</p>}
      {error && <p className="ob-rec-error" role="alert">{error}</p>}
      {notice && <p className="ob-rec-notice" role="status">{notice}</p>}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(260px,1fr))', gap: 12, alignItems: 'start' }}>
        <div style={{ border: '1px solid var(--ob-line, #dce6ee)', borderRadius: 8, padding: 12, display: 'grid', gap: 8, background: 'var(--sh-page)', alignContent: 'start' }}>
          <strong>{t.exportCard}</strong>
          <select className="ob-rec-btn" style={{ height: 32 }} aria-label={t.profile} value={selectedProfile} onChange={e => setSelectedProfile(e.target.value)}>
            {profiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.family} {p.version})</option>)}
          </select>
          <input className="ob-rec-btn" type="password" style={{ textAlign: 'left', height: 32 }} placeholder={t.passphrase} value={exportPass} onChange={e => setExportPass(e.target.value)} />
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
            <input type="checkbox" checked={includeCookies} onChange={e => setIncludeCookies(e.target.checked)} />
            {t.includeCookies}
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="ob-rec-btn ob-rec-primary" disabled={!binding || busy || !selectedProfile} onClick={() => void handleExport()}>
              {t.exportBtn}
            </button>
            <input ref={fileRef} type="file" accept=".obpkg,application/json" hidden onChange={e => void handleUpload(e.target.files?.[0])} />
            <button type="button" className="ob-rec-btn" disabled={!binding || busy} onClick={() => fileRef.current?.click()}>
              {t.uploadBtn}
            </button>
            <button type="button" className="ob-rec-btn" disabled={!binding || busy} onClick={() => void reload()}>{t.refresh}</button>
          </div>
        </div>

        <div style={{ border: '1px solid var(--ob-line, #dce6ee)', borderRadius: 8, padding: 12, display: 'grid', gap: 8, background: 'var(--sh-page)', alignContent: 'start' }}>
          <strong>{t.importBtn}</strong>
          <input className="ob-rec-btn" style={{ textAlign: 'left', height: 32 }} placeholder={t.overrideName} value={overrideName} onChange={e => setOverrideName(e.target.value)} />
          <input className="ob-rec-btn" type="password" style={{ textAlign: 'left', height: 32 }} placeholder={t.importPassphrase} value={importPass} onChange={e => setImportPass(e.target.value)} />
        </div>
      </div>

      <div style={{ display: 'grid', gap: 6 }}>
        <strong style={{ fontSize: 13.5 }}>{t.packagesTitle}</strong>
        <div className="ob-rec-table-scroll">
          <table className="ob-rec-table" aria-label={t.packagesTitle}>
            <thead>
              <tr>
                <th>{t.fileName}</th>
                <th>{t.kernel}</th>
                <th>{t.encrypted}</th>
                <th>{t.sha256}</th>
                <th>{t.size}</th>
                <th>{t.actions}</th>
              </tr>
            </thead>
            <tbody>
              {pkgs.length === 0 ? (
                <tr><td colSpan={6} style={{ textAlign: 'center', padding: 18 }}>{t.noPackages}</td></tr>
              ) : pkgs.map(pkg => (
                <tr key={pkg.fileName}>
                  <td>{pkg.fileName}{pkg.profileName ? ` (${pkg.profileName})` : ''}</td>
                  <td>{pkg.family ? `${pkg.family} ${pkg.kernelVersion ?? ''}` : '—'}</td>
                  <td>{pkg.encrypted ? t.yes : t.no}</td>
                  <td style={{ fontFamily: 'monospace', fontSize: 12 }}>{pkg.sha256.slice(0, 12)}…</td>
                  <td>{pkg.sizeBytes} B</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button type="button" className="ob-rec-btn" disabled={busy} onClick={() => void handleInspect(pkg.fileName)}>{t.inspectBtn}</button>
                      <button type="button" className="ob-rec-btn ob-rec-primary" disabled={busy} onClick={() => void handleImport(pkg.fileName)}>{t.importBtn}</button>
                      <button type="button" className="ob-rec-btn" onClick={() => void handleDownload(pkg.fileName)}>{t.downloadBtn}</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div style={{ display: 'grid', gap: 6 }}>
        <strong style={{ fontSize: 13.5 }}>{t.jobsTitle}</strong>
        <div className="ob-rec-table-scroll">
          <table className="ob-rec-table" aria-label={t.jobsTitle}>
            <thead>
              <tr>
                <th>{t.direction}</th>
                <th>{t.profileCol}</th>
                <th>{t.fileName}</th>
                <th>{t.status}</th>
                <th>{t.time}</th>
                <th>{t.actions}</th>
              </tr>
            </thead>
            <tbody>
              {jobs.length === 0 ? (
                <tr><td colSpan={6} style={{ textAlign: 'center', padding: 18 }}>{t.noJobs}</td></tr>
              ) : jobs.map(j => (
                <tr key={j.id}>
                  <td>{j.direction === 'export' ? t.exportDir : t.importDir}</td>
                  <td>{j.profileName}</td>
                  <td>{j.fileName}</td>
                  <td>{j.status}{j.error ? `: ${j.error}` : ''}</td>
                  <td>{j.createdAt.slice(0, 19).replace('T', ' ')}</td>
                  <td>
                    <button type="button" className="ob-rec-btn" onClick={() => void binding?.DeleteTransferJob(j.id).then(reload)}>{t.deleteBtn}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
