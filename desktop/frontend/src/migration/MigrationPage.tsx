import {useEffect,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {issueCodes,parseMigrationSelection,reportKeys,summaryKeys,type GroupPlan,type MigrationBinding,type MigrationPlan,type ProfilePlan} from './model';
import {MetadataSQLiteCheckPanel} from './MetadataSQLiteCheckPanel';
import {GroupApplyPanel} from './GroupApplyPanel';
import {ProfileApplyPanel} from './ProfileApplyPanel';
import {eligibleSources,supportsProfileApply} from './profileApply';
import {profileApplyLabels} from './profileApplyLabels';
import {supportsGroupApply} from './groupApply';
import {groupApplyLabels} from './groupApplyLabels';
import {migrationLabels,type MigrationLabels} from './labels';
export type MigrationPageProps={binding?:MigrationBinding;locale:string;onBusyChange?:(busy:boolean)=>void};
type Result={phase:'idle'|'busy'|'cancelled'|'failed'}|{phase:'ready';plan:MigrationPlan};
const PAGE_SIZE=20;
const show=(value:string|number|undefined):ReactNode=>value===undefined?'—':<bdi>{value}</bdi>;
function IssueList({row,t}:{row:GroupPlan|ProfilePlan;t:MigrationLabels}){return row.issues.length?<ul className="ob-mi-row-issues">{row.issues.map(code=><li key={code}>{t.issue[code]}</li>)}</ul>:'—'}
function Disposition({row,t}:{row:GroupPlan|ProfilePlan;t:MigrationLabels}){return <span className={'ob-mi-disposition ob-mi-'+row.disposition}>{t.dispositions[row.disposition]}</span>}
function CountGrid<K extends string>({keys,counts,labels}:{keys:readonly K[];counts:Record<K,number>;labels:Record<K,string>}){
  return <dl className="ob-mi-grid">{keys.map(k=><div key={k}><dt>{labels[k]}</dt><dd>{counts[k]}</dd></div>)}</dl>;
}
function RecordTable({plan,t}:{plan:MigrationPlan;t:MigrationLabels}){
  const [tab,setTab]=useState<'groups'|'profiles'>('groups'),[page,setPage]=useState(0);
  const length=plan[tab].length,lastPage=Math.max(0,Math.ceil(length/PAGE_SIZE)-1),currentPage=Math.min(page,lastPage),offset=currentPage*PAGE_SIZE;
  const navigate=(next:'groups'|'profiles')=>{setTab(next);setPage(0)};
  return <section className="ob-mi-card" aria-label={`${t.groups} / ${t.profiles}`}>
    <div className="ob-mi-tabs"><button type="button" aria-pressed={tab==='groups'} onClick={()=>navigate('groups')}>{t.groups} ({plan.groups.length})</button><button type="button" aria-pressed={tab==='profiles'} onClick={()=>navigate('profiles')}>{t.profiles} ({plan.profiles.length})</button></div>
    {length===0?<p className="ob-mi-empty">{t.empty}</p>:<div className="ob-mi-scroll" tabIndex={0}>
      {tab==='groups'?<table className="ob-mi-table"><thead><tr><th>{t.row}</th><th>{t.legacyId}</th><th>{t.name}</th><th>{t.disposition}</th><th>{t.payload}</th><th>{t.issues}</th></tr></thead><tbody>
        {plan.groups.slice(offset,offset+PAGE_SIZE).map(g=><tr key={g.sourceRow}><td>{show(g.sourceRow)}</td><td>{show(g.legacyId)}</td><td>{show(g.name)}</td><td><Disposition row={g} t={t}/></td><td>{t.payloads[g.payload]}</td><td><IssueList row={g} t={t}/></td></tr>)}
      </tbody></table>:<table className="ob-mi-table ob-mi-profile-table"><thead><tr><th>{t.row}</th><th>{t.legacyId} / {t.number}</th><th>{t.name}</th><th>{t.group}</th><th>{t.status}</th><th>{t.disposition}</th><th>{t.payload}</th><th>{t.hint}</th><th>{t.mapping} / {t.review}</th><th>{t.issues}</th></tr></thead><tbody>
        {plan.profiles.slice(offset,offset+PAGE_SIZE).map(p=><tr key={p.sourceRow}><td>{show(p.sourceRow)}</td><td>{show(p.legacyId)}<br/>{show(p.legacyNumber)}</td><td>{show(p.name)}</td><td>{t.groupLinks[p.groupLink]}<br/>{show(p.legacyGroupId)}</td><td>{t.statuses[p.status]}</td><td><Disposition row={p} t={t}/></td><td>{t.payloads[p.payload]}</td><td>{show(p.familyHint)}<br/>{show(p.versionHint)}<br/>{t.versionRequests[p.versionRequest]}</td><td>{p.requiresInstalledGenerationMapping?t.required:t.archived}<br/>{t.required}</td><td><IssueList row={p} t={t}/></td></tr>)}
      </tbody></table>}
    </div>}
    <div className="ob-mi-pages"><span>{t.page} {currentPage+1} / {lastPage+1}</span><button type="button" className="ob-mi-btn" disabled={currentPage===0} onClick={()=>setPage(currentPage-1)}>{t.prev}</button><button className="ob-mi-btn" type="button" disabled={currentPage>=lastPage} onClick={()=>setPage(currentPage+1)}>{t.next}</button></div>
  </section>;
}
function PlanReview({plan,t}:{plan:MigrationPlan;t:MigrationLabels}){
  return <div className="ob-mi-result">
    <header className="ob-mi-notice" role="status"><strong>{t.ready}</strong><p>{t.digestNote}</p></header>
    <section className="ob-mi-card"><dl className="ob-mi-digests"><dt>{t.sourceHash}</dt><dd><code>{plan.sourceSHA256}</code></dd><dt>{t.planHash}</dt><dd><code>{plan.planSHA256}</code></dd><dt>{t.sourceBytes}</dt><dd>{plan.sourceBytes}</dd></dl></section>
    <section className="ob-mi-card"><h2>{t.totals}</h2><CountGrid keys={reportKeys} counts={plan.sourceReport} labels={t.report}/></section>
    <section className="ob-mi-card"><h2>{t.outcomes}</h2><CountGrid keys={summaryKeys} counts={plan.summary} labels={t.summary}/><p className="ob-mi-muted">{t.archiveNotice}</p></section>
    <section className="ob-mi-card"><h2>{t.issues}</h2><p className="ob-mi-muted">{t.issueNote}</p><h3>{t.globalIssues}</h3><ul className="ob-mi-global">{plan.globalIssues.map(code=><li key={code}>{t.issue[code]}</li>)}</ul><dl className="ob-mi-issues-grid">{issueCodes.filter(code=>plan.issueCounts[code]).map(code=><div key={code}><dt>{t.issue[code]}</dt><dd>{plan.issueCounts[code]}</dd></div>)}</dl></section>
    <RecordTable plan={plan} t={t}/>
  </div>;
}
export function MigrationPage({binding,locale,onBusyChange}:MigrationPageProps){
  const t=migrationLabels(locale),owner=useRef(binding);
  const [selection,setResult]=useState<Result>({phase:'idle'}),[confirmed,setConfirmed]=useState(false);
  const [groupBusy,setGroupBusy]=useState(false),groupPending=useRef(false);
  const [profileBusy,setProfileBusy]=useState(false),profilePending=useRef(false);
  const [checkBusy,setCheckBusy]=useState(false),checkPending=useRef(false);
  const [groupReview,setGroupReview]=useState(false),groupHeld=useRef(false);
  const [profileReview,setProfileReview]=useState(false),profileHeld=useRef(false);
  const pending=useRef(false),generation=useRef(0),notify=useRef(onBusyChange);notify.current=onBusyChange;
  const bindingCurrent=owner.current===binding,available=bindingCurrent&&typeof binding?.SelectPreviewMigrationPlan==='function';
  const result:Result=bindingCurrent?selection:{phase:'idle'};
  useEffect(()=>{
    // Do not reset the initial checkbox after first paint; reset only if
    // the actual native binding changes, and never carry its result across.
    if(owner.current!==binding){owner.current=binding;setConfirmed(false);setResult({phase:'idle'})}
    return ()=>{generation.current++;if(pending.current){pending.current=false;notify.current?.(false)}};
  },[binding]);
  const select=async(e:FormEvent)=>{
    e.preventDefault();if(!available||!binding||!confirmed||pending.current||groupPending.current||profilePending.current||checkPending.current)return;
    const ticket=++generation.current;
    pending.current=true;setConfirmed(false);setResult({phase:'busy'});notify.current?.(true);
    try{
      // Renderer provides only a deliberate true; native chooser owns the
      // directory selection. No directory path, scan or retry in JS.
      const selected=parseMigrationSelection(await binding.SelectPreviewMigrationPlan(true));
      if(generation.current!==ticket)return;
      setResult(selected.cancelled?{phase:'cancelled'}:{phase:'ready',plan:selected.plan});
    }catch{if(generation.current===ticket)setResult({phase:'failed'})}
    finally{if(generation.current===ticket){pending.current=false;notify.current?.(false)}}
  };
  const busy=result.phase==='busy',locked=busy||groupBusy||profileBusy||checkBusy;
  const nativeGroups=bindingCurrent&&supportsGroupApply(binding)?binding:undefined;
  const nativeProfiles=bindingCurrent&&supportsProfileApply(binding)?binding:undefined;
  const groupCopy=groupApplyLabels(locale),profileCopy=profileApplyLabels(locale);
  const groupBusyChanged=(value:boolean)=>{groupPending.current=value;setGroupBusy(value);notify.current?.(pending.current||value||profilePending.current)};
  const profileBusyChanged=(value:boolean)=>{profilePending.current=value;setProfileBusy(value);notify.current?.(pending.current||value||groupPending.current)};
  const groupReviewChanged=(value:boolean)=>{groupHeld.current=value;setGroupReview(value)};
  const profileReviewChanged=(value:boolean)=>{profileHeld.current=value;setProfileReview(value)};
  const checkBusyChanged=(value:boolean)=>{checkPending.current=value;setCheckBusy(value)};
  const canStartCheck=()=>!pending.current&&!groupPending.current&&!profilePending.current&&!groupHeld.current&&!profileHeld.current;
  const canStartGroup=()=>!checkPending.current&&!pending.current&&!profilePending.current&&!profileHeld.current;
  const canStartProfile=()=>!checkPending.current&&!pending.current&&!groupPending.current&&!groupHeld.current;
  return <section className="ob-migration" aria-labelledby="ob-mi-title" aria-busy={locked}>
    <header className="ob-mi-header"><h1 id="ob-mi-title">{t.title}</h1>{result.phase!=='idle'&&!busy&&<button className="ob-mi-btn" type="button" disabled={locked} onClick={()=>{if(groupPending.current||profilePending.current||pending.current||checkPending.current)return;setConfirmed(false);setResult({phase:'idle'})}}>{t.clear}</button>}</header>
    <p className="ob-mi-muted">{nativeProfiles?profileCopy.preview+(nativeGroups?' '+groupCopy.preview:''):nativeGroups?groupCopy.preview:t.description}</p><form className="ob-mi-card ob-mi-choice" onSubmit={select}>
      <p>{t.scope}</p>
      <label htmlFor="ob-mi-confirm"><input id="ob-mi-confirm" type="checkbox" checked={bindingCurrent&&confirmed} disabled={!available||locked} onChange={e=>setConfirmed(e.target.checked)}/><span>{t.confirm}</span></label>
      <div className="ob-mi-actions"><button className="ob-mi-btn ob-mi-primary" type="submit" disabled={!available||!confirmed||locked}>{busy?t.busy:t.select}</button></div>
    </form>
    <MetadataSQLiteCheckPanel binding={bindingCurrent?binding:undefined} locale={locale} externallyBusy={busy||groupBusy||profileBusy||groupReview||profileReview} canStart={canStartCheck} onBusyChange={checkBusyChanged}/>
    {!available&&<p role="status" className="ob-mi-notice">{t.unavailable}</p>}
    {busy&&<p role="status" className="ob-mi-notice">{t.busy}</p>}
    {result.phase==='cancelled'&&<p role="status" className="ob-mi-notice">{t.cancelled}</p>}
    {result.phase==='failed'&&<p role="alert" className="ob-mi-notice ob-mi-warning">{t.failed}</p>}
    {result.phase==='ready'&&<><PlanReview plan={result.plan} t={nativeProfiles?{...t,archiveNotice:profileCopy.planOnly,ready:groupCopy.planReady,digestNote:groupCopy.checksum}:nativeGroups?{...t,archiveNotice:groupCopy.only,ready:groupCopy.planReady,digestNote:groupCopy.checksum}:t}/>
      {nativeGroups&&result.plan.summary.groupCandidates>0&&<GroupApplyPanel key={'groups:'+result.plan.sourceSHA256+result.plan.planSHA256} binding={nativeGroups} plan={result.plan} locale={locale} onBusyChange={groupBusyChanged} onReviewChange={groupReviewChanged} externallyBusy={profileBusy||profileReview||checkBusy} canStart={canStartGroup}/>}
      {nativeProfiles&&eligibleSources(result.plan).length>0&&<ProfileApplyPanel key={'profile:'+result.plan.sourceSHA256+result.plan.planSHA256} binding={nativeProfiles} plan={result.plan} locale={locale} onBusyChange={profileBusyChanged} onReviewChange={profileReviewChanged} externallyBusy={groupBusy||groupReview||checkBusy} canStart={canStartProfile}/>}</>}
  </section>;
}
