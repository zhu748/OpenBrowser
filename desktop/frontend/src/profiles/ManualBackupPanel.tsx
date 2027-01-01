import {useCallback,useEffect,useRef,useState} from 'react';
import {isActiveProfile,type Profile,type ProfileBinding,type Snapshot} from './data';
import {sameObservedProfile} from './favorite';
import {backupLabels} from './backupLabels';
import {canVerifyBackup,confirmedBackupObservation,manualBackupError,parseManualBackupReceipt,parseManualVerification,readBackupHistory,supportsBackupHistory,type BackupHistory,type ManualBackupOutcome} from './manualBackup';
import type {Backup} from './versionData';
type Props={binding:ProfileBinding;profile:Profile;locale:string;safe:boolean;onBusy:(busy:boolean)=>void;onBlock:()=>void;onReconcile:()=>Promise<Snapshot|undefined>};
const describes=(b:Backup)=>b.version+' · '+(b.bytes/1048576).toFixed(1)+' MiB · '+b.createdAt;
export function ManualBackupPanel({binding,profile,locale,safe,onBusy,onBlock,onReconcile}:Props){
  const t=backupLabels(locale);
  const [history,setHistory]=useState<BackupHistory>(),[loading,setLoading]=useState(false),[readError,setReadError]=useState(false);
  const [selectedID,setSelectedID]=useState(''),[consent,setConsent]=useState(false),[running,setRunning]=useState<'create'|'verify'>();
  const [outcome,setOutcome]=useState<ManualBackupOutcome>(),[receipt,setReceipt]=useState<Backup>(),[reconcileFailed,setReconcileFailed]=useState(false);
  const mounted=useRef(false),ticket=useRef(0),sending=useRef(false),flight=useRef<Promise<BackupHistory>|undefined>(undefined);
  const callbacks=useRef({onBusy,onBlock,onReconcile});callbacks.current={onBusy,onBlock,onReconcile};
  const supported=supportsBackupHistory(binding,profile),createSupported=supported&&isActiveProfile(binding,profile)&&typeof binding.CreatePreviewProfileBackup==='function',verifySupported=supported&&typeof binding.VerifyPreviewProfileBackup==='function';
  const blocked=!!outcome&&outcome!=='created'&&outcome!=='verified';
  const load=useCallback(async()=>{
    if(sending.current||!supportsBackupHistory(binding,profile))return;
    const n=++ticket.current;setHistory(undefined);setReadError(false);setLoading(true);setSelectedID('');setConsent(false);setOutcome(undefined);setReceipt(undefined);setReconcileFailed(false);
    // StrictMode mount replay shares the same read. Explicit later reads do
    // not reuse observations after completion.
    const query=flight.current??readBackupHistory(binding,profile);flight.current=query;
    try{const value=await query;if(mounted.current&&n===ticket.current)setHistory(value);}
    catch{if(mounted.current&&n===ticket.current)setReadError(true);}
    finally{if(flight.current===query)flight.current=undefined;if(mounted.current&&n===ticket.current)setLoading(false);}
  },[binding,profile]);
  useEffect(()=>{
    mounted.current=true;void load();
    return()=>{mounted.current=false;++ticket.current;if(sending.current){sending.current=false;callbacks.current.onBusy(false);}};
  },[load]);
  const selected=history?.backups.find(b=>b.id===selectedID);
  const ready=safe&&!!history&&!loading&&!running&&!blocked&&!sending.current;
  const allowCreate=ready&&createSupported&&consent,allowVerify=ready&&verifySupported&&!!selected&&canVerifyBackup(profile,selected);
  async function run(operation:'create'|'verify'){
    if(sending.current||!history||!safe||operation==='create'&&!allowCreate||operation==='verify'&&(!selected||!allowVerify))return;
    const n=++ticket.current,before=history,choice=selected;
    sending.current=true;setRunning(operation);setConsent(false);setOutcome(undefined);setReceipt(undefined);setReconcileFailed(false);callbacks.current.onBusy(true);
    let result:Backup|undefined,next:ManualBackupOutcome='uncertain',fresh:BackupHistory|undefined,snapshot:Snapshot|undefined;
    try{
      if(operation==='create'){
        const r=parseManualBackupReceipt(await binding.CreatePreviewProfileBackup!(profile.id,profile.revision),profile,before);
        result=r.backup;next=r.durabilityUncertain?'durability':'created';
      } else {
        result=parseManualVerification(await binding.VerifyPreviewProfileBackup!(profile.id,choice!.id),profile,choice!);
        next='verified';
      }
    }catch(e){next=manualBackupError(e,operation);}
    try{
      if(!mounted.current||n!==ticket.current)return;
      // A response, including a missing receipt or durability warning, is
      // never sufficient to infer success from a newly appearing backup.
      // Keep the global navigation lock until both authoritative reads settle.
      const [profileRead,historyRead]=await Promise.allSettled([Promise.resolve().then(()=>callbacks.current.onReconcile()),readBackupHistory(binding,profile)]);
      if(!mounted.current||n!==ticket.current)return;
      snapshot=profileRead.status==='fulfilled'?profileRead.value:undefined;
      fresh=historyRead.status==='fulfilled'?historyRead.value:undefined;
      const current=snapshot?.profiles.find(p=>p.id===profile.id),profileMatches=!!current&&sameObservedProfile(current,profile);
      const matched=!!result&&confirmedBackupObservation(profile,result,fresh,snapshot);
      if((next==='created'||next==='verified')&&!matched)next='uncertain';
      setHistory(fresh);setReadError(!fresh);setSelectedID(result&&fresh?.backups.some(row=>row.id===result!.id)?result.id:'');
      setReconcileFailed(!profileMatches||!fresh||!!result&&!matched);
      // Exact accepted receipts can be shown even for known uncertain
      // durability, but malformed or absent response data are never shown.
      setReceipt(result);setOutcome(next);
      if(next!=='created'&&next!=='verified')callbacks.current.onBlock();
    }finally{
      if(n===ticket.current&&sending.current){sending.current=false;callbacks.current.onBusy(false);if(mounted.current)setRunning(undefined);}
    }
  }
  const details=(b:Backup)=><dl className="ob-backup-details"><dt>{t.id}</dt><dd>{b.id}</dd><dt>{t.revision}</dt><dd>{b.revision}</dd><dt>{t.createdAt}</dt><dd>{b.createdAt}</dd><dt>{t.size}</dt><dd>{b.bytes} B</dd><dt>{t.digest}</dt><dd>{b.kernelDigest}</dd></dl>;
  return <div className="ob-version-fields ob-manual-backups">
    {!safe&&!running&&(!outcome||outcome==='created'||outcome==='verified')&&<p role="alert" className="ob-rec-error">{t.unsafe}</p>}
    {((profile.archived!==true&&!createSupported)||!verifySupported)&&<p role="status">{t.unavailable}</p>}
    <div className="ob-backup-controls"><strong>{t.inventory}</strong><button className="ob-rec-btn" disabled={!supported||loading||!!running||blocked} onClick={()=>void load()}>{t.refresh}</button></div>
    {loading&&<p role="status" className="ob-rec-notice">{t.loading}</p>}{readError&&<p role="alert" className="ob-rec-error">{t.readError}</p>}
    {history&&<>{history.unrecognized>0&&<p className="ob-rec-notice">{t.unknown}: {history.unrecognized}</p>}
      {history.backups.length===0?<p role="status">{t.empty}</p>:<><label htmlFor="ob-manual-backup-select">{t.choose}</label>
        <select id="ob-manual-backup-select" value={selectedID} disabled={loading||!!running||blocked} onChange={e=>{setSelectedID(e.target.value);setOutcome(undefined);setReceipt(undefined);setReconcileFailed(false);}}>
          <option value="" disabled>{t.select}</option>{history.backups.map(b=><option key={b.id} value={b.id}>{describes(b)} · {t.revision} {b.revision} · {b.id}{canVerifyBackup(profile,b)?'':' · '+t.future}</option>)}
        </select>
        {selected&&details(selected)}
      </>}
    </>}
    <button type="button" className="ob-rec-btn" disabled={!allowVerify} onClick={()=>void run('verify')}>{t.verify}</button>
    {profile.archived!==true&&<><label className="ob-version-check"><input type="checkbox" id="ob-manual-backup-consent" disabled={!ready||!createSupported} checked={consent} onChange={e=>setConsent(e.target.checked)}/>{t.consent}</label>
    <button type="button" className="ob-rec-btn ob-rec-primary" disabled={!allowCreate} onClick={()=>void run('create')}>{t.create}</button></>}
    {outcome&&<div role={outcome==='created'||outcome==='verified'?'status':'alert'} className={outcome==='created'||outcome==='verified'?'ob-rec-notice':'ob-rec-error'}>{t[outcome]}
      {receipt&&<><p>{t.receipt}: {receipt.version}</p>{details(receipt)}</>}
      {reconcileFailed&&<p>{t.reconcileFailed}</p>}</div>}
    {running&&<p role="status" className="ob-rec-notice">{running==='create'?t.creating:t.verifying}</p>}
  </div>;
}
