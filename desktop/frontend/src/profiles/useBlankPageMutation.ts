import {useEffect,useRef,useState} from 'react';
import {canSetBlankPage,confirmedBlankPageObservation,blankPageError,parseBlankPageResult,type BlankPageOutcome,type BlankPageReceipt} from './blankPage';
import type {Profile,ProfileBinding,Snapshot} from './data';
type Session={binding?:ProfileBinding;pending:boolean};
type Model={binding?:ProfileBinding;pending?:string;outcome?:BlankPageOutcome};
// One explicit next-launch preference edit at a time. Native outcome and the
// subsequent forced reread must agree before a normal success is shown.
export function useBlankPageMutation(binding:ProfileBinding|undefined,refresh:()=>Promise<Snapshot|undefined>,onBusy?:(busy:boolean)=>void){
  const [model,setModel]=useState<Model>({binding}),session=useRef<Session|null>(null),notify=useRef(onBusy);notify.current=onBusy;
  useEffect(()=>{
    const s:Session={binding,pending:false};session.current=s;setModel({binding});
    return()=>{if(session.current===s){session.current=null;if(s.pending){s.pending=false;notify.current?.(false)}}};
  },[binding]);
  const run=async(prior:Profile,wanted:boolean)=>{
    const s=session.current;
    if(!s||s.binding!==binding||s.pending||!canSetBlankPage(binding,prior)||wanted===prior.openBlankPage||typeof wanted!=='boolean')return;
    s.pending=true;setModel({binding,pending:prior.id});notify.current?.(true);
    let receipt:BlankPageReceipt|undefined,outcome:BlankPageOutcome='uncertain';
    try{
      receipt=parseBlankPageResult(await binding!.SetPreviewProfileOpenBlankPage!(prior.id,prior.revision,wanted),prior,wanted);
      outcome=receipt.outcome;
    }catch(e){outcome=blankPageError(e)}
    try{
      if(session.current!==s)return;
      // Always force a new snapshot: no TTL reuse after a mutation and no
      // retry even if the transport lost an otherwise published result.
      const latest=await refresh();if(session.current!==s)return;
      if(outcome==='saved'&&(!receipt||!confirmedBlankPageObservation(receipt,latest)))outcome='uncertain';
      setModel({binding,outcome});
    }catch{if(session.current===s)setModel({binding,outcome:outcome==='durability'?'durability':outcome==='stale'?'stale':'uncertain'})}
    finally{if(session.current===s){s.pending=false;notify.current?.(false)}}
  };
  return {...(model.binding===binding?model:{binding}),run};
}
