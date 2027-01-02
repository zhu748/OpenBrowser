import {useEffect,useRef,useState,FormEvent} from 'react';
import {canBatchCreate,parseBatchResult,type BatchCreateBinding,type BatchCreateLabels} from './batchCreate';
import {listVerifiedGenerations,type Generation} from './mutation';
import type {ProfileBinding} from './data';

// Batch creation of profiles: one prefix, a count, one verified kernel
// release and a group. Every environment gets its own identity from the
// backend; the dialog only reports what the backend committed.
export function BatchCreateDialog({binding,groupId,groups,t,safe,busy,onClose,onDone}:{binding:ProfileBinding&BatchCreateBinding;groupId:string;groups:{id:string;name:string}[];t:BatchCreateLabels;safe:boolean;busy:boolean;onClose:()=>void;onDone:()=>Promise<void>}){
  const [generations,setGenerations]=useState<Generation[]|null>(null),[generationKey,setGenerationKey]=useState(''),[prefix,setPrefix]=useState(''),[count,setCount]=useState('5'),[group,setGroup]=useState(groupId),[pending,setPending]=useState(false),[error,setError]=useState<string|null>(null),[note,setNote]=useState<string|null>(null);
  const dialog=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    let alive=true;
    (async()=>{try{const rows=await listVerifiedGenerations(binding);if(alive)setGenerations(rows);}catch{if(alive)setGenerations([]);}})();
    dialog.current?.focus();
    return()=>{alive=false;};
  },[]);
  const generation=generations?.find(g=>g.key===generationKey);
  const n=Number(count);
  const valid=prefix.trim().length>0&&[...prefix.trim()].length<=80&&Number.isInteger(n)&&n>=1&&n<=100&&!!generation&&generation.state==='verified';
  const submit=async(e:FormEvent)=>{
    e.preventDefault();
    if(pending||!safe||!valid||!generation)return;
    setPending(true);setError(null);setNote(null);
    try{
      const result=parseBatchResult(await binding.CreatePreviewProfilesBatch!({prefix:prefix.trim(),count:n,groupId:group,family:generation.kernel==='fingerprint-chromium'?'chromium':'firefox',version:generation.tag,digest:generation.sha256}));
      if(!result)throw Error('invalid batch result');
      await onDone();
      setNote(result.notCreated>0?t.partial(result.created,result.notCreated):t.created(result.created));
      if(result.notCreated===0){onClose();return;}
    }catch{setError(t.failed);}
    finally{setPending(false);}
  };
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-tabs-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="ob-rec-batch-title" tabIndex={-1} onKeyDown={e=>{
    if(e.key==='Escape'&&!pending){e.preventDefault();onClose();}
  }}>
    <h2 id="ob-rec-batch-title">{t.title}</h2>
    <p className="ob-rec-muted">{t.scope}</p>
    <form onSubmit={submit} className="ob-rec-batch-form">
      <label>{t.prefix}<input value={prefix} maxLength={80} disabled={pending} onChange={e=>setPrefix(e.target.value)} autoFocus/></label>
      <small className="ob-rec-muted">{t.nameHint}</small>
      <label>{t.count}<input type="number" min={1} max={100} value={count} disabled={pending} onChange={e=>setCount(e.target.value)}/></label>
      <label>{t.kernel}<select value={generationKey} disabled={pending} onChange={e=>setGenerationKey(e.target.value)}>
        <option value="" disabled>{t.chooseKernel}</option>
        {generations?.map(g=><option key={g.key} value={g.key}>{g.kernel==='fingerprint-chromium'?'Fingerprint Chromium':'Camoucat'} {g.tag} · {g.sha256.slice(0,12)}</option>)}
      </select></label>
      {generations&&generations.length===0&&<p role="status">{t.noKernel}</p>}
      <label>{t.group}<select value={group} disabled={pending} onChange={e=>setGroup(e.target.value)}>
        <option value="">{t.group}</option>
        {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select></label>
      {error&&<p role="alert">{error}</p>}
      {note&&<p role="status">{note}</p>}
      <div className="ob-rec-draft-actions">
        <button type="button" className="ob-rec-btn" disabled={pending} onClick={onClose}>{t.cancel}</button>
        <button type="submit" className="ob-rec-btn ob-rec-btn-primary" disabled={pending||!safe||busy||!valid}>{pending?t.working:t.create}</button>
      </div>
    </form>
  </div></div>;
}
