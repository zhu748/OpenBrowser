import {useCallback,useEffect,useRef,useState} from 'react';
import {hasProfileBinding,readSnapshot,type ProfileBinding,type Snapshot} from './data';
type ListState={binding:ProfileBinding|undefined; snapshot?:Snapshot; phase:'idle'|'loading'|'ready'|'error'|'unavailable'};
export function useSnapshot(binding:ProfileBinding|undefined){
  const [state,setState]=useState<ListState>({binding,phase:hasProfileBinding(binding)?'idle':'unavailable'});
  const serial=useRef(0);
  const refresh=useCallback(async()=>{
    const ticket=++serial.current;
    if(!hasProfileBinding(binding)){setState({binding,phase:'unavailable'});return;}
    setState(old=>({binding,phase:'loading',snapshot:old.binding===binding?old.snapshot:undefined}));
    try {
      const snapshot=await readSnapshot(binding);
      if(ticket===serial.current)setState({binding,snapshot,phase:'ready'});
    } catch {
      // Backend errors may contain paths. Do not surface raw errors, especially in a render/table.
      if(ticket===serial.current)setState(old=>({binding,phase:'error',snapshot:old.binding===binding?old.snapshot:undefined}));
    }
  },[binding]);
  useEffect(()=>{
    void refresh();
    return()=>{++serial.current;};
  },[refresh]);
  // There may be one render between different bindings and the next effect.
  // It must not expose the previous binding's rows.
  const current:ListState=state.binding===binding?state:{binding,phase:hasProfileBinding(binding)?'loading':'unavailable'};
  return {...current,refresh};
}
