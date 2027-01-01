import {useCallback,useEffect,useRef,useState} from 'react';
import {activeStatus,parseProcess,parseProcessList,processEnabled,reconcile,type Action,type Observation,type ProcessStatus} from './processData';
import {errorMessage,type Profile,type ProfileBinding} from './data';
type Pending={id:string;action:'start'|'stop'};
type Model=Observation&{phase:'unavailable'|'loading'|'ready'|'error';pending?:Pending;stale:boolean};
const initial=(binding:ProfileBinding|undefined):Model=>({rows:new Map(),uncertain:new Map(),phase:processEnabled(binding)?'loading':'unavailable',stale:false});
export function usePreviewProcesses(binding:ProfileBinding|undefined,onBusy?:((busy:boolean)=>void)){
  const [model,setModel]=useState<Model>(()=>initial(binding));
  const current=useRef(model),mounted=useRef(false),ticket=useRef(0),command=useRef(false),polling=useRef(false),busyCallback=useRef(onBusy);
  busyCallback.current=onBusy;
  const commit=useCallback((next:Model)=>{current.current=next;if(mounted.current)setModel(next)},[]);
  const refresh=useCallback(async(fromCommand=false)=>{
    if(!mounted.current||!processEnabled(binding)||!binding?.ListPreviewProcesses||command.current&&!fromCommand)return;
    // Never run overlapping periodic reads. Explicit reconciliation after a
    // command invalidates any older observation, even if still in flight.
    if(polling.current&&!fromCommand)return;
    polling.current=true;
    const n=++ticket.current;
    try {
      const rows=parseProcessList(await binding.ListPreviewProcesses());
      if(mounted.current&&n===ticket.current)commit({...current.current,...reconcile(current.current,rows),phase:'ready'});
    }catch{if(mounted.current&&n===ticket.current)commit({...current.current,phase:'error'});}
    finally{if(n===ticket.current)polling.current=false;}
  },[binding,commit]);
  useEffect(()=>{
    mounted.current=true;command.current=false;polling.current=false;commit(initial(binding));void refresh();
    return()=>{mounted.current=false;++ticket.current;};
  },[binding,commit,refresh]);
  const needsPolling=[...model.rows.values()].some(activeStatus)||[...model.uncertain.values()].some(entry=>entry.action!=='recovery');
  useEffect(()=>{
    if(!processEnabled(binding)||!needsPolling||model.pending)return;
    const timer=setInterval(()=>{void refresh()},1500);
    return()=>clearInterval(timer);
  },[binding,needsPolling,Boolean(model.pending),refresh]);

  const act=useCallback(async(row:Profile,action:'start'|'stop',afterStale:()=>void)=>{
    const state=current.current,before=state.rows.get(row.id);
    if(command.current||!processEnabled(binding)||!binding||state.phase!=='ready'||state.uncertain.has(row.id)||before?.cleanupUnconfirmed||
      (action==='start'&&activeStatus(before))||(action==='stop'&&before?.state!=='running'))return;
    command.current=true; ++ticket.current;polling.current=false;
    commit({...state,pending:{id:row.id,action},stale:false});
    busyCallback.current?.(true);
    let observation:ProcessStatus|undefined;
    let stale=false,recovery=false;
    try {
      if(action==='start')observation=parseProcess(await binding.StartPreviewProfile!(row.id,row.revision),row.id);
      else await binding.StopPreviewProfile!(row.id);
    }catch(e){
      const message=errorMessage(e);
      stale=action==='start'&&message==='preview record revision is stale';
      recovery=message.includes('previous browser cleanup was not confirmed; profile recovery required');
    }
    try {
      if(!mounted.current)return;
      const base=current.current,observed=new Map(base.rows),uncertain=new Map(base.uncertain);
      if(observation){observed.set(row.id,observation);uncertain.delete(row.id);}
      // A void stop acknowledgment isn't evidence of the browser's actual
      // status. A transport failure may have accepted work: reconcile first.
      else if(!stale)uncertain.set(row.id,{action:recovery?'recovery':action,before});
      commit({...base,rows:observed,uncertain,stale});
      if(stale)afterStale();
      await refresh(true);
    }finally{
      command.current=false;
      if(mounted.current)commit({...current.current,pending:undefined});
      busyCallback.current?.(false);
    }
  },[binding,commit,refresh]);
  return {...model,enabled:processEnabled(binding),refresh,act};
}
export type ProcessController=ReturnType<typeof usePreviewProcesses>;
