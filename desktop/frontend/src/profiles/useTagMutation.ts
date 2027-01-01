import {useEffect,useRef,useState} from 'react';
import type {Profile,ProfileBinding,Snapshot} from './data';
import {hasTagReadback,readTagResult,sameTags,validTags,type CatalogOutcome,type CatalogRow} from './workspaceCatalog';
type Session={binding?:ProfileBinding;busy:boolean};
export function useTagMutation(binding:ProfileBinding|undefined,refresh:()=>Promise<Snapshot|undefined>,onBusy?:(busy:boolean)=>void){
  const [model,setModel]=useState<{binding?:ProfileBinding;pending?:string;outcome?:CatalogOutcome}>({binding});
  const session=useRef<Session|null>(null),report=useRef(onBusy);report.current=onBusy;
  useEffect(()=>{const s={binding,busy:false};session.current=s;setModel({binding});
    return()=>{if(session.current===s){session.current=null;if(s.busy)report.current?.(false)}}},[binding]);
  const run=async(profile:Profile,prior:CatalogRow,wanted:string[])=>{
    const s=session.current;if(!s||s.binding!==binding||s.busy||typeof binding?.SetPreviewProfileTags!=='function'||profile.archived!==false||profile.id!==prior.id||!validTags(wanted)||sameTags(wanted,prior.tags))return;
    s.busy=true;report.current?.(true);setModel({binding,pending:profile.id});
    let outcome:CatalogOutcome='unconfirmed',receipt:ReturnType<typeof readTagResult>|undefined;
    try{
      try{receipt=readTagResult(await binding.SetPreviewProfileTags(profile.id,prior.tagRevision,[...wanted]),prior,wanted);outcome=receipt.outcome}catch{ /* no raw native error or replay */ }
      if(session.current!==s)return;
      const latest=await refresh();
      if(session.current!==s)return;
      if((outcome==='saved'||outcome==='durability')&&(!receipt||!hasTagReadback(latest,receipt.row,profile)))outcome='unconfirmed';
      setModel({binding,outcome});return outcome;
    }catch{if(session.current===s){setModel({binding,outcome:'unconfirmed'});return 'unconfirmed' as const}}
    finally{if(session.current===s){s.busy=false;report.current?.(false)}}
  };
  return {...(model.binding===binding?model:{binding}),run};
}
