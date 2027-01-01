import {useEffect,useRef,useState} from 'react';
import type {MigrationPlan} from './model';
import {eligibleSources,isMappingConflict,makeTarget,parseTargetInventory,readProfileInspection,readProfileReview,verifyActiveInventory,readReceipt,verifyCreated,verifyPrevious,type EligibleSource,type NativeProfileApply,type ProfileReceipt,type ProfileReview} from './profileApply';
import {profileApplyLabels} from './profileApplyLabels';
import {migrationLabels} from './labels';
import type {Group} from '../profiles/data';
import type {VersionGeneration} from '../profiles/versionData';
type Props={binding:NativeProfileApply;plan:MigrationPlan;locale:string;onBusyChange:(busy:boolean)=>void;onReviewChange:(held:boolean)=>void;externallyBusy:boolean;canStart:()=>boolean};
type View={phase:'idle'|'loading'|'checking'|'writing'|'cancelled'|'failed'|'uncertain'|'conflict'}|{phase:'mapping';source:EligibleSource;groups:Group[];generations:VersionGeneration[]}|{phase:'review';review:ProfileReview}|{phase:'done';receipt:ProfileReceipt};
function discard(binding:NativeProfileApply,ticket:string){try{void binding.CancelPreviewMigrationProfile(ticket).catch(()=>{})}catch{}}
const emptyChoice='__none__';
export function ProfileApplyPanel({binding,plan,locale,onBusyChange,onReviewChange,externallyBusy,canStart}:Props){
  const t=profileApplyLabels(locale),common=migrationLabels(locale),candidates=eligibleSources(plan);
  const [view,setView]=useState<View>({phase:'idle'}),[sourceKey,setSourceKey]=useState('');
  const [name,setName]=useState(''),[groupChoice,setGroupChoice]=useState(emptyChoice),[family,setFamily]=useState(''),[generationKey,setGenerationKey]=useState(''),[accept,setAccept]=useState(false),[consent,setConsent]=useState(false);
  const owner=useRef({binding,plan}),active=useRef(0),locked=useRef(false),held=useRef<string|null>(null),initialActive=useRef(new Set<string>()),notify=useRef(onBusyChange),notifyReview=useRef(onReviewChange);
  notify.current=onBusyChange;notifyReview.current=onReviewChange;
  const resetChoices=()=>{setName('');setGroupChoice(emptyChoice);setFamily('');setGenerationKey('');setAccept(false);setConsent(false)};
  useEffect(()=>{
    if(owner.current.binding!==binding||owner.current.plan!==plan){owner.current={binding,plan};setView({phase:'idle'});setSourceKey('');resetChoices()}
    return()=>{++active.current;if(held.current)discard(binding,held.current);held.current=null;notifyReview.current(false);if(locked.current){locked.current=false;notify.current(false)}};
  },[binding,plan]);
  const start=()=>{locked.current=true;notify.current(true);return ++active.current};
  const finish=(serial:number)=>{if(active.current===serial){locked.current=false;notify.current(false)}};
  const currentSource=candidates.find(row=>row.sourceRow===sourceKey);
  const load=async()=>{
    if(!currentSource||locked.current||held.current||!canStart()||view.phase!=='idle')return;
    const source=currentSource,serial=start();resetChoices();setView({phase:'loading'});
    try{
      // Ordinary public inventory read initializes the existing isolated
      // preview store. History inspection itself cannot create a store or a
      // ticket and does not need any installed browser generation.
      initialActive.current=verifyActiveInventory(await binding.ListProfiles());
      if(active.current!==serial)return;
      const prior=readProfileInspection(await binding.InspectPreviewMigrationProfile(plan.sourceSHA256,plan.planSHA256,source.sourceRow,source.legacyId),plan,source);
      if(active.current!==serial)return;
      if(prior){
        try{await readPrevious(prior);if(active.current===serial)setView({phase:'done',receipt:prior})}
        catch{if(active.current===serial)setView({phase:'uncertain'})}
        return;
      }
      const [groups,kernels]=await Promise.all([binding.ListGroups(),binding.ListInstalledKernels()]);
      const inventory=parseTargetInventory(groups,kernels,source);
      if(active.current===serial)setView({phase:'mapping',source,...inventory});
    }catch{if(active.current===serial)setView({phase:'failed'})}finally{finish(serial)}
  };
  const readPrevious=async(receipt:ProfileReceipt)=>{const [a,b]=await Promise.all([binding.ListProfiles(),binding.ListArchivedPreviewProfiles()]);verifyPrevious(a,b,receipt)};
  const mapping=view.phase==='mapping'?view:undefined;
  const chosenGroup=mapping?(groupChoice===''?null:mapping.groups.find(g=>g.id===groupChoice)):undefined;
  const generation=mapping?.generations.find(g=>g.key===generationKey);
  const draft=mapping&&family===mapping.source.familyHint?makeTarget(mapping.source,name,chosenGroup,generation,accept):null;
  const review=async()=>{
    if(!mapping||!draft||!generation||chosenGroup===undefined||locked.current||held.current||!canStart())return;
    const source=mapping.source,serial=start();setConsent(false);setView({phase:'checking'});
    try{
      const result=readProfileReview(await binding.ReviewPreviewMigrationProfile(plan.sourceSHA256,plan.planSHA256,source.sourceRow,source.legacyId,draft),plan,source,draft,chosenGroup,generation);
      if(active.current!==serial){if(result.review)discard(binding,result.review.ticket);return}
      if(result.previous){
        try{await readPrevious(result.previous);if(active.current===serial)setView({phase:'done',receipt:result.previous})}
        catch{if(active.current===serial)setView({phase:'uncertain'})}
        return;
      }
      const r=result.review;held.current=r.ticket;notifyReview.current(true);setView({phase:'review',review:r});
    }catch{if(active.current===serial)setView({phase:'failed'})}finally{finish(serial)}
  };
  const cancel=()=>{
    if(locked.current||!canStart())return;
    const ticket=held.current;held.current=null;notifyReview.current(false);setConsent(false);if(ticket)discard(binding,ticket);
    setView({phase:'cancelled'});
  };
  const apply=async()=>{
    if(view.phase!=='review'||!consent||locked.current||!canStart()||held.current!==view.review.ticket)return;
    const r=view.review,serial=start();held.current=null;notifyReview.current(false);setConsent(false);setView({phase:'writing'});
    try{
      let wire:unknown;try{wire=await binding.ApplyPreviewMigrationProfile(r.ticket,r.reviewSHA256,true)}catch(e){if(active.current===serial)setView({phase:isMappingConflict(e)?'conflict':'uncertain'});return}
      const receipt=readReceipt(wire,plan,r.source);
      if(active.current!==serial)return;
      if(receipt.previouslyImported)await readPrevious(receipt);
      else{if(initialActive.current.has(receipt.targetProfileId))throw Error('Previously present profile');verifyCreated(await binding.ListProfiles(),receipt,r)}
      if(active.current===serial)setView({phase:'done',receipt});
    }catch{if(active.current===serial)setView({phase:'uncertain'})}finally{finish(serial)}
  };
  const working=['loading','checking','writing'].includes(view.phase),familyName=(v:'chromium'|'firefox')=>v==='chromium'?t.chromium:t.firefox;
  const sourceDetails=(s:EligibleSource)=><dl className="ob-mi-digests">
    <dt>{t.sourceRow}</dt><dd><bdi>{s.sourceRow}</bdi></dd><dt>{t.legacyID}</dt><dd><bdi>{s.legacyId}</bdi></dd>
    <dt>{t.oldName}</dt><dd><bdi>{s.name}</bdi></dd><dt>{t.oldFamily}</dt><dd>{familyName(s.familyHint)}</dd>
    <dt>{common.group}</dt><dd>{common.groupLinks[s.groupLink]} {s.legacyGroupId&&<bdi>· {s.legacyGroupId}</bdi>}</dd>
    <dt>{common.hint}</dt><dd>{common.versionRequests[s.versionRequest]} {s.versionHint&&<bdi>· {s.versionHint}</bdi>}</dd>
  </dl>;
  return <section className="ob-mi-card ob-mi-choice ob-mi-profile-apply" aria-labelledby="ob-mi-profile-apply-title" aria-busy={working}>
    <h2 id="ob-mi-profile-apply-title">{t.title}</h2><p>{t.scope}</p>
    {view.phase==='idle'&&<>
      <label htmlFor="ob-mi-profile-row">{t.source}</label><select id="ob-mi-profile-row" value={sourceKey} disabled={externallyBusy} onChange={e=>setSourceKey(e.target.value)}>
        <option value="">{t.chooseSource}</option>{candidates.map(row=><option key={row.sourceRow} value={row.sourceRow}>{row.sourceRow} · {row.legacyId} · {row.name}</option>)}
      </select>
      {currentSource&&sourceDetails(currentSource)}
      <button className="ob-mi-btn" type="button" disabled={!currentSource||externallyBusy} onClick={()=>void load()}>{t.choose}</button>
    </>}
    {working&&<p role="status">{view.phase==='loading'?t.sourceWorking:view.phase==='checking'?t.rechecking:t.writing}</p>}
    {mapping&&<>
      <h3>{t.mapping}</h3>{sourceDetails(mapping.source)}
      <label htmlFor="ob-mi-profile-name">{t.name}</label><input id="ob-mi-profile-name" type="text" value={name} onChange={e=>setName(e.target.value)} disabled={externallyBusy} autoComplete="off"/>
      <label htmlFor="ob-mi-profile-group">{t.group}</label><select id="ob-mi-profile-group" value={groupChoice} onChange={e=>setGroupChoice(e.target.value)} disabled={externallyBusy}>
        <option value={emptyChoice}>{t.none}</option><option value="">{t.ungrouped}</option>{mapping.groups.map(g=><option value={g.id} key={g.id}>{g.name} · {g.id.slice(0,8)}</option>)}
      </select>
      <label htmlFor="ob-mi-profile-family">{t.family}</label><select id="ob-mi-profile-family" value={family} onChange={e=>{setFamily(e.target.value);setGenerationKey('');setAccept(false)}} disabled={externallyBusy}>
        <option value="">{t.none}</option><option value={mapping.source.familyHint}>{familyName(mapping.source.familyHint)}</option>
      </select>
      <label htmlFor="ob-mi-profile-generation">{t.generation}</label><select id="ob-mi-profile-generation" value={generationKey} disabled={!family||externallyBusy} onChange={e=>{setGenerationKey(e.target.value);setAccept(false)}}>
        <option value="">{t.none}</option>{mapping.generations.map(g=><option value={g.key} key={g.key}>{g.tag} · {g.sha256.slice(0,16)}</option>)}
      </select>
      {!mapping.generations.length&&<p role="status">{t.noKernels}</p>}
      {generation&&<dl className="ob-mi-digests"><dt>{t.digest}</dt><dd><code>{generation.sha256}</code></dd></dl>}
      {generation&&generation.channel!=='stable'&&<label><input id="ob-mi-profile-prerelease" type="checkbox" checked={accept} onChange={e=>setAccept(e.target.checked)} disabled={externallyBusy}/><span>{t.prerelease}</span></label>}
      <div className="ob-mi-actions"><button className="ob-mi-btn" type="button" disabled={externallyBusy} onClick={cancel}>{t.cancel}</button>
        <button className="ob-mi-btn ob-mi-primary" type="button" disabled={!draft||externallyBusy} onClick={()=>void review()}>{t.recheck}</button></div>
    </>}
    {view.phase==='review'&&<>
      <h3>{t.review}</h3>{sourceDetails(view.review.source)}
      <dl className="ob-mi-digests"><dt>{t.name}</dt><dd><bdi>{view.review.target.name}</bdi></dd>
        <dt>{t.group}</dt><dd>{view.review.target.groupId?<bdi>{view.review.target.groupName} · {view.review.target.groupId}</bdi>:t.ungrouped}</dd>
        <dt>{t.groupRevision}</dt><dd>{view.review.target.groupRevision}</dd><dt>{t.family}</dt><dd>{familyName(view.review.target.family)}</dd>
        <dt>{t.generation}</dt><dd><bdi>{view.review.target.kernel} · {view.review.target.tag}</bdi></dd>
        <dt>{t.digest}</dt><dd><code>{view.review.target.sha256}</code></dd><dt>{t.tree}</dt><dd><code>{view.review.target.treeSHA256}</code></dd>
        <dt>{t.manifest}</dt><dd><code>{view.review.reviewSHA256}</code></dd>
      </dl>
      {view.review.target.acceptPrerelease&&<p>{t.prerelease}</p>}
      <label><input id="ob-mi-profile-consent" type="checkbox" checked={consent} disabled={externallyBusy} onChange={e=>setConsent(e.target.checked)}/><span>{t.consent}</span></label>
      <div className="ob-mi-actions"><button className="ob-mi-btn" type="button" disabled={externallyBusy} onClick={cancel}>{t.cancel}</button>
        <button className="ob-mi-btn ob-mi-primary" type="button" disabled={!consent||externallyBusy} onClick={()=>void apply()}>{t.apply}</button></div>
    </>}
    {view.phase==='cancelled'&&<p role="status">{t.cancelled}</p>}
    {view.phase==='failed'&&<p role="alert" className="ob-mi-warning">{t.sourceFailed}</p>}
    {view.phase==='conflict'&&<p role="alert" className="ob-mi-warning">{t.conflict}</p>}
    {view.phase==='uncertain'&&<p role="alert" className="ob-mi-warning">{t.uncertain}</p>}
    {view.phase==='done'&&<div className="ob-mi-notice" role={view.receipt.durabilityUncertain?'alert':'status'}>
      <strong>{view.receipt.previouslyImported?t.already:t.created}</strong>
      <p>{t.target}: <bdi>{view.receipt.targetProfileId}</bdi></p>
      {view.receipt.previewNumber!==undefined&&<p>{t.previewNumber}: <bdi>#{view.receipt.previewNumber}</bdi></p>}
      {view.receipt.previouslyImported&&<><p>{view.receipt.status==='archived'?t.archived:view.receipt.status==='missing'?t.missing:t.active}</p>
        {!view.receipt.exactSource&&<p>{t.differentSource}</p>}</>}
      {view.receipt.durabilityUncertain&&<p className="ob-mi-warning">{t.durability}</p>}
    </div>}
    {['cancelled','failed','uncertain','conflict','done'].includes(view.phase)&&<button className="ob-mi-btn" type="button" disabled={externallyBusy} onClick={()=>{if(!canStart()||locked.current)return;setSourceKey('');resetChoices();setView({phase:'idle'})}}>{t.newReview}</button>}
  </section>;
}
