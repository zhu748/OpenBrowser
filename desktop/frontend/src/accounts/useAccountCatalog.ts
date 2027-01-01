import {useEffect,useRef,useState} from 'react';
import {canWrite,matchesRead,parseAccountList,parseAccountResult,safeDraft,sameDraft,type AccountBinding,type AccountDraft,type AccountOutcome,type AccountRecord,type MutationReceipt} from './data';
type Model={binding?:AccountBinding;phase:'loading'|'ready'|'error'|'unavailable';rows?:AccountRecord[];saving:boolean;outcome?:AccountOutcome};
type Session={binding:AccountBinding|undefined;readSeq:number;pending:boolean};
const initial=(binding:AccountBinding|undefined):Model=>({binding,phase:typeof binding?.ListPreviewAccounts==='function'?'loading':'unavailable',saving:false});
export function useAccountCatalog(binding:AccountBinding|undefined,onBusy?:(busy:boolean)=>void){
  const [model,setModel]=useState<Model>(()=>initial(binding)),current=useRef(model),active=useRef<Session|null>(null),busyCallback=useRef(onBusy);
  const flight=useRef<{binding:AccountBinding;promise:Promise<AccountRecord[]>}|null>(null);busyCallback.current=onBusy;
  function publish(s:Session,next:Model){if(active.current===s){current.current=next;setModel(next)}}
  async function read(s:Session,afterWrite=false):Promise<AccountRecord[]|undefined>{
    const b=s.binding;if(active.current!==s||!b||typeof b.ListPreviewAccounts!=='function'||s.pending&&!afterWrite)return;
    const seq=++s.readSeq;publish(s,{...current.current,phase:'loading'});
    let f=flight.current;if(!f||f.binding!==b||afterWrite){f={binding:b,promise:Promise.resolve().then(async()=>parseAccountList(await b.ListPreviewAccounts()))};flight.current=f}
    try{const rows=await f.promise;if(active.current===s&&seq===s.readSeq){publish(s,{...current.current,phase:'ready',rows});return rows}}
    catch{if(active.current===s&&seq===s.readSeq)publish(s,{...current.current,phase:'error'})}
    finally{if(flight.current===f)flight.current=null}
  }
  useEffect(()=>{
    const s:Session={binding,readSeq:0,pending:false};active.current=s;publish(s,initial(binding));void read(s);
    return ()=>{if(active.current===s){active.current=null;s.readSeq++;if(s.pending){s.pending=false;busyCallback.current?.(false)}}};
  },[binding]);
  async function save(draft:AccountDraft,prior?:AccountRecord):Promise<{outcome:AccountOutcome;readConfirmed:boolean;canCreateMore:boolean}|undefined>{
    const s=active.current,b=s?.binding,before=current.current;const checked=safeDraft(draft);
    if(!s||!b||b!==binding||before.binding!==binding||s.pending||before.phase!=='ready'||!before.rows||!checked||!sameDraft(checked,draft)||!canWrite(b,prior))return;
    if(!prior&&before.rows.length>=5000)return;
    if(prior&&(!before.rows.some(r=>r.id===prior.id&&r.revision===prior.revision&&r.createdAt===prior.createdAt&&sameDraft(r,prior))||sameDraft(prior,draft)))return;
    s.pending=true;publish(s,{...before,saving:true,outcome:undefined});busyCallback.current?.(true);
    let receipt:MutationReceipt|undefined,outcome:AccountOutcome='uncertain';
    try{
      const raw=prior?await b.UpdatePreviewAccount!(prior.id,prior.revision,draft.label,draft.platform,draft.remark):await b.CreatePreviewAccount!(draft.label,draft.platform,draft.remark);
      receipt=parseAccountResult(raw,draft,prior,before.rows);outcome=receipt.outcome;
    }catch{/* Unknown transport or receipt must not be called failed/saved. */}
    try{
      if(active.current!==s)return;
      // A fresh read is reconciliation, never a mutation replay.
      const rows=await read(s,true);if(active.current!==s)return;
      const readConfirmed=!!receipt&&!!rows&&matchesRead(receipt,rows);
      if(!readConfirmed&&outcome==='saved')outcome='uncertain';
      publish(s,{...current.current,outcome});return {outcome,readConfirmed,canCreateMore:!!rows&&rows.length<5000};
    }finally{if(active.current===s){s.pending=false;publish(s,{...current.current,saving:false});busyCallback.current?.(false)}}
  }
  const view=model.binding===binding?model:initial(binding);
  return {...view,refresh:async()=>{const s=active.current;if(s&&s.binding===binding)await read(s)},save};
}
