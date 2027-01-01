import {useCallback,useEffect,useRef,useState} from 'react';
import {errorMessage,type ProfileBinding,type Profile} from './data';
import {currentVerified,parseStage,parseVersionReceipt,readVersionInventory,rollbackGeneration,updateCandidates,type VersionInventory,type VersionGeneration,type Backup,type Stage,type VersionReceipt} from './versionData';
import {versionLabels} from './versionLabels';
type Mode='update'|'rollback';
type Outcome='published'|'durability'|'stageDurability'|'uncertain'|'stale';
type Props={binding:ProfileBinding;profile:Profile;locale:string;safe:boolean;onClose:()=>void;onBusy:(busy:boolean)=>void;onReconcile:()=>void};
export function VersionManager({binding,profile,locale,safe,onClose,onBusy,onReconcile}:Props){
  const t=versionLabels(locale);
  const [inventory,setInventory]=useState<VersionInventory|undefined>(),[loading,setLoading]=useState(false),[readError,setReadError]=useState(false);
  const [mode,setMode]=useState<Mode>('update'),[selection,setSelection]=useState(''),[backupID,setBackupID]=useState('');
  const [accept,setAccept]=useState(false),[acceptApply,setAcceptApply]=useState(false),[applyConsent,setApplyConsent]=useState(false);
  const [stage,setStage]=useState<Stage|undefined>(),[receipt,setReceipt]=useState<VersionReceipt|undefined>();
  const [outcome,setOutcome]=useState<Outcome|undefined>(),[busy,setBusy]=useState(false);
  const mounted=useRef(false),ticket=useRef(0),sending=useRef(false),dialog=useRef<HTMLDivElement>(null),closeButton=useRef<HTMLButtonElement>(null);
  const resetChoices=()=>{setSelection('');setBackupID('');setAccept(false);setAcceptApply(false);setApplyConsent(false)};
  const load=useCallback(async()=>{
    if(sending.current)return;
    const serial=++ticket.current;setInventory(undefined);setReadError(false);setLoading(true);resetChoices();
    try{const list=await readVersionInventory(binding,profile);if(mounted.current&&serial===ticket.current)setInventory(list);}
    catch{if(mounted.current&&serial===ticket.current)setReadError(true);}
    finally{if(mounted.current&&serial===ticket.current)setLoading(false);}
  },[binding,profile]);
  useEffect(()=>{mounted.current=true;closeButton.current?.focus();void load();return()=>{mounted.current=false;++ticket.current;}},[load]);
  const gens=inventory?.generations??[],verified=!!inventory&&currentVerified(profile,gens);
  const updates=updateCandidates(profile,gens),chosenUpdate=updates.find(x=>x.key===selection);
  const historical=inventory?.backups??[],chosenBackup=historical.find(b=>b.id===backupID);
  const chosenRollback=chosenBackup&&rollbackGeneration(profile,chosenBackup,gens);
  const selected=mode==='update'?chosenUpdate:chosenRollback;
  const needsAcceptance=!!selected&&selected.channel!=='stable';
  const blocked=!!outcome;
  const canMutate=safe&&verified&&!loading&&!busy&&!blocked&&!!selected;
  const allowPrimary=canMutate&&(!needsAcceptance||accept);
  const allowApply=canMutate&&mode==='rollback'&&!!stage&&!stage.durabilityUncertain&&stage.backup.id===backupID&&stage.targetRevision===profile.revision&&applyConsent&&(!needsAcceptance||acceptApply);
  const failure=(error:unknown):Outcome=>errorMessage(error)==='preview record revision is stale'?'stale':'uncertain';
  function changeMode(v:Mode){if(busy||stage||blocked)return;setMode(v);resetChoices();}
  const run=async(operation:'update'|'stage'|'apply')=>{
    if(sending.current||!selected||!safe||!verified||blocked)return;
    if(operation==='apply'){if(!allowApply||!stage||!chosenBackup)return;}
    else if(!allowPrimary||stage||operation==='update'&&mode!=='update'||operation==='stage'&&(mode!=='rollback'||!chosenBackup))return;
    sending.current=true;setBusy(true);onBusy(true);
    try{
      const choice=selected,permission=choice.channel!=='stable'&&(operation==='apply'?acceptApply:accept);
      if(operation==='stage'&&chosenBackup){
        const prepared=parseStage(await binding.StagePreviewProfileRollback!(profile.id,profile.revision,chosenBackup.id,choice.kernel,choice.sha256,permission),profile,chosenBackup);
        if(mounted.current){setStage(prepared);setApplyConsent(false);setAcceptApply(false);if(prepared.durabilityUncertain){setOutcome('stageDurability');onReconcile();}}
        return;
      }
      const result=operation==='update'
        ?await binding.UpdatePreviewProfileKernel!(profile.id,profile.revision,choice.kernel,choice.sha256,permission)
        :await binding.ApplyPreviewProfileRollback!(profile.id,profile.revision,chosenBackup!.id,stage!.id,choice.kernel,choice.sha256,permission);
      const published=parseVersionReceipt(result,profile,choice);
      if(mounted.current){setReceipt(published);setOutcome(published.state==='published'?'published':'durability');onReconcile();}
    }catch(e){if(mounted.current){setOutcome(failure(e));onReconcile();}}
    finally{sending.current=false;onBusy(false);if(mounted.current)setBusy(false);}
  };
  const channel=(g:VersionGeneration)=>t[g.channel];
  const short=(g:{sha256:string})=>g.sha256.slice(0,12);
  const describe=(b:Backup)=>b.version+' · '+(b.bytes/1048576).toFixed(1)+' MiB · '+b.createdAt.slice(0,16).replace('T',' ');
  const disabled=busy||loading||blocked||!!stage;
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-version-dialog" role="dialog" aria-modal="true" aria-labelledby="ob-version-title" ref={dialog}
    onKeyDown={e=>{
      if(e.key==='Escape'&&!sending.current){e.preventDefault();onClose();return;}
      if(e.key==='Tab'){
        const controls=Array.from(dialog.current?.querySelectorAll<HTMLElement>('input:not(:disabled),select:not(:disabled),button:not(:disabled)')??[]);
        const first=controls[0],last=controls.at(-1);
        if(e.shiftKey&&e.target===first&&last){e.preventDefault();last.focus();}else if(!e.shiftKey&&e.target===last&&first){e.preventDefault();first.focus();}
      }
    }}>
    <h2 id="ob-version-title">{t.title} · {profile.name}</h2><p className="ob-rec-draft-notice">{t.scope}</p>
    <div className="ob-version-summary"><strong>{t.current}</strong> {profile.version} · {profile.kernelDigest?.slice(0,12)} · {t.revision} {profile.revision}
      <button className="ob-rec-btn" disabled={disabled} onClick={()=>void load()}>{t.refresh}</button></div>
    {!safe&&!outcome&&<p role="alert" className="ob-rec-error">{t.unsafe}</p>}
    {loading&&<p role="status" className="ob-rec-notice">{t.loading}</p>}{readError&&<p role="alert" className="ob-rec-error">{t.readError}</p>}
    {inventory&&!verified&&<p role="alert" className="ob-rec-error">{t.missingCurrent}</p>}
    {inventory&&inventory.unrecognized>0&&<p className="ob-rec-notice">{t.unrecognized}: {inventory.unrecognized}</p>}
    <div className="ob-version-tabs" role="tablist" aria-label={t.title}>
      <button type="button" className="ob-rec-btn" role="tab" aria-selected={mode==='update'} disabled={disabled} onClick={()=>changeMode('update')}>{t.update}</button>
      <button type="button" className="ob-rec-btn" role="tab" aria-selected={mode==='rollback'} disabled={disabled} onClick={()=>changeMode('rollback')}>{t.rollback}</button>
    </div>
    {mode==='update'?<div className="ob-version-fields">
      <label htmlFor="ob-version-select">{t.chooseUpdate}</label><select id="ob-version-select" disabled={disabled||!updates.length} value={selection} onChange={e=>{setSelection(e.target.value);setAccept(false);}}>
        <option value="" disabled>{t.select}</option>{updates.map(g=><option key={g.key} value={g.key}>{g.tag} · {channel(g)} · {short(g)}</option>)}</select>
      {inventory&&verified&&!updates.length&&<p role="status">{t.noUpdate}</p>}
      {needsAcceptance&&<label className="ob-version-check"><input type="checkbox" id="ob-version-beta" checked={accept} disabled={disabled} onChange={e=>setAccept(e.target.checked)}/>{t.prereleaseConsent}</label>}
      <button className="ob-rec-btn ob-rec-primary" disabled={!allowPrimary} onClick={()=>void run('update')}>{t.confirmUpdate}</button>
    </div>:<div className="ob-version-fields">
      <label htmlFor="ob-backup-select">{t.chooseBackup}</label><select id="ob-backup-select" value={backupID} disabled={disabled||!historical.length} onChange={e=>{setBackupID(e.target.value);setAccept(false);setAcceptApply(false);setApplyConsent(false);}}>
        <option value="" disabled>{t.select}</option>{historical.map(b=>{const g=rollbackGeneration(profile,b,gens);return <option key={b.id} value={b.id} disabled={!g}>{describe(b)} · {g?channel(g):t.notUsable}</option>;})}</select>
      {inventory&&verified&&!historical.some(b=>rollbackGeneration(profile,b,gens))&&<p role="status">{t.noBackup}</p>}
      {!stage&&needsAcceptance&&<label className="ob-version-check"><input type="checkbox" id="ob-stage-beta" checked={accept} disabled={disabled} onChange={e=>setAccept(e.target.checked)}/>{t.prereleaseConsent}</label>}
      {!stage&&<button className="ob-rec-btn ob-rec-primary" disabled={!allowPrimary} onClick={()=>void run('stage')}>{t.stage}</button>}
      {stage&&!stage.durabilityUncertain&&<>
        <p role="status" className="ob-rec-notice">{t.stageReady} ({stage.backup.version})</p>
        <label className="ob-version-check"><input type="checkbox" id="ob-apply-consent" checked={applyConsent} disabled={busy||blocked} onChange={e=>setApplyConsent(e.target.checked)}/>{t.applyConsent}</label>
        {needsAcceptance&&<label className="ob-version-check"><input type="checkbox" id="ob-apply-beta" checked={acceptApply} disabled={busy||blocked} onChange={e=>setAcceptApply(e.target.checked)}/>{t.prereleaseConsent}</label>}
        <button className="ob-rec-btn ob-rec-primary" disabled={!allowApply} onClick={()=>void run('apply')}>{t.apply}</button>
      </>}
    </div>}
    {outcome&&<div className={outcome==='published'?'ob-rec-notice':'ob-rec-error'} role={outcome==='published'?'status':'alert'}>{t[outcome]}
      {receipt&&<p>{t.result}: {receipt.after.version} · {t.backup}: {describe(receipt.backup)}</p>}</div>}
    {busy&&<p role="status" className="ob-rec-notice">{t.busy}</p>}
    <div className="ob-rec-draft-actions"><button type="button" ref={closeButton} className="ob-rec-btn" disabled={busy} onClick={onClose}>{t.close}</button></div>
  </div></div>;
}
