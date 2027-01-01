import {useCallback,useEffect,useRef,useState} from 'react';
import type {Profile,ProfileBinding} from './data';
import {readArchivedProfiles,supportsArchiveList} from './archive';
type State={binding?:ProfileBinding;rows?:Profile[];phase:'idle'|'loading'|'ready'|'error'|'unavailable'};
const initial=(binding?:ProfileBinding):State=>({binding,phase:supportsArchiveList(binding)?'idle':'unavailable'});
// Deliberately lazy: archive is not part of startup active inventory or stats.
export function useArchiveCatalog(binding?:ProfileBinding){
  const [state,setState]=useState<State>(()=>initial(binding)),current=useRef(state),owner=useRef(binding),mounted=useRef(false),serial=useRef(0);
  const publish=useCallback((value:State)=>{current.current=value;if(mounted.current)setState(value)},[]);
  const refresh=useCallback(async()=>{
    if(!mounted.current||owner.current!==binding||!supportsArchiveList(binding))return;
    const n=++serial.current,prior=current.current.binding===binding?current.current:initial(binding);
    publish({binding,rows:prior.rows,phase:'loading'});
    try{const rows=await readArchivedProfiles(binding);if(mounted.current&&owner.current===binding&&n===serial.current){publish({binding,rows,phase:'ready'});return rows}}
    catch{if(mounted.current&&owner.current===binding&&n===serial.current)publish({binding,rows:prior.rows,phase:'error'});}
  },[binding,publish]);
  useEffect(()=>{mounted.current=true;owner.current=binding;if(current.current.binding!==binding)publish(initial(binding));return()=>{mounted.current=false;++serial.current}},[binding,publish]);
  return {...(state.binding===binding?state:initial(binding)),refresh};
}
export type ArchiveCatalog=ReturnType<typeof useArchiveCatalog>;
