import {useEffect,useRef,useState} from 'react';
import {metadataCountKeys,parseMetadataSQLiteCheck,type MetadataCheckBinding,type MetadataCheckResult} from './metadataSQLiteCheck';
import {metadataSQLiteLabels} from './metadataSQLiteLabels';
type Props={binding?:MetadataCheckBinding;locale:string;externallyBusy:boolean;canStart:()=>boolean;onBusyChange:(value:boolean)=>void};
type State={status:'idle'|'working'|'failed'}|MetadataCheckResult;
export function MetadataSQLiteCheckPanel({binding,locale,externallyBusy,canStart,onBusyChange}:Props){
 const t=metadataSQLiteLabels(locale),[state,setState]=useState<State>({status:'idle'}),pending=useRef(false),owner=useRef(binding),generation=useRef(0),notify=useRef(onBusyChange);
 notify.current=onBusyChange;
 const supported=owner.current===binding&&typeof binding?.CheckPreviewMetadataSQLite==='function';
 useEffect(()=>{
  if(owner.current!==binding){owner.current=binding;setState({status:'idle'})}
  return ()=>{generation.current++;if(pending.current){pending.current=false;notify.current(false)}};
 },[binding]);
 // An unrelated migration operation invalidates the point-in-time result.
 useEffect(()=>{if(externallyBusy&&!pending.current)setState({status:'idle'})},[externallyBusy]);
 const run=async()=>{
  if(!supported||!binding?.CheckPreviewMetadataSQLite||pending.current||externallyBusy||!canStart())return;
  const ticket=++generation.current;pending.current=true;setState({status:'working'});notify.current(true);
  try{const observed=parseMetadataSQLiteCheck(await binding.CheckPreviewMetadataSQLite());if(ticket===generation.current)setState(observed)}
  catch{if(ticket===generation.current)setState({status:'failed'})}
  finally{if(ticket===generation.current){pending.current=false;notify.current(false)}}
 };
 const result=owner.current===binding&&!externallyBusy?state:{status:'idle' as const};
 return <section className="ob-mi-card" aria-labelledby="ob-mi-sqlite-title" aria-busy={state.status==='working'}>
  <h2 id="ob-mi-sqlite-title">{t.title}</h2><p>{t.scope}</p>
  <div className="ob-mi-actions"><button className="ob-mi-btn" type="button" onClick={run} disabled={!supported||externallyBusy||state.status==='working'}>{state.status==='working'?t.working:t.check}</button></div>
  {!supported&&<p>{t.unsupported}</p>}
  {result.status==='working'&&<p role="status">{t.working}</p>}
  {result.status==='verified'&&<div role="status" className="ob-mi-notice"><strong>{t.verified}</strong><p>{t.schema}: {result.sourceSchema} / {result.targetSchema}</p><dl className="ob-mi-grid">{metadataCountKeys.map(k=><div key={k}><dt>{t.counts[k]}</dt><dd>{result.counts[k]}</dd></div>)}</dl></div>}
  {(result.status==='busy'||result.status==='changed'||result.status==='unavailable'||result.status==='failed')&&<p role="alert" className="ob-mi-notice ob-mi-warning">{t[result.status]}</p>}
 </section>;
}
