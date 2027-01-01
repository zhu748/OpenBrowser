import {useEffect,useRef,useState} from 'react';
import type {Group,ProfileBinding} from './data';
import type {ArchiveObservation} from './archive';
import {confirmedGroupRemoval,groupRemovalError,parseGroupRemovalReceipt,reviewEmptyGroup,supportsEmptyGroupRemoval,type GroupRemovalOutcome,type GroupRemovalReceipt} from './groupRemoval';
type Session={binding?:ProfileBinding;pending:boolean};
type Model={binding?:ProfileBinding;pending?:string;outcome?:GroupRemovalOutcome};
export function useGroupRemoval(binding:ProfileBinding|undefined,reconcile:()=>Promise<ArchiveObservation>,onBusy?:(busy:boolean)=>void){
  const [model,setModel]=useState<Model>({binding}),session=useRef<Session|null>(null),callbacks=useRef({reconcile,onBusy});callbacks.current={reconcile,onBusy};
  useEffect(()=>{
    const s:Session={binding,pending:false};session.current=s;setModel({binding});
    return()=>{if(session.current===s){session.current=null;if(s.pending){s.pending=false;callbacks.current.onBusy?.(false)}}};
  },[binding]);
  const run=async(group:Group,nameConfirmation:string):Promise<GroupRemovalOutcome|undefined>=>{
    const s=session.current;
    if(!s||s.binding!==binding||s.pending||!supportsEmptyGroupRemoval(binding)||nameConfirmation!==group.name)return;
    s.pending=true;setModel({binding,pending:group.id});callbacks.current.onBusy?.(true);
    let receipt:GroupRemovalReceipt|undefined,outcome:GroupRemovalOutcome='notChecked';
    try{
      // Review can age while the confirmation sits open. After the explicit
      // click recheck both partitions again under the navigation lock; no
      // native deletion is sent for an unknown, changed, or referenced row.
      let before:ArchiveObservation|undefined;
      try{before=await callbacks.current.reconcile()}catch{/* no deletion requested */}
      if(session.current!==s)return;
      const eligibility=before?reviewEmptyGroup(group,before).state:'unconfirmed';
      if(eligibility!=='eligible'){
        outcome=eligibility==='inUse'?'inUse':eligibility==='stale'?'stale':'notChecked';
        setModel({binding,outcome});return outcome;
      }
      // Backend repeats exact revision and every active/archived reference
      // check atomically. No IDs other than the reviewed group are sent.
      try{receipt=parseGroupRemovalReceipt(await binding.DeleteEmptyPreviewGroup!(group.id,group.revision),group);outcome=receipt.durabilityUncertain?'durability':'deleted'}
      catch(e){outcome=groupRemovalError(e)}
      if(session.current!==s)return;
      try{
        const after=await callbacks.current.reconcile();if(session.current!==s)return;
        if(outcome==='deleted'&&(!receipt||!confirmedGroupRemoval(receipt,after)))outcome='uncertain';
      }catch{if(session.current!==s)return;if(outcome==='deleted')outcome='uncertain'}
      setModel({binding,outcome});return outcome;
    }finally{if(session.current===s){s.pending=false;callbacks.current.onBusy?.(false)}}
  };
  return {...(model.binding===binding?model:{binding}),run};
}
