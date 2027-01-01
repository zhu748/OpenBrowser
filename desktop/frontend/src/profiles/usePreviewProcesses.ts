import {useCallback,useEffect,useRef,useState} from 'react';
import {activeStatus,launchPathRefused,pathRefusal,parseProcess,parseProcessList,parseRecoveryList,processEnabled,reconcile,type Observation,type ProcessStatus,type RecoveryState,type LaunchRefusal} from './processData';
import {errorMessage,isActiveProfile,type Profile,type ProfileBinding} from './data';
type Pending={id:string;action:'start'|'stop'};
type ReadPhase='unavailable'|'loading'|'ready'|'error';
type Model=Observation&{refusals:Map<string,LaunchRefusal>;phase:ReadPhase;recoveries:Map<string,RecoveryState>;recoveryPhase:ReadPhase;pending?:Pending;stale:boolean};
const recoveryEnabled=(binding:ProfileBinding|undefined)=>typeof binding?.ListPreviewRecoveries==='function';
const initial=(binding:ProfileBinding|undefined):Model=>({rows:new Map(),uncertain:new Map(),refusals:new Map(),phase:processEnabled(binding)?'loading':'unavailable',recoveries:new Map(),recoveryPhase:recoveryEnabled(binding)?'loading':'unavailable',stale:false});
async function read<T>(fetch:()=>Promise<T>):Promise<{ok:true;value:T}|{ok:false}>{
  try{return {ok:true,value:await fetch()};}catch{return {ok:false};}
}
function markerRefreshNeeded(before:Map<string,ProcessStatus>,after:Map<string,ProcessStatus>){
  for(const [id,row] of before)if(activeStatus(row)&&!activeStatus(after.get(id)))return true;
  for(const [id,row] of after)if(row.cleanupUnconfirmed&&!before.get(id)?.cleanupUnconfirmed)return true;
  return false;
}
export function usePreviewProcesses(binding:ProfileBinding|undefined,onBusy?:((busy:boolean)=>void)){
  const [model,setModel]=useState<Model>(()=>initial(binding));
  const current=useRef(model),mounted=useRef(false),ticket=useRef(0),command=useRef(false),polling=useRef(false),lastRecoveryScan=useRef(0),busyCallback=useRef(onBusy);
  busyCallback.current=onBusy;
  const commit=useCallback((next:Model)=>{current.current=next;if(mounted.current)setModel(next)},[]);
  const refresh=useCallback(async(fromCommand=false,includeRecoveries=true)=>{
    if(!mounted.current||!binding||(!processEnabled(binding)&&!recoveryEnabled(binding))||command.current&&!fromCommand)return;
    // Never run overlapping periodic reads. Explicit reconciliation after a
    // command invalidates any older observation, even if still in flight.
    if(polling.current&&!fromCommand)return;
    polling.current=true;
    const n=++ticket.current,before=current.current;
    const scan=()=>{lastRecoveryScan.current=Date.now();return read(async()=>parseRecoveryList(await binding.ListPreviewRecoveries!()));};
    const unresolved=[...before.uncertain.values()].some(entry=>entry.action!=='recovery');
    try {
      const [processResult,markerResult]=await Promise.all([
        processEnabled(binding)?read(async()=>parseProcessList(await binding.ListPreviewProcesses!())):Promise.resolve(undefined),
        recoveryEnabled(binding)&&(includeRecoveries||before.recoveryPhase==='error'||unresolved&&Date.now()-lastRecoveryScan.current>=6000)?scan():Promise.resolve(undefined),
      ]);
      if(!mounted.current||n!==ticket.current)return;
      // A full marker scan can touch many profile directories. Do not repeat it
      // on every active-status poll; recheck when a process stops/disappears,
      // a cleanup failure is observed, or a prior scan was unknown.
      const recovered=markerResult??(recoveryEnabled(binding)&&processResult?.ok&&markerRefreshNeeded(before.rows,processResult.value)?await scan():undefined);
      if(!mounted.current||n!==ticket.current)return;
      const base=current.current;
      const processFields=processResult?(processResult.ok?{...reconcile(base,processResult.value),phase:'ready' as const}:{phase:'error' as const}):{};
      const recoveryFields=recovered?(recovered.ok?{recoveries:recovered.value,recoveryPhase:'ready' as const}:{recoveryPhase:'error' as const}):{};
      commit({...base,...processFields,...recoveryFields});
    }finally{if(n===ticket.current)polling.current=false;}
  },[binding,commit]);
  useEffect(()=>{
    mounted.current=true;command.current=false;polling.current=false;lastRecoveryScan.current=0;commit(initial(binding));void refresh();
    return()=>{mounted.current=false;++ticket.current;};
  },[binding,commit,refresh]);
  const needsPolling=[...model.rows.values()].some(activeStatus)||[...model.uncertain.values()].some(entry=>entry.action!=='recovery');
  useEffect(()=>{
    if(!processEnabled(binding)||!needsPolling||model.pending)return;
    const timer=setInterval(()=>{void refresh(false,false)},1500);
    return()=>clearInterval(timer);
  },[binding,needsPolling,Boolean(model.pending),refresh]);

  const act=useCallback(async(row:Profile,action:'start'|'stop',afterStale:()=>void)=>{
    const state=current.current,before=state.rows.get(row.id);
    if(command.current||!processEnabled(binding)||!binding||!isActiveProfile(binding,row)||state.phase!=='ready'||state.recoveryPhase==='loading'||state.recoveryPhase==='error'||state.recoveries.has(row.id)||state.uncertain.has(row.id)||before?.cleanupUnconfirmed||
      (action==='start'&&activeStatus(before))||(action==='stop'&&before?.state!=='running'))return;
    command.current=true; ++ticket.current;polling.current=false;
    const priorRefusals=new Map(state.refusals);if(action==='start')priorRefusals.delete(row.id);
    commit({...state,refusals:priorRefusals,pending:{id:row.id,action},stale:false});
    busyCallback.current?.(true);
    let observation:ProcessStatus|undefined;
    let stale=false,recovery=false,pathBlocked=false;
    try {
      if(action==='start')observation=parseProcess(await binding.StartPreviewProfile!(row.id,row.revision),row.id);
      else await binding.StopPreviewProfile!(row.id);
    }catch(e){
      const message=errorMessage(e);
      stale=action==='start'&&message==='preview record revision is stale';
      pathBlocked=action==='start'&&launchPathRefused(message);
      recovery=message.includes('previous browser cleanup was not confirmed; profile recovery required');
    }
    try {
      if(!mounted.current)return;
      const base=current.current,observed=new Map(base.rows),uncertain=new Map(base.uncertain),refusals=new Map(base.refusals);
      if(observation){observed.set(row.id,observation);uncertain.delete(row.id);refusals.delete(row.id);}
      // Known path refusal occurs before launch: no PID, terminal state, or
      // uncertain mutation is synthesized. Only another explicit Start can retry.
      else if(pathBlocked){refusals.set(row.id,pathRefusal(row));uncertain.delete(row.id);}
      // A void stop acknowledgment isn't evidence of the browser's actual
      // status. A transport failure may have accepted work: reconcile first.
      else if(!stale)uncertain.set(row.id,{action:recovery?'recovery':action,before});
      commit({...base,rows:observed,uncertain,refusals,stale});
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
