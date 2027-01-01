import {useEffect,useRef,useState} from 'react';
import type {Profile,ProfileBinding} from './data';
import {archiveError,confirmedArchiveObservation,parseArchiveReceipt,supportsArchiveAction,type ArchiveObservation,type ArchiveOutcome,type ArchiveReceipt} from './archive';
type Session={binding?:ProfileBinding;pending:boolean};
type Model={binding?:ProfileBinding;pending?:string;outcome?:ArchiveOutcome};
export function useArchiveMutation(binding:ProfileBinding|undefined,reconcile:()=>Promise<ArchiveObservation>,onBusy?:(busy:boolean)=>void){
  const [model,setModel]=useState<Model>({binding}),session=useRef<Session|null>(null),callbacks=useRef({reconcile,onBusy});callbacks.current={reconcile,onBusy};
  useEffect(()=>{
    const s:Session={binding,pending:false};session.current=s;setModel({binding});
    return()=>{if(session.current===s){session.current=null;if(s.pending){s.pending=false;callbacks.current.onBusy?.(false)}}};
  },[binding]);
  const run=async(prior:Profile,target:boolean):Promise<ArchiveOutcome|undefined>=>{
    const s=session.current;
    if(!s||s.binding!==binding||s.pending||!supportsArchiveAction(binding,prior,target))return;
    s.pending=true;setModel({binding,pending:prior.id});callbacks.current.onBusy?.(true);
    let receipt:ArchiveReceipt|undefined,outcome:ArchiveOutcome='uncertain';
    try{receipt=parseArchiveReceipt(await (target?binding!.ArchivePreviewProfile!(prior.id,prior.revision):binding!.RestoreArchivedPreviewProfile!(prior.id,prior.revision)),prior,target);outcome=receipt.outcome}
    catch(e){outcome=archiveError(e)}
    try{
      if(session.current!==s)return;
      const after=await callbacks.current.reconcile();if(session.current!==s)return;
      if((outcome==='archived'||outcome==='restored')&&(!receipt||!confirmedArchiveObservation(receipt,after)))outcome='uncertain';
      setModel({binding,outcome});return outcome;
    }catch{if(session.current===s){outcome=outcome==='durability'?'durability':outcome==='stale'?'stale':'uncertain';setModel({binding,outcome});return outcome}}
    finally{if(session.current===s){s.pending=false;callbacks.current.onBusy?.(false)}}
  };
  return {...(model.binding===binding?model:{binding}),run};
}
