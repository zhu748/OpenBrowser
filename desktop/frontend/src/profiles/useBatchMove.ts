import {useEffect,useRef,useState} from 'react';
import {moveSelected,supportsBatchMove,type BatchMoveResult} from './batchMove';
import type {Group,Profile,ProfileBinding,Snapshot} from './data';

type Session={binding?:ProfileBinding;flight?:{notify?:((busy:boolean)=>void)}};
type Model={binding?:ProfileBinding;pending?:boolean;result?:BatchMoveResult};
export function useBatchMove(binding:ProfileBinding|undefined,refresh:()=>Promise<Snapshot|undefined>,onBusy?:(busy:boolean)=>void){
  const session=useRef<Session|null>(null),latestBinding=useRef(binding),callbacks=useRef({refresh,onBusy});latestBinding.current=binding;callbacks.current={refresh,onBusy};
  const [model,setModel]=useState<Model>({binding});
  useEffect(()=>{
    const next:Session={binding};session.current=next;setModel({binding});
    return()=>{if(session.current===next){session.current=null;next.flight?.notify?.(false);next.flight=undefined}};
  },[binding]);
  const run=async(rows:readonly Profile[],destination:Group)=>{
    const owner=session.current;
    if(!owner||owner.binding!==binding||owner.flight||!binding||!supportsBatchMove(binding))return;
    const flight={notify:callbacks.current.onBusy};owner.flight=flight;setModel({binding,pending:true});flight.notify?.(true);
    const owned=()=>latestBinding.current===binding&&session.current===owner&&owner.flight===flight;
    try{
      const result=await moveSelected(binding,rows,destination,()=>callbacks.current.refresh(),owned);
      if(owned()){setModel({binding,result});return result}
    }finally{
      if(owned()){owner.flight=undefined;setModel(previous=>({...previous,pending:false}));flight.notify?.(false)}
    }
  };
  const clear=()=>{if(session.current?.binding===binding&&!session.current?.flight)setModel({binding})};
  return {...(model.binding===binding?model:{binding}),run,clear};
}
