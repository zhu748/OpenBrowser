import {useEffect,useRef,useState,FormEvent} from 'react';
import {decodeList,type ExtensionRecord} from '../extensions/data';
import {classifyExtensionAssignError,decodeExtensionIDs,type ExtensionAssignBinding,type ExtensionAssignLabels} from './extensionAssign';
import type {Profile,ProfileBinding} from './data';

// Extension assignment for one Chromium profile. Every row is a committed
// package of the local extension library; the backend loads the chosen ones
// through the kernel after it starts and reports what the kernel accepted.
export function ExtensionsDialog({binding,row,t,safe,busy,onClose,onSaved}:{binding:ProfileBinding&ExtensionAssignBinding;row:Profile;t:ExtensionAssignLabels;safe:boolean;busy:boolean;onClose:()=>void;onSaved:()=>Promise<void>}){
  const initial=decodeExtensionIDs(row.extensionIds)??[];
  const [items,setItems]=useState<ExtensionRecord[]|null>(null),[failed,setFailed]=useState(false),[selected,setSelected]=useState<string[]>(initial),[pending,setPending]=useState(false),[error,setError]=useState<string|null>(null);
  const dialog=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    let alive=true;
    (async()=>{
      try{const list=decodeList(await binding.ListPreviewExtensions!());if(alive){setItems(list);setFailed(list===null);}}
      catch{if(alive)setFailed(true);}
    })();
    dialog.current?.focus();
    return()=>{alive=false;};
  },[]);
  const toggle=(id:string,checked:boolean)=>setSelected(s=>checked?[...s.filter(x=>x!==id),id]:s.filter(x=>x!==id));
  const sorted=()=>[...selected].sort();
  const changed=JSON.stringify(sorted())!==JSON.stringify([...initial].sort());
  const submit=async(e:FormEvent)=>{
    e.preventDefault();
    if(pending||!safe||!changed)return;
    setPending(true);setError(null);
    try{await binding.SetPreviewProfileExtensions!(row.id,row.revision,sorted());await onSaved();onClose();}
    catch(err){setError(classifyExtensionAssignError(err,t));}
    finally{setPending(false);}
  };
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-tabs-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="ob-rec-extensions-title" tabIndex={-1} onKeyDown={e=>{
    if(e.key==='Escape'&&!pending){e.preventDefault();onClose();}
  }}>
    <h2 id="ob-rec-extensions-title">{t.title} · {row.name}</h2>
    <p className="ob-rec-muted">{t.scope}</p>
    {failed&&<p role="alert">{t.failed}</p>}
    {items&&items.length===0&&<p>{t.empty}</p>}
    {items&&items.length>0&&<form onSubmit={submit}><fieldset className="ob-rec-extensions-list" disabled={pending||!safe||busy}>
      <legend>{t.chromiumOnly}</legend>
      {items.map(item=><label key={item.id} className="ob-rec-extension-row">
        <input type="checkbox" checked={selected.includes(item.id)} onChange={e=>toggle(item.id,e.target.checked)}/>
        <span>{item.metadata.name||item.id.slice(0,12)} <small>{item.metadata.version}</small></span>
      </label>)}
      {!items.some(i=>selected.includes(i.id))&&initial.length>0&&<p className="ob-rec-muted">{t.notFound}</p>}
    </fieldset>
    <div className="ob-rec-draft-actions">
      <button type="button" className="ob-rec-btn" disabled={pending} onClick={onClose}>{t.cancel}</button>
      <button type="submit" className="ob-rec-btn ob-rec-btn-primary" disabled={pending||!safe||busy||!changed}>{pending?t.working:t.save}</button>
    </div></form>}
    {error&&<p role="alert">{error}</p>}
  </div></div>;
}
