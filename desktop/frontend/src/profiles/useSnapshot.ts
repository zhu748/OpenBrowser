import {useCallback,useEffect,useRef,useState} from 'react';
import {hasProfileBinding,readSnapshot,type ProfileBinding,type Snapshot} from './data';
type ListState={binding:ProfileBinding|undefined; snapshot?:Snapshot; phase:'idle'|'loading'|'ready'|'error'|'unavailable'; observedSince?:number};
// Only a *successful* observation started inside this short monotonic window
// may be reused for immediate route changes. No persistent cache, no timer,
// and no reuse after explicit refresh/mutation reconciliation.
export const SNAPSHOT_FRESH_MS=2000;
const initial=(binding:ProfileBinding|undefined):ListState=>({binding,phase:hasProfileBinding(binding)?'idle':'unavailable'});
const clock=()=>performance.now();
const isFresh=(state:ListState)=>{const age=state.observedSince===undefined?Infinity:clock()-state.observedSince;return state.phase==='ready'&&age>=0&&age<=SNAPSHOT_FRESH_MS;};
type Flight={binding:ProfileBinding;promise:Promise<Snapshot>;started:number};
export function useSnapshot(binding:ProfileBinding|undefined){
  const [state,setState]=useState<ListState>(()=>initial(binding));
  const current=useRef(state),serial=useRef(0),mounted=useRef(false),owner=useRef(binding),flightRef=useRef<Flight|null>(null);
  const publish=useCallback((next:ListState)=>{current.current=next;if(mounted.current)setState(next)},[]);
  const request=useCallback(async(force:boolean)=>{
    if(!mounted.current||owner.current!==binding)return;
    const before=current.current.binding===binding?current.current:initial(binding);
    if(!hasProfileBinding(binding)){publish(initial(binding));return;}
    if(!force&&isFresh(before))return;
    const ticket=++serial.current;
    let flight=flightRef.current;
    if(force||flight?.binding!==binding){flight={binding,promise:Promise.resolve().then(()=>readSnapshot(binding)),started:clock()};flightRef.current=flight;}
    publish({binding,phase:'loading',snapshot:before.snapshot});
    try {
      const snapshot=await flight.promise;
      if(mounted.current&&ticket===serial.current&&owner.current===binding){publish({binding,snapshot,phase:'ready',observedSince:flight.started});return snapshot;}
    } catch {
      // Backend errors may contain paths. Do not surface raw errors, or
      // republish a previous observation as fresh after a failed read.
      if(mounted.current&&ticket===serial.current&&owner.current===binding)publish({binding,phase:'error',snapshot:before.snapshot});
    } finally{if(flightRef.current===flight)flightRef.current=null;}
  },[binding,publish]);
  const refresh=useCallback(()=>request(true),[request]);
  const ensureFresh=useCallback(()=>request(false),[request]);
  useEffect(()=>{
    mounted.current=true;owner.current=binding;
    if(current.current.binding!==binding)publish(initial(binding));
    // StrictMode and a route transition during startup reuse the active read.
    void ensureFresh();
    return()=>{mounted.current=false;++serial.current;};
  },[binding,publish,ensureFresh]);
  // There may be one render between different bindings and the next effect.
  // It must not expose the previous binding's rows.
  const view:ListState=state.binding===binding?state:initial(binding);
  return {...view,fresh:isFresh(view),refresh,ensureFresh};
}
export type SnapshotController=ReturnType<typeof useSnapshot>;
