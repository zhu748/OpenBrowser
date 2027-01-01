import {useEffect,useRef,useState} from 'react';
import {readApply,readStage,verifyReadback,type NativeGroupApply,type StageReceipt,type StageReview} from './groupApply';
import {groupApplyLabels} from './groupApplyLabels';
import {migrationLabels} from './labels';
import type {MigrationPlan} from './model';

type View={phase:'idle'|'selecting'|'discarded'|'failed'|'writing'|'uncertain'}|
  {phase:'review';review:StageReview}|{phase:'done';receipt:StageReceipt};
type Props={binding:NativeGroupApply;plan:MigrationPlan;locale:string;onBusyChange:(value:boolean)=>void;externallyBusy?:boolean;canStart?:()=>boolean;onReviewChange?:(held:boolean)=>void};
const PAGE=20;
function discard(b:NativeGroupApply,ticket:string){
  // Revocation is exact-ticket only. A transport failure cannot apply anything;
  // subsequent selection invalidates any abandoned ticket, which also expires.
  try{void b.CancelPreviewMigrationGroupStage?.(ticket).catch(()=>{})}catch{}
}
export function GroupApplyPanel({binding,plan,locale,onBusyChange,externallyBusy=false,canStart=()=>true,onReviewChange}:Props){
  const t=groupApplyLabels(locale),common=migrationLabels(locale);
  const [state,setState]=useState<View>({phase:'idle'}),[consent,setConsent]=useState(false),[page,setPage]=useState(0),[visited,setVisited]=useState(0);
  const active=useRef(0),locked=useRef(false),held=useRef<string|null>(null);
  const notify=useRef(onBusyChange),notifyReview=useRef(onReviewChange);notify.current=onBusyChange;notifyReview.current=onReviewChange;
  useEffect(()=>{
    setState({phase:'idle'});setConsent(false);setPage(0);setVisited(0);
    return ()=>{
      ++active.current;
      if(held.current)discard(binding,held.current);
      held.current=null;notifyReview.current?.(false);
      if(locked.current){locked.current=false;notify.current(false)}
    };
  },[binding,plan]);
  const start=()=>{locked.current=true;notify.current(true);return ++active.current};
  const finish=(serial:number)=>{if(active.current===serial){locked.current=false;notify.current(false)}};
  const choose=async()=>{
    if(locked.current||held.current||!canStart())return;
    const serial=start();setConsent(false);setPage(0);setVisited(0);setState({phase:'selecting'});
    try{
      const r=readStage(await binding.SelectPreviewMigrationGroupStage(plan.sourceSHA256,plan.planSHA256),plan);
      if(active.current!==serial){if(r)discard(binding,r.ticket);return}
      held.current=r?.ticket??null;notifyReview.current?.(!!r);
      setState(r?{phase:'review',review:r}:{phase:'discarded'});
    }catch{if(active.current===serial)setState({phase:'failed'})}
    finally{finish(serial)}
  };
  const cancel=()=>{
    if(locked.current||state.phase!=='review'||!canStart())return;
    const ticket=held.current;held.current=null;notifyReview.current?.(false);setConsent(false);
    if(ticket)discard(binding,ticket);
    setState({phase:'discarded'});
  };
  const apply=async()=>{
    if(locked.current||!canStart()||!consent||state.phase!=='review'||held.current!==state.review.ticket||visited<Math.ceil(state.review.groupCount/PAGE)-1)return;
    const r=state.review,serial=start();held.current=null;notifyReview.current?.(false);setConsent(false);setState({phase:'writing'});
    try{
      // A single affirmative request. Never send paths, row contents or a
      // second mutation in response to a slow or ambiguous first response.
      const out=readApply(await binding.ApplyPreviewMigrationGroupStage(r.ticket,r.manifestSHA256,true),r);
      if(active.current!==serial)return;
      const saved=await binding.ListGroups();
      if(active.current!==serial)return;
      verifyReadback(saved,r,out);
      setState({phase:'done',receipt:out});
    }catch{if(active.current===serial)setState({phase:'uncertain'})}
    finally{finish(serial)}
  };
  const max=state.phase==='review'?Math.ceil(state.review.groupCount/PAGE)-1:0;
  const working=state.phase==='selecting'||state.phase==='writing';
  return <section className="ob-mi-card ob-mi-choice" aria-labelledby="ob-mi-import-title" aria-busy={working}>
    <h2 id="ob-mi-import-title">{t.title}</h2><p>{t.scope}</p>
    {state.phase!=='review'&&!working&&<button className="ob-mi-btn" type="button" disabled={externallyBusy} onClick={choose}>{t.choose}</button>}
    {working&&<p role="status">{state.phase==='writing'?t.writing:t.working}</p>}
    {state.phase==='discarded'&&<p role="status">{t.discarded}</p>}
    {state.phase==='failed'&&<p role="alert" className="ob-mi-warning">{t.failed}</p>}
    {state.phase==='uncertain'&&<p role="alert" className="ob-mi-warning">{t.uncertain}</p>}
    {state.phase==='review'&&<>
      <h3>{t.review} ({state.review.groupCount})</h3>
      <dl className="ob-mi-digests"><dt>{t.code}</dt><dd><code>{state.review.manifestSHA256}</code></dd></dl>
      <div className="ob-mi-scroll" tabIndex={0}><table className="ob-mi-table"><thead><tr><th>{common.row}</th><th>{common.legacyId}</th><th>{common.name}</th></tr></thead>
        <tbody>{state.review.groups.slice(page*PAGE,(page+1)*PAGE).map(g=><tr key={g.id}><td><bdi>{g.sourceRow}</bdi></td><td><bdi>{g.legacyId}</bdi></td><td><bdi>{g.name}</bdi></td></tr>)}</tbody></table></div>
      {max>0&&<div className="ob-mi-pages"><span>{common.page} {page+1} / {max+1}</span><button className="ob-mi-btn" type="button" disabled={!page} onClick={()=>setPage(page-1)}>{common.prev}</button><button className="ob-mi-btn" type="button" disabled={page>=max} onClick={()=>{setPage(page+1);setVisited(Math.max(visited,page+1))}}>{common.next}</button></div>}
      <label><input type="checkbox" checked={consent} disabled={externallyBusy||visited<max} onChange={e=>setConsent(e.target.checked)}/><span>{t.consent}</span></label>
      <div className="ob-mi-actions"><button className="ob-mi-btn" type="button" disabled={externallyBusy} onClick={cancel}>{t.cancel}</button><button type="button" className="ob-mi-btn ob-mi-primary" disabled={externallyBusy||!consent||visited<max} onClick={apply}>{t.apply}</button></div>
    </>}
    {state.phase==='done'&&<div role={state.receipt.durabilityUncertain?'alert':'status'} className="ob-mi-notice">
      <strong>{state.receipt.previouslyApplied?t.old:t.added+': '+state.receipt.created}</strong>
      {state.receipt.previouslyApplied&&<dl className="ob-mi-grid">{(['present_unchanged','modified','missing'] as const).map(k=><div key={k}><dt>{k==='present_unchanged'?t.unchanged:t[k]}</dt><dd>{state.receipt.groups.filter(g=>g.status===k).length}</dd></div>)}</dl>}
      {state.receipt.durabilityUncertain&&<p className="ob-mi-warning">{t.durability}</p>}
    </div>}
  </section>;
}
