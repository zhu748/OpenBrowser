import { useReducer, useRef, useState } from 'react';
import { initial, kernelIDs, readCatalog, reducer, type Kernel, type Version } from './catalog';
import { isActive, isVerified, rowKey, type KernelBinding, type InstalledKernel } from './kernelInstall';
import { useKernelInstall } from './useKernelInstall';
import { installStrings } from './installStrings';
import {kernelFootprint,formatMiB} from './kernelFootprint';
import { checkKernelUpdate } from './kernelUpdates';
import { kernelUpdateStrings } from './kernelUpdateStrings';
import {KernelCachePanel} from './KernelCachePanel';
import { KernelCapabilitiesPanel } from './KernelCapabilitiesPanel';
import type { Strings } from './strings';

const label=(k:Kernel)=>k==='fingerprint-chromium'?'Fingerprint Chromium':'Camoucat';
function DownloadIcon(){return <svg className="km-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 16v4h14v-4M12 3v12m-5-5 5 5 5-5"/></svg>;}
function InventoryIcon(){return <span className="km-empty-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8M12 18v3"/></svg></span>;}

export function KernelPage({binding,t,pageVisible=true}:{binding?:KernelBinding;t:Strings;pageVisible?:boolean}) {
  const [m,dispatch] = useReducer(reducer,initial);
  const ticket = useRef(0);
  const familyInput=useRef<HTMLSelectElement>(null);
  const [filter,setFilter]=useState<'all'|Kernel>('all');
  const [confirmation,setConfirmation]=useState<Version|null>(null);
  const k=installStrings(t);
  const inst=useKernelInstall(binding),{inventory,inventoryAvailable,installerAvailable,job,occupied}=inst;
  const busy = m.state==='loading';
  const noHost = typeof binding?.ListKernelVersions !== 'function';
  const [maintenance,setMaintenance]=useState<{removing?:string;updating?:boolean;note?:string}>({});
  const [localCheck,setLocalCheck]=useState<{fileName?:string;family?:string;format?:string;sizeBytes?:number;sha256?:string;note?:string;error?:string;checking?:boolean}|null>(null);
  const chooseLocalKernel=async()=>{
    if(!binding?.SelectLocalKernelExecutable||localCheck?.checking)return;
    setLocalCheck({checking:true});
    try{
      const r=await binding.SelectLocalKernelExecutable() as {cancelled?:boolean;fileName?:string;family?:string;format?:string;sizeBytes?:number;sha256?:string;note?:string};
      if(r?.cancelled){setLocalCheck(null);return;}
      setLocalCheck(r);
    }catch(e){setLocalCheck({error:e instanceof Error?e.message:String(e)});}
  };
  const checkUpdates=async()=>{
    if(!binding?.CheckKernelUpdates||maintenance.updating)return;
    setMaintenance({updating:true});
    try{
      const raw=await binding.CheckKernelUpdates();const rows=Array.isArray(raw)?raw as {kernel:string;latestStable?:string;updateAvailable?:boolean;status:string}[]:[];
      const notes=rows.filter(r=>r.updateAvailable&&r.latestStable).map(r=>k.updateAvailable(label(r.kernel as Kernel),r.latestStable!));
      setMaintenance({note:rows.some(r=>r.status!=='ok')&&notes.length===0?k.updateUnavailable:notes.length?notes.join(' · '):k.updateNone});
    }catch{setMaintenance({note:k.updateUnavailable});}
  };
  const clearCache=async()=>{
    if(!binding?.ClearPreviewKernelCache)return;
    setMaintenance({});
    try{const r=await binding.ClearPreviewKernelCache() as {removed:number;status:string;failures?:string[]};setMaintenance({note:r.status==='cleared'?k.clearDone(r.removed):r.status==='partial'?k.clearFailed:k.clearBusy});}
    catch{setMaintenance({note:k.clearFailed});}
  };
  const removeKernel=async(row:InstalledKernel)=>{
    if(!binding?.RemovePreviewKernel||!row.kernel||!row.sha256)return;
    setMaintenance({removing:rowKey(row)});
    try{await binding.RemovePreviewKernel(row.kernel,row.sha256);setMaintenance({});void inst.refreshInventory();}
    catch(e){setMaintenance({note:String(e&&typeof e==='object'&&'message'in e?e.message:'').includes('referenced')?k.removeInUse:k.removeFailed});}
  };
  const refresh = async () => {
    setConfirmation(null);
    const serial = ++ticket.current;
    dispatch({type:'begin',serial});
    try { const rows = await readCatalog(m.family,binding); dispatch({type:'ok',serial,rows}); }
    catch(e) { dispatch({type:'error',serial,error:e instanceof Error ? e.message : String(e)}); }
  };
  const familyChange = (family:Kernel) => {setConfirmation(null);dispatch({type:'family',family,serial:++ticket.current});};
  const hint = busy?t.loading:m.state==='ready'?(m.rows.length?t.select:t.none):t.initial;
  const disabled={disabled:true,title:k.unavailableActions};
  const selected=m.rows.find(row=>row.tag===m.selected);
  const freshInventory=inventoryAvailable&&!inventory.pending&&!inventory.failed?inventory.rows:undefined;
  const selectedInstalled=isVerified(freshInventory,selected);
  const sameJob=selected&&job.version&&selected.tag===job.version.tag&&selected.kernel===job.version.kernel&&selected.asset.sha256===job.version.asset.sha256;
  const uncertain=inst.isUnresolved(selected);
  // A first-ever inventory read may run alongside an explicit catalog-pinned
  // install (the store independently verifies/reuses its exact generation).
  // Never use a retained stale result following a failed or still-pending
  // refresh to offer a duplicate action or advertise a verified local match.
  const canUseCatalogSelection=!inventory.failed&&(!inventory.rows||!!freshInventory);
  const canInstall=!!selected&&canUseCatalogSelection&&installerAvailable&&!occupied&&!busy&&!selectedInstalled&&!uncertain;
  const begin=()=>{if(!canInstall||!selected)return;if(selected.prerelease)setConfirmation(selected);else void inst.begin(selected,false);};
  const confirm=()=>{if(!canInstall||!selected||confirmation!==selected)return;setConfirmation(null);void inst.begin(selected,true);};
  const installLabel=selectedInstalled?k.installedMatch:uncertain?k.unknown:sameJob&&job.status?.state==='cancelled'?k.resume:sameJob&&job.status?.state==='failed'?k.retry:t.install;
  const all=inventory.rows,counts=kernelIDs.map(id=>freshInventory?.filter(r=>r.kernel===id).length);
  const update=m.state==='ready'&&all&&!inventory.pending&&!inventory.failed?checkKernelUpdate(m.family,m.rows,all):null;
  const updateText=kernelUpdateStrings(t);
  const verifiedCounts=kernelIDs.map(id=>freshInventory?.filter(r=>r.kernel===id&&r.state==='verified').length);
  const installStatus=job.status;
  const active=isActive(installStatus);
  const percent=installStatus?Math.floor(installStatus.received*100/installStatus.total):null;
  const footprint=all?.length&&!inventory.pending&&!inventory.failed&&!occupied?kernelFootprint(all,filter):undefined;
  const visible=all?.filter(r=>filter==='all'||filter===r.kernel);
  const emptyInventory=all?.length===0&&!inventory.pending&&!inventory.failed;
  const focusDownload=()=>familyInput.current?.focus();
  return <section className="kernel-page" aria-labelledby="kernel-title">
    <header className="km-header"><div className="km-header-main">
      <div className="km-header-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="4" width="16" height="16" rx="3"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 15h3M1 9h3M1 15h3"/></svg></div>
      <div className="km-header-copy"><h1 id="kernel-title">{t.title}</h1><p className="km-subtitle">{t.subtitle}</p></div></div>
      <div className="km-header-actions"><button className="km-btn km-btn-secondary" disabled={!inventoryAvailable||inventory.pending} onClick={()=>void inst.refreshInventory()}><svg className="km-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"/></svg>{t.refresh}</button>
        <button className="km-btn km-btn-primary km-header-download" onClick={focusDownload}><DownloadIcon/>{t.downloadStable}</button>
      </div>
    </header>
    <section className="km-summary-grid" aria-label={t.overview}>
      <article className="km-summary-card km-summary-default"><div className="km-summary-label">{t.primary}</div><div className="km-summary-empty">{emptyInventory?k.inventoryEmpty:"—"}</div></article>
      {[t.chrome,t.firefox].map((text,i)=><article className="km-summary-card" key={text}><div className="km-summary-label">{text}</div><div className="km-summary-stat-row"><strong className="km-summary-number" title={k.verified}>{verifiedCounts[i]??'—'}</strong><span className="km-summary-unit">{t.units}</span></div></article>)}
    </section>
    {job.beginning&&<section className="km-progress-card" role="status">{k.beginning}</section>}
    {active&&installStatus&&<section className="km-progress-card" role="status" aria-live="polite">
      <div className="km-progress-top"><div className="km-progress-info"><span className="km-phase-pill">{k[installStatus.state]}</span><span className="km-progress-message">{label(installStatus.kernel)} {installStatus.tag}</span></div>
        <div className="km-progress-right"><span className="km-progress-detail">{(installStatus.received/1048576).toFixed(1)} / {(installStatus.total/1048576).toFixed(1)} MiB</span><span className="km-progress-percent">{percent}%</span>
          <button className="km-btn km-btn-ghost-danger km-btn-sm" disabled={job.cancelPending||installStatus.state==='cancelling'||!installerAvailable} onClick={()=>void inst.cancel()}>{k.cancel}</button></div></div>
      <div className="km-progress-track" role="progressbar" aria-label={k[installStatus.state]} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent??undefined}><div className="km-progress-fill" style={{width:percent+'%'}}/></div>
    </section>}
    {installStatus&&!active&&<div className={'km-banner '+(installStatus.state==='failed'||installStatus.state==='published_unconfirmed'||installStatus.state==='publication_unconfirmed'?'km-banner-error':'km-banner-status')} role={installStatus.state==='failed'||installStatus.state==='published_unconfirmed'||installStatus.state==='publication_unconfirmed'?'alert':'status'}><span className="km-banner-text">{k[installStatus.state]} ({label(installStatus.kernel)} {installStatus.tag})</span></div>}
    {job.warning&&<p className="km-inline-alert" role="alert">{job.warning==='begin'?k.beginError:job.warning==='cancel'?k.cancelError:k.monitorError}</p>}
    <section className={'km-card km-installed-section'+(emptyInventory?' km-installed-section-empty':'')} aria-labelledby="installed-title" aria-busy={inventory.pending}>
      <div className="km-card-header"><div className="km-card-title-group"><h2 id="installed-title">{t.installed}</h2>{freshInventory&&<span className="km-count-badge">{freshInventory.length}</span>}</div>
        <div className="km-segmented" role="tablist" aria-label={t.installed}>{(['all',...kernelIDs] as const).map((id,i)=><button key={id} className={'km-segment-btn'+(filter===id?' is-active':'')} role="tab" aria-selected={filter===id} title={i===0?undefined:label(id as Kernel)} disabled={!all} onClick={()=>setFilter(id)}>{i===0?t.all:id==='fingerprint-chromium'?t.chromeShort:t.firefoxShort} <span>{i===0?freshInventory?.length??'—':counts[i-1]??'—'}</span></button>)}</div></div>
      {!inventoryAvailable&&<div className="km-empty-state km-empty-compact"><p>{k.inventoryUnavailable}</p></div>}
      {inventory.pending&&!all&&<p className="km-empty-state km-empty-compact">{k.inventoryLoading}</p>}
      {inventory.failed&&<p className="km-inline-alert" role="alert">{all?k.inventoryStale:k.inventoryError}</p>}
      {emptyInventory&&<div className="km-empty-state km-inventory-empty">
        <InventoryIcon/><p className="km-empty-title">{k.inventoryEmptyPrompt}</p>
        <div className="km-empty-actions"><button className="km-btn km-btn-primary km-btn-sm" onClick={focusDownload}>{t.downloadNow}</button><button className="km-btn km-btn-secondary km-btn-sm" disabled={typeof binding?.SelectLocalKernelExecutable!=='function'||!!localCheck?.checking} title={typeof binding?.SelectLocalKernelExecutable==='function'?k.chooseLocal:k.unavailableActions} onClick={()=>void chooseLocalKernel()}>{k.chooseLocal}</button></div>
      </div>}
      {!emptyInventory&&visible?.length===0&&!!freshInventory&&<p className="km-empty-state km-empty-compact">{k.inventoryEmpty}</p>}
      {!!visible?.length&&<ul className="km-list">{visible.map(row=><li className="km-row" key={rowKey(row)}><div className="km-row-main"><div className="km-row-info"><div className="km-row-headline"><strong className="km-row-name">{row.kernel?label(row.kernel):k.unknown} {row.tag||'—'}</strong><span className={'km-tag '+(row.state==='verified'?'km-tag-success':'km-tag-neutral')}>{k[row.state]}</span>{row.state==='verified'&&row.kernel&&row.sha256&&typeof binding?.RemovePreviewKernel==='function'&&<button type="button" className="km-btn km-btn-secondary km-btn-sm" disabled={occupied||maintenance.removing===rowKey(row)} title={k.removeTitle} onClick={()=>void removeKernel(row)}>{maintenance.removing===rowKey(row)?k.removeBusy:k.remove}</button>}</div>{row.payloadBytes!==undefined&&<div className="km-row-path">{updateText.size}: {(row.payloadBytes/1048576).toFixed(1)} MiB</div>}{row.sha256&&<div className="km-row-path">SHA-256: {row.sha256.slice(0,12)}…</div>}</div></div></li>)}</ul>}
      {footprint&&(footprint.measured>0||footprint.unknown>0)&&<p className="km-card-desc km-footprint" title={updateText.scope}>{updateText.footprint}: <strong>{footprint.measured?formatMiB(footprint.bytes):updateText.unavailable}</strong> · {footprint.measured} {updateText.measured}{footprint.unknown>0?' · '+footprint.unknown+' '+updateText.unmeasured:''}</p>}
      {maintenance.note&&!emptyInventory&&<p className="km-card-desc" role="status">{maintenance.note}</p>}
      {!emptyInventory&&all&&<KernelCachePanel binding={binding} rows={all} available={!inventory.pending&&!inventory.failed&&!occupied} t={t}/>}
      {!emptyInventory&&all&&<KernelCapabilitiesPanel binding={binding} rows={all} available={pageVisible&&!inventory.pending&&!inventory.failed&&!occupied} t={t}/>}
    </section>
    <div className="km-acquire-grid"><section className="km-card" aria-labelledby="download-title"><div className="km-card-header km-card-header-stack"><h2 id="download-title">{t.download}</h2><p className="km-card-desc">{t.description}</p></div>
      <div className="km-form-body"><div className="km-field-row">
        <div className="km-field km-field-engine"><label className="km-field-label" htmlFor="km-family-select">{t.family}</label><div className="km-select-wrap"><select ref={familyInput} className="km-select" id="km-family-select" value={m.family} onChange={e=>familyChange(e.target.value as Kernel)}>{kernelIDs.map(id=><option key={id} value={id}>{id==='fingerprint-chromium'?t.chromeShort:t.firefoxShort}</option>)}</select></div></div>
        <div className="km-field-action-align"><button className="km-btn km-btn-secondary" disabled={busy||noHost} aria-busy={busy} onClick={refresh}>{busy && <span className="km-btn-spinner" aria-hidden="true"/>}{t.query}</button></div>
      </div><div className="km-field-row"><div className="km-field km-field-version"><label className="km-field-label" htmlFor="km-version-select">{t.target}</label><div className={'km-select-wrap'+(!m.rows.length?' is-empty':'')}>
        <select id="km-version-select" className="km-select" value={m.selected} disabled={!m.rows.length||busy} onChange={e=>{setConfirmation(null);dispatch({type:'select',tag:e.target.value});}}><option value="" disabled>{m.rows.length?t.select:''}</option>{m.rows.map(v=><option value={v.tag} key={v.tag}>{v.tag} · {v.prerelease?t.pre:t.stable}{isVerified(freshInventory,v)?' · '+k.installedMatch:''}</option>)}</select>
        {!m.rows.length&&<span className="km-select-placeholder" aria-hidden="true">{hint}</span>}</div></div>
        <div className="km-field-action-align"><button className="km-btn km-btn-primary" disabled={!canInstall} onClick={begin}>{installLabel}</button></div></div>
        {confirmation&&<div className="km-confirm-bar" role="group" aria-label={k.preConfirm}><span className="km-confirm-text">{k.preConfirm} ({confirmation.tag})</span><button className="km-btn km-btn-secondary km-btn-sm" onClick={()=>setConfirmation(null)}>{k.cancelConfirmation}</button><button className="km-btn km-btn-primary km-btn-sm" disabled={!canInstall} onClick={confirm}>{k.confirm}</button></div>}
        {m.state==='ready'&&<p className="km-meta-hint" role="status">{m.rows.length ? t.count+': '+m.rows.length : t.none}</p>}
        {update&&<div className="km-meta-hint" role="status" data-kernel-update={update.kind}>
          {updateText[update.kind]} {update.tag}
          {update.kind==='available'&&update.tag!==m.selected&&<button className="km-btn km-btn-secondary km-btn-sm" onClick={()=>{setConfirmation(null);dispatch({type:'select',tag:update.tag});}}>{updateText.select}</button>}
        </div>}
        {noHost&&<p className="km-inline-alert" role="status">{t.host}</p>}{m.state==='error'&&<p className="km-inline-alert" role="alert">{t.failed}: {m.error}</p>}
      </div></section>
      <section className="km-card" aria-labelledby="local-title"><div className="km-card-header km-card-header-stack"><h2 id="local-title">{t.local}</h2><p className="km-card-desc">{t.localDesc}</p></div><div className="km-form-body"><div className="km-field"><label className="km-field-label" htmlFor="km-custom-path">{t.path}</label><input id="km-custom-path" className="km-input" placeholder={t.placeholder} value={localCheck?.fileName??''} readOnly {...(typeof binding?.SelectLocalKernelExecutable!=='function'?disabled:{})}/></div><div className="km-local-actions"><button className="km-btn km-btn-secondary" disabled={typeof binding?.SelectLocalKernelExecutable!=='function'||!!localCheck?.checking} title={typeof binding?.SelectLocalKernelExecutable==='function'?t.choose:k.unavailableActions} onClick={()=>void chooseLocalKernel()}>{t.choose}</button><button className="km-btn km-btn-primary" {...disabled}>{t.use}</button></div>{localCheck?.error&&<p className="km-inline-alert" role="alert">{localCheck.error}</p>}{localCheck?.fileName&&<p className="km-meta-hint" role="status">{localCheck.fileName} · {localCheck.format} · {localCheck.family} · SHA-256 {(localCheck.sha256??'').slice(0,12)}… — {localCheck.note}</p>}</div></section>
    </div>
    {(typeof binding?.CheckKernelUpdates==='function'||typeof binding?.ClearPreviewKernelCache==='function'||emptyInventory&&!!all)&&<section className="km-utility-bar" aria-label={k.checkUpdates}>
      <div className="km-utility-actions">
        {typeof binding?.CheckKernelUpdates==='function'&&<button className="km-btn km-btn-secondary km-btn-sm" disabled={occupied} title={k.checkUpdates} onClick={()=>void checkUpdates()}>{maintenance.updating?k.updateWorking:k.checkUpdates}</button>}
        {typeof binding?.ClearPreviewKernelCache==='function'&&<button className="km-btn km-btn-secondary km-btn-sm" disabled={occupied} title={k.clearCacheTitle} onClick={()=>void clearCache()}>{k.clearCache}</button>}
        {emptyInventory&&maintenance.note&&<span className="km-card-desc" role="status">{maintenance.note}</span>}
      </div>
      {emptyInventory&&all&&<KernelCachePanel binding={binding} rows={all} available={!inventory.pending&&!inventory.failed&&!occupied} t={t}/>}
      {emptyInventory&&all&&<KernelCapabilitiesPanel binding={binding} rows={all} available={pageVisible&&!inventory.pending&&!inventory.failed&&!occupied} t={t}/>}
    </section>}
  </section>;
}
