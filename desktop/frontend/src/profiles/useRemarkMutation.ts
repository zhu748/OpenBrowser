import {useEffect,useRef,useState} from 'react';
import {canSetRemark,confirmedRemarkObservation,remarkError,parseRemarkResult,type RemarkOutcome,type RemarkReceipt} from './remark';
import {validRemarkText} from './remarkText';
import type {Profile,ProfileBinding,Snapshot} from './data';
type Session={binding?:ProfileBinding;pending:boolean};
type Model={binding?:ProfileBinding;pending?:string;outcome?:RemarkOutcome};
// Explicit single-row display text edit; the current native observation and
// a fresh reread must agree. No optimistic note update or mutation replay.
export function useRemarkMutation(binding:ProfileBinding|undefined,refresh:()=>Promise<Snapshot|undefined>,onBusy?:(busy:boolean)=>void){
  const [model,setModel]=useState<Model>({binding}),session=useRef<Session|null>(null),notify=useRef(onBusy);notify.current=onBusy;
  useEffect(()=>{
    const s:Session={binding,pending:false};session.current=s;setModel({binding});
    return()=>{if(session.current===s){session.current=null;if(s.pending){s.pending=false;notify.current?.(false)}}};
  },[binding]);
  const run=async(prior:Profile,wanted:string):Promise<RemarkOutcome|undefined>=>{
    const s=session.current;
    if(!s||s.binding!==binding||s.pending||!canSetRemark(binding,prior)||!validRemarkText(wanted)||wanted===prior.remark)return;
    s.pending=true;setModel({binding,pending:prior.id});notify.current?.(true);
    let receipt:RemarkReceipt|undefined,outcome:RemarkOutcome='uncertain';
    try{
      receipt=parseRemarkResult(await binding!.SetPreviewProfileRemark!(prior.id,prior.revision,wanted),prior,wanted);outcome=receipt.outcome;
    }catch(e){outcome=remarkError(e)}
    try{
      if(session.current!==s)return;
      const latest=await refresh();if(session.current!==s)return;
      if(outcome==='saved'&&(!receipt||!confirmedRemarkObservation(receipt,latest)))outcome='uncertain';
      setModel({binding,outcome});return outcome;
    }catch{if(session.current===s){outcome=outcome==='durability'?'durability':outcome==='stale'?'stale':'uncertain';setModel({binding,outcome});return outcome}}
    finally{if(session.current===s){s.pending=false;notify.current?.(false)}}
  };
  return {...(model.binding===binding?model:{binding}),run};
}
