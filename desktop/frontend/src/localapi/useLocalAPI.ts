import {useCallback,useLayoutEffect,useRef,useState} from 'react';
import {hasLocalAPIBinding,parseEnabled,parseStatus,type LocalAPIBinding,type LocalAPIStatus} from './model';
export type {LocalAPIBinding} from './model';
type Phase='unavailable'|'loading'|'ready'|'enabling'|'disabling'|'unknown';
type Warning='loadError'|'enableError'|'disableError';
type Model={binding:LocalAPIBinding|undefined;phase:Phase;status?:LocalAPIStatus;warning?:Warning;token?:string};
type Scope={binding:LocalAPIBinding|undefined;visible:boolean;mounted:boolean;epoch:number;pending:boolean;model:Model};
type Command='read'|'enable'|'disable'|'reset';
const initial=(binding:LocalAPIBinding|undefined):Model=>({binding,phase:hasLocalAPIBinding(binding)?'loading':'unavailable'});
const newScope=(binding:LocalAPIBinding|undefined):Scope=>({binding,visible:false,mounted:false,epoch:0,pending:false,model:initial(binding)});
export function useLocalAPI(binding:LocalAPIBinding|undefined, visible=true){
  const scopeRef=useRef<Scope>(newScope(binding));
  const [state,setState]=useState<Model>(()=>initial(binding));
  const publish=useCallback((scope:Scope,next:Model)=>{
    scope.model=next;
    if(scopeRef.current===scope && scope.mounted)setState(next);
  },[]);
  const command=useCallback(async(kind:Command)=>{
    const s=scopeRef.current,old=s.model;
    if(!hasLocalAPIBinding(binding)||s.binding!==binding||!s.mounted||!s.visible||s.pending)return;
    if(kind==='enable'&&!(old.phase==='ready'&&old.status?.enabled===false))return;
    if(kind==='disable'&&!(old.phase==='unknown'||(old.phase==='ready'&&old.status?.enabled===true)))return;
    if(kind==='reset'&&!(old.phase==='ready'&&old.status?.enabled===true&&typeof binding.ResetPreviewLocalAPIToken==='function'))return;
    s.pending=true;
    const epoch=s.epoch;
    // Every new command clears the one-shot display, including an unconfirmed disable.
    publish(s,{binding,phase:kind==='read'?'loading':kind==='enable'||kind==='reset'?'enabling':'disabling'});
    try{
      if(kind==='read'){
        const status=parseStatus(await binding.GetPreviewLocalAPIStatus());
        publish(s,{binding,phase:'ready',status});
      }else if(kind==='enable'){
        const result=parseEnabled(await binding.EnablePreviewLocalAPI());
        // A late reply after leaving the page must not reveal or retain its token.
        const reveal=scopeRef.current===s&&s.mounted&&s.visible&&s.epoch===epoch;
        publish(s,{binding,phase:'ready',status:result.status,...(reveal?{token:result.token}:{})});
      }else if(kind==='reset'){
        const result=parseEnabled(await binding.ResetPreviewLocalAPIToken!());
        const reveal=scopeRef.current===s&&s.mounted&&s.visible&&s.epoch===epoch;
        publish(s,{binding,phase:'ready',status:result.status,...(reveal?{token:result.token}:{})});
      }else{
        await binding.DisablePreviewLocalAPI();
        publish(s,{binding,phase:'ready',status:{enabled:false,readOnly:true}});
      }
    }catch{
      // A transport failure does not establish whether the native operation
      // completed. Do not retry or claim the listener is off.
      publish(s,{binding,phase:'unknown',warning:kind==='read'?'loadError':kind==='enable'||kind==='reset'?'enableError':'disableError'});
    }finally{s.pending=false;}
  },[binding,publish]);
  useLayoutEffect(()=>{
    let s=scopeRef.current;
    if(s.binding!==binding){s=newScope(binding);scopeRef.current=s;}
    s.mounted=true;s.visible=visible;
    publish(s,{...s.model,token:undefined});
    if(visible&&!s.pending)void command('read');
    return()=>{
      s.mounted=false;s.visible=false;s.epoch++;
      // No secret is retained in the scope after hiding/unmounting. React's
      // runtime cannot promise zeroization of immutable JS strings.
      s.model={...s.model,token:undefined};
    };
  },[binding,visible,command,publish]);
  const dismissToken=useCallback(()=>{
    const s=scopeRef.current;
    if(s.binding===binding&&s.mounted)publish(s,{...s.model,token:undefined});
  },[binding,publish]);
  const view=state.binding===binding?state:initial(binding);
  const busy=view.phase==='enabling'||view.phase==='disabling';
  const canReset=hasLocalAPIBinding(binding)&&typeof binding.ResetPreviewLocalAPIToken==='function'&&view.phase==='ready'&&view.status?.enabled===true;
  return {...view,token:visible?view.token:undefined,busy,canReset,
    refresh:()=>command('read'),enable:()=>command('enable'),disable:()=>command('disable'),resetToken:()=>command('reset'),dismissToken};
}
export type LocalAPIController=ReturnType<typeof useLocalAPI>;
