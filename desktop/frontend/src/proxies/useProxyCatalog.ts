import {useCallback,useEffect,useRef,useState} from 'react';
import {canWrite,normalizeDraft,parseProxyList,parseProxyResult,sameDraft,type ProxyBinding,type ProxyDraft,type ProxyOutcome,type ProxyRecord} from './data';
type Model={binding:ProxyBinding|undefined;phase:'loading'|'ready'|'error'|'unavailable';rows?:ProxyRecord[];saving:boolean;outcome?:ProxyOutcome};
const initial=(binding:ProxyBinding|undefined):Model=>({binding,phase:typeof binding?.ListPreviewProxies==='function'?'loading':'unavailable',saving:false});
export function useProxyCatalog(binding:ProxyBinding|undefined,onBusy?:(busy:boolean)=>void){
  const [model,setModel]=useState<Model>(()=>initial(binding)),current=useRef(model),mounted=useRef(false),ticket=useRef(0),sending=useRef(false),busyCallback=useRef(onBusy);
  busyCallback.current=onBusy;
  const flightRef=useRef<{binding:ProxyBinding;promise:Promise<ProxyRecord[]>}|null>(null);
  const publish=useCallback((state:Model)=>{current.current=state;if(mounted.current)setModel(state);},[]);
  const refresh=useCallback(async(afterSave=false)=>{
    if(!mounted.current||!binding||typeof binding.ListPreviewProxies!=='function'||sending.current&&!afterSave)return;
    const seq=++ticket.current,before=current.current;
    publish({...before,phase:'loading'});
    let f=flightRef.current;
    if(f?.binding!==binding||afterSave){f={binding,promise:Promise.resolve().then(async()=>parseProxyList(await binding.ListPreviewProxies()))};flightRef.current=f;}
    try{const rows=await f.promise;if(mounted.current&&seq===ticket.current)publish({...current.current,rows,phase:'ready'});}
    catch{if(mounted.current&&seq===ticket.current)publish({...current.current,phase:'error'});}
    finally{if(flightRef.current===f)flightRef.current=null;}
  },[binding,publish]);
  useEffect(()=>{mounted.current=true;sending.current=false;publish(initial(binding));void refresh();return()=>{mounted.current=false;++ticket.current;};},[binding,publish,refresh]);
  const save=useCallback(async(draft:ProxyDraft,prior?:ProxyRecord):Promise<ProxyOutcome|undefined>=>{
    const before=current.current,canonical=normalizeDraft(draft);
    if(!canonical||!sameDraft(canonical,draft))return;
    if(!binding||!canWrite(binding,prior)||sending.current||before.binding!==binding||before.phase!=='ready'||prior&&sameDraft(prior,draft))return;
    if(prior&&(!before.rows?.some(r=>r.id===prior.id&&r.revision===prior.revision)||prior.authenticated&&(prior.host!==draft.host||prior.protocol!==draft.protocol||prior.port!==draft.port)))return;
    sending.current=true;const seq=++ticket.current;publish({...before,saving:true,outcome:undefined});busyCallback.current?.(true);
    let outcome:ProxyOutcome;
    try{
      const raw=prior?await binding.UpdatePreviewProxy!(prior.id,prior.revision,draft.name,draft.protocol,draft.host,draft.port,draft.remark)
        :await binding.CreatePreviewProxy!(draft.name,draft.protocol,draft.host,draft.port,draft.remark);
      outcome=parseProxyResult(raw,draft,prior);
    }catch{outcome='uncertain';}
    try{
      if(!mounted.current||seq!==ticket.current)return;
      publish({...current.current,outcome});
      // Reads after an operation reconcile the metadata; do not retry writes.
      await refresh(true);return outcome;
    }finally{sending.current=false;if(mounted.current)publish({...current.current,saving:false});busyCallback.current?.(false);}
  },[binding,publish,refresh]);
  const view=model.binding===binding?model:initial(binding);
  return {...view,refresh,save};
}
