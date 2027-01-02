import {useEffect,useRef,useState,type FormEvent} from 'react';
import {canBatchCreate,parseBatchResult,type BatchCreateBinding,type BatchCreateLabels} from './batchCreate';
import {decodeList,type ExtensionRecord} from '../extensions/data';
import {listVerifiedGenerations,type Generation} from './mutation';
import type {ProfileBinding} from './data';

// Batch creation of profiles: one prefix, a count, one verified kernel
// release, group, optional proxy, optional Chromium extensions and blank-page
// preference. Every environment gets its own identity from the backend.
export function BatchCreateDialog({binding,groupId,groups,t,safe,busy,onClose,onDone}:{binding:ProfileBinding&BatchCreateBinding;groupId:string;groups:{id:string;name:string}[];t:BatchCreateLabels;safe:boolean;busy:boolean;onClose:()=>void;onDone:()=>Promise<void>}){
  const [generations,setGenerations]=useState<Generation[]|null>(null),[loadFailed,setLoadFailed]=useState(false),[proxies,setProxies]=useState<{id:string;name:string}[]>([]),[extensions,setExtensions]=useState<ExtensionRecord[]>([]);
  const [generationKey,setGenerationKey]=useState(''),[prefix,setPrefix]=useState(''),[count,setCount]=useState('5'),[group,setGroup]=useState(groupId),[proxyId,setProxyId]=useState(''),[extIds,setExtIds]=useState<string[]>([]),[openBlankPage,setOpenBlankPage]=useState(false);
  const [pending,setPending]=useState(false),[error,setError]=useState<string|null>(null),[note,setNote]=useState<string|null>(null);
  const dialog=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    let alive=true;
    (async()=>{
      try{
        const [rows,plist,elist]=await Promise.all([
          listVerifiedGenerations(binding),
          binding.ListPreviewProxies?binding.ListPreviewProxies().catch(()=>[]):Promise.resolve([]),
          binding.ListPreviewExtensions?binding.ListPreviewExtensions().catch(()=>[]):Promise.resolve([])
        ]);
        if(!alive)return;
        setGenerations(rows);
        setLoadFailed(false);
        setProxies(Array.isArray(plist)?plist.flatMap(p=>p&&typeof p==='object'&&typeof (p as {id?:unknown}).id==='string'&&typeof (p as {name?:unknown}).name==='string'?[{id:(p as {id:string}).id,name:(p as {name:string}).name}]:[]):[]);
        setExtensions(decodeList(elist)??[]);
      }catch{
        if(alive){setGenerations([]);setLoadFailed(true);}
      }
    })();
    dialog.current?.focus();
    return()=>{alive=false;};
  },[]);
  const generation=generations?.find(g=>g.key===generationKey);
  const isChromium=generation?.kernel==='fingerprint-chromium';
  const n=Number(count);
  const trimmed=prefix.trim();
  const valid=canBatchCreate(binding)&&trimmed.length>0&&[...trimmed].length<=80&&Number.isInteger(n)&&n>=1&&n<=100&&!!generation&&generation.state==='verified';
  const toggleExt=(id:string,checked:boolean)=>setExtIds(s=>checked?[...s.filter(x=>x!==id),id]:s.filter(x=>x!==id));
  const submit=async(e:FormEvent)=>{
    e.preventDefault();
    if(pending||!safe||!valid||!generation||!canBatchCreate(binding))return;
    setPending(true);setError(null);setNote(null);
    try{
      const payload:{prefix:string;count:number;groupId:string;family:'chromium'|'firefox';version:string;digest:string;proxyId?:string;extensionIds?:string[];openBlankPage?:boolean}={
        prefix:trimmed,count:n,groupId:group,family:isChromium?'chromium':'firefox',version:generation.tag,digest:generation.sha256
      };
      if(proxyId)payload.proxyId=proxyId;
      if(isChromium&&extIds.length>0)payload.extensionIds=[...extIds].sort();
      if(openBlankPage)payload.openBlankPage=true;
      const result=parseBatchResult(await binding.CreatePreviewProfilesBatch!(payload));
      if(!result)throw Error('invalid batch result');
      await onDone();
      if(result.durabilityUncertain){setError(t.durability);return;}
      setNote(result.notCreated>0?t.partial(result.created,result.notCreated):t.created(result.created));
      if(result.notCreated===0){onClose();return;}
    }catch{setError(t.failed);}
    finally{setPending(false);}
  };
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-tabs-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="ob-rec-batch-title" tabIndex={-1} onKeyDown={e=>{
    if(e.key==='Escape'&&!pending){e.preventDefault();onClose();}
  }}>
    <h2 id="ob-rec-batch-title">{t.title}</h2>
    <p className="ob-rec-draft-notice">{t.scope}</p>
    <form onSubmit={submit} className="ob-rec-batch-form">
      <label>{t.prefix}<input value={prefix} maxLength={80} disabled={pending} onChange={e=>setPrefix(e.target.value)} autoFocus/></label>
      <small className="ob-rec-muted">{t.nameHint}</small>
      <label>{t.count}<input type="number" min={1} max={100} value={count} disabled={pending} onChange={e=>setCount(e.target.value)}/></label>
      <label>{t.kernel}<select value={generationKey} disabled={pending} onChange={e=>{setGenerationKey(e.target.value);setExtIds([]);}}>
        <option value="" disabled>{t.chooseKernel}</option>
        {generations?.map(g=><option key={g.key} value={g.key}>{g.kernel==='fingerprint-chromium'?'Fingerprint Chromium':'Camoucat'} {g.tag} · {g.sha256.slice(0,12)}</option>)}
      </select></label>
      {loadFailed&&<p role="alert">{t.loadFailed}</p>}
      {!loadFailed&&generations&&generations.length===0&&<p role="status">{t.noKernel}</p>}
      <label>{t.group}<select value={group} disabled={pending} onChange={e=>setGroup(e.target.value)}>
        <option value="">{t.group}</option>
        {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select></label>
      {proxies.length>0&&<label>{t.proxy}<select value={proxyId} disabled={pending} onChange={e=>setProxyId(e.target.value)}>
        <option value="">{t.proxyDirect}</option>
        {proxies.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>}
      {isChromium&&extensions.length>0&&<fieldset className="ob-rec-extensions-list ob-rec-batch-extensions" disabled={pending}>
        <legend>{t.extensions}</legend>
        {extensions.map(item=><label key={item.id} className="ob-rec-extension-row">
          <input type="checkbox" checked={extIds.includes(item.id)} onChange={e=>toggleExt(item.id,e.target.checked)}/>
          <span>{item.metadata.name||item.id.slice(0,12)} <small>{item.metadata.version}</small></span>
        </label>)}
      </fieldset>}
      <label className="ob-rec-extension-row"><input type="checkbox" checked={openBlankPage} disabled={pending} onChange={e=>setOpenBlankPage(e.target.checked)}/><span>{t.openBlankPage}</span></label>
      {error&&<p role="alert">{error}</p>}
      {note&&<p role="status">{note}</p>}
      <div className="ob-rec-draft-actions">
        <button type="button" className="ob-rec-btn" disabled={pending} onClick={onClose}>{t.cancel}</button>
        <button type="submit" className="ob-rec-btn ob-rec-primary" disabled={pending||!safe||busy||!valid}>{pending?t.working:t.create}</button>
      </div>
    </form>
  </div></div>;
}
