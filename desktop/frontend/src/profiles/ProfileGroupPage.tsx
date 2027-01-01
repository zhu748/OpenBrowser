import {useEffect,useLayoutEffect,useMemo,useRef,useState,type FormEvent,type RefObject} from 'react';
import {countByGroup,searchGroups,searchProfiles,type ProfileBinding,type Profile,type Group} from './data';
import {labels,type Labels} from './labels';
import {useSnapshot,type SnapshotController} from './useSnapshot';
import {DraftEditor} from './DraftEditor';
import {mutationLabels} from './mutationLabels';
import {supportsMutation,type DraftKind,type Outcome} from './mutation';
import {usePreviewProcesses,type ProcessController} from './usePreviewProcesses';
import {ProcessActionCell} from './ProcessActionCell';
import {processLabels} from './processLabels';
import {activeStatus} from './processData';
import {VersionManager} from './VersionManager';
import {supportsVersionManagement} from './versionData';
import {versionLabels} from './versionLabels';
import {backupLabels} from './backupLabels';
import {supportsManualBackup} from './manualBackup';
import {EmptyProfileIllustration} from './EmptyProfileIllustration';
import {canSetFavorite,knowsFavorites,sameObservedProfile} from './favorite';
import {favoriteLabels} from './favoriteLabels';
import {useFavoriteMutation} from './useFavoriteMutation';
import {canSetRemark,knowsRemarks} from './remark';
import {remarkLabels} from './remarkLabels';
import {RemarkEditor} from './RemarkEditor';
import {useRemarkMutation} from './useRemarkMutation';

export type Section = 'profiles'|'groups';
export type ProfileStats={profileCount?:number;runningCount?:number};
export type ProfileGroupPageProps={binding?:ProfileBinding;section:Section;locale:string;onMutationBusyChange?:(busy:boolean)=>void;createProfileRequest?:number;onStats?:(stats:ProfileStats)=>void;active?:boolean};
const PAGE_SIZES=[10,20,50] as const;
function RefreshIcon(){return <svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20.4 12a8.4 8.4 0 1 1-2.5-5.9M20 3v6h-6"/></svg>}
function SearchIcon(){return <svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg>}
function BookmarkIcon({selected}:{selected:boolean}){return <svg width="15" height="15" viewBox="0 0 24 24" fill={selected?"currentColor":"none"} stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true"><path d="M6 3h12v18l-6-4-6 4z"/></svg>}
function NoteIcon({filled}:{filled:boolean}){return <svg width="15" height="15" viewBox="0 0 24 24" fill={filled?'currentColor':'none'} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 3h9l4 4v14H6z"/><path d="M15 3v5h4" fill="none"/>{!filled&&<path d="M9 12h7m-3.5-3.5v7"/>}</svg>}
function NoteEyeIcon({visible}:{visible:boolean}){return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 12s3-6 9-6 9 6 9 6-3 6-9 6-9-6-9-6Z"/><circle cx="12" cy="12" r="2.5"/>{!visible&&<path d="m4 4 16 16"/>}</svg>}
function GroupIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinejoin="round" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Z M3 12l9 5 9-5M3 16l9 5 9-5"/></svg>}
export function ProfileGroupPage(props:ProfileGroupPageProps) {
  // A lightweight, persistent controller supplies honest shell counts before
  // either records page is visited. Keep process/recovery observations and
  // unresolved writes alive across navigation; only the heavy list DOM is lazy.
  const active=props.active??true,[visited,setVisited]=useState(active);
  const processes=usePreviewProcesses(props.binding,props.onMutationBusyChange);
  const metadata=useSnapshot(props.binding),handledCreateRequest=useRef(0);
  const route=useRef({active,section:props.section,binding:props.binding});
  const transitioning=active&&route.current.binding===props.binding&&(!route.current.active||route.current.section!==props.section);
  // Expired snapshots on a real route transition must not be editable or
  // count as a fresh observation before the layout effect starts its read.
  const view:SnapshotController=transitioning&&metadata.phase==='ready'&&!metadata.fresh?{...metadata,phase:'loading'}:metadata;
  useLayoutEffect(()=>{
    const previous=route.current;route.current={active,section:props.section,binding:props.binding};
    if(active){setVisited(true);if(previous.binding===props.binding&&(!previous.active||previous.section!==props.section))void metadata.ensureFresh();}
  },[active,props.section,props.binding,metadata.ensureFresh]);
  const {snapshot,phase}=view;
  const statsCallback=useRef(props.onStats);statsCallback.current=props.onStats;
  const stats=useMemo<ProfileStats>(()=>{
    if(phase!=='ready'||!snapshot)return {};
    const knownIDs=new Set(snapshot.profiles.map(row=>row.id));
    const active=[...processes.rows.values()].filter(activeStatus);
    const knownRunning=processes.phase==='ready'&&(processes.recoveryPhase==='ready'||processes.recoveryPhase==='unavailable')&&processes.recoveries.size===0&&!processes.pending&&processes.uncertain.size===0&&![...processes.rows.values()].some(row=>row.cleanupUnconfirmed)&&active.every(row=>knownIDs.has(row.profileId));
    return {profileCount:snapshot.profiles.length,...(knownRunning?{runningCount:active.length}:{})};
  },[phase,snapshot,processes.phase,processes.recoveryPhase,processes.recoveries,processes.pending,processes.rows,processes.uncertain]);
  useEffect(()=>{statsCallback.current?.(stats);},[stats.profileCount,stats.runningCount]);
  // Preserve drafts/search/detail after first visit, but reset per-section
  // view state as before when switching between profiles and groups.
  return active||visited?<RecordSection key={props.section} {...props} metadata={view} processes={processes} handledCreateRequest={handledCreateRequest}/>:null;
}
function RecordSection({binding,section,locale,onMutationBusyChange,processes,createProfileRequest,metadata,handledCreateRequest}:ProfileGroupPageProps&{processes:ProcessController;metadata:SnapshotController;handledCreateRequest:RefObject<number>}){
  const t=labels(locale),m=mutationLabels(locale),pt=processLabels(locale),vt=versionLabels(locale),bt=backupLabels(locale),ft=favoriteLabels(locale),rt=remarkLabels(locale);
  const {snapshot,phase,refresh}=metadata;
  const [draft,setDraft]=useState(''), [query,setQuery]=useState('');
  const [groupSelection,setGroupSelection]=useState<string|null>(null),[favoritesOnly,setFavoritesOnly]=useState(false);
  const favoriteAction=useFavoriteMutation(binding,refresh,onMutationBusyChange),remarkAction=useRemarkMutation(binding,refresh,onMutationBusyChange);
  const [showRemarks,setShowRemarks]=useState(true),[remarkEditor,setRemarkEditor]=useState<{binding?:ProfileBinding;row:Profile;editable:boolean}|null>(null);
  const shownRemarkEditor=remarkEditor?.binding===binding?remarkEditor:null;
  useEffect(()=>{setRemarkEditor(null)},[binding]);
  const [detail,setDetail]=useState<Group|null>(null);
  const [editor,setEditor]=useState<DraftKind|null>(null),[mutationBusy,setMutationBusy]=useState(false),[outcome,setOutcome]=useState<Outcome|null>(null);
  const [createUnavailable,setCreateUnavailable]=useState(false);
  const [versionDraft,setVersionDraft]=useState<{binding?:ProfileBinding;row:Profile}|null>(null);
  const versionEditor=versionDraft?.binding===binding?versionDraft?.row??null:null;
  const setVersionEditor=(row:Profile|null)=>setVersionDraft(row?{binding,row}:null);
  useEffect(()=>{setVersionDraft(null)},[binding]);
  const [requestedPage,setPage]=useState(1), [size,setSize]=useState<number>(10);
  const showProfiles=section==='profiles'||detail!==null;
  const byGroup=useMemo(()=>new Map(snapshot?.groups.map(g=>[g.id,g.name])??[]),[snapshot]);
  const groupCounts=useMemo(()=>countByGroup(snapshot?.profiles??[]),[snapshot]);
  // A group removed during a refresh is explicitly unavailable, not converted to "all".
  const currentGroup=detail?.id??groupSelection;
  const favoritesKnown=useMemo(()=>knowsFavorites(snapshot,binding),[snapshot,binding]);
  const remarksKnown=useMemo(()=>knowsRemarks(snapshot,binding),[snapshot,binding]);
  const anyKnownRemark=remarksKnown||!!snapshot?.profiles.some(p=>typeof p.remark==='string');
  const profiles=useMemo(()=>snapshot&&showProfiles?searchProfiles(snapshot,query,currentGroup,remarksKnown).filter(row=>!favoritesOnly||favoritesKnown&&row.favorite===true):[],[snapshot,showProfiles,query,currentGroup,favoritesOnly,favoritesKnown,remarksKnown]);
  const groups=useMemo(()=>snapshot&&!showProfiles?searchGroups(snapshot,query):[],[snapshot,showProfiles,query]);
  const listKnown=!!snapshot&&(!showProfiles||!favoritesOnly||favoritesKnown);
  const total=showProfiles?profiles.length:groups.length;
  const pages=Math.max(1,Math.ceil(total/size)),page=Math.min(requestedPage,pages);
  useEffect(()=>{if(requestedPage!==page)setPage(page)},[requestedPage,page]);
  const from=(page-1)*size;
  const visible=showProfiles?profiles.slice(from,from+size):groups.slice(from,from+size);
  const unavailable=phase==='unavailable';
  const busy=phase==='loading'||phase==='idle';
  const missingGroup=currentGroup!==null && currentGroup!=='' && snapshot!==undefined && !byGroup.has(currentGroup);
  const disabled={disabled:true,title:t.unavailable};
  const selectGroup=(id:string|null)=>{setGroupSelection(id);setPage(1);};
  const search=(e:FormEvent)=>{e.preventDefault();setQuery(draft);setPage(1);};
  const detailTitle=detail?(byGroup.get(detail.id)??t.unknownGroup):undefined;
  const clearQuery=()=>{setDraft('');setQuery('');setPage(1);};
  const openGroup=(g:Group)=>{setDetail(g);selectGroup(null);setFavoritesOnly(false);clearQuery();};
  const closeGroup=()=>{setDetail(null);setFavoritesOnly(false);clearQuery();};
  const emptyState=phase==='ready'&&listKnown&&total===0;
  const createKind:DraftKind=showProfiles?{kind:'profile',initialGroup:currentGroup??''}:{kind:'group'};
  const actionBusy=mutationBusy||!!processes.pending||!!favoriteAction.pending||!!remarkAction.pending;
  const viewLocked=actionBusy||!!shownRemarkEditor;
  const editable=!!snapshot&&phase==='ready'&&!viewLocked&&!versionEditor;
  const canCreate=editable&&!missingGroup&&supportsMutation(binding,createKind);
  const favoriteFilterReady=favoritesKnown&&phase==='ready'&&!viewLocked&&!editor&&!versionEditor;
  const selectFavorites=(only:boolean)=>{if(viewLocked||editor||versionEditor||only&&!favoriteFilterReady)return;setFavoritesOnly(only);setPage(1);};
  const toggleFavorite=(row:Profile)=>{
    if(!editable||!favoritesKnown||editor||!canSetFavorite(binding,row)||!snapshot?.profiles.some(p=>sameObservedProfile(p,row)))return;
    void favoriteAction.run(row,!row.favorite);
  };
  const noteCanEdit=(row:Profile)=>editable&&remarksKnown&&!editor&&canSetRemark(binding,row);
  const noteCanView=(row:Profile)=>!viewLocked&&!editor&&!versionEditor&&phase==='ready'&&typeof row.remark==='string'&&(row.remark.length>0||noteCanEdit(row));
  const openRemark=(row:Profile)=>{if(noteCanView(row))setRemarkEditor({binding,row,editable:noteCanEdit(row)});};
  const remarkSafe=!!shownRemarkEditor&&phase==='ready'&&!!snapshot?.profiles.some(p=>sameObservedProfile(p,shownRemarkEditor.row));
  const submitRemark=async(wanted:string)=>{
    if(!shownRemarkEditor?.editable||!remarkSafe||!remarksKnown||actionBusy||editor||versionEditor||!canSetRemark(binding,shownRemarkEditor.row))return;
    const selected=shownRemarkEditor,result=await remarkAction.run(selected.row,wanted);
    if(result)setRemarkEditor(current=>current===selected?null:current);
  };
  const openEditor=(kind:DraftKind)=>{if(editable&&supportsMutation(binding,kind)){setOutcome(null);setCreateUnavailable(false);setEditor(kind);}};
  const busyChange=(value:boolean)=>{setMutationBusy(value);onMutationBusyChange?.(value);};
  const done=(result:Outcome)=>{setEditor(null);setOutcome(result);void refresh();};
  const supportsAny=!!(binding?.CreatePreviewProfile||binding?.CreatePreviewGroup||binding?.RenamePreviewProfile||binding?.RenamePreviewGroup||binding?.SetPreviewProfileFavorite||binding?.SetPreviewProfileRemark);
  // The header create action is an intent to open the draft, never a write.
  // It is consumed at most once across record sections (and the outer shell).
  useEffect(()=>{
    if(section!=='profiles'||typeof createProfileRequest!=='number'||!Number.isSafeInteger(createProfileRequest)||createProfileRequest<=handledCreateRequest.current)return;
    if(phase==='loading'||phase==='idle')return;
    handledCreateRequest.current=createProfileRequest;
    if(editor||versionEditor||shownRemarkEditor)return; // Preserve the user's already-open draft or staged operation.
    if(canCreate){setOutcome(null);setCreateUnavailable(false);setFavoritesOnly(false);setPage(1);setEditor({kind:'profile',initialGroup:currentGroup??''});}
    else setCreateUnavailable(true);
  },[section,createProfileRequest,handledCreateRequest,phase,canCreate,editor,versionEditor,shownRemarkEditor,currentGroup]);

  // Version changes require a fresh metadata revision, an observed stopped
  // supervisor state, and a successful persisted recovery scan. Backend
  // independently holds the data-directory lease throughout the operation.
  const versionSafe=(row:Profile)=>{
    const latest=snapshot?.profiles.find(p=>p.id===row.id);
    return phase==='ready'&&!!latest&&sameObservedProfile(latest,row)&&processes.enabled&&processes.phase==='ready'&&processes.recoveryPhase==='ready'&&!processes.pending&&!processes.recoveries.has(row.id)&&!processes.uncertain.has(row.id)&&!activeStatus(processes.rows.get(row.id))&&!processes.rows.get(row.id)?.cleanupUnconfirmed;
  };



  const searchLabel=showProfiles&&remarksKnown?rt.search:t.search;
  const searchField=<label className="ob-rec-search"><SearchIcon/><input aria-label={searchLabel} placeholder={searchLabel} value={draft} onChange={e=>{setDraft(e.target.value);setQuery(e.target.value);setPage(1);}} disabled={unavailable||viewLocked}/></label>;
  return <section className="ob-records" aria-label={showProfiles?t.profiles:t.groups}>
    {showProfiles?<header className="ob-rec-tabs">
      {detail&&<button className="ob-rec-btn" disabled={viewLocked} onClick={closeGroup}>{t.back}</button>}
      <h1 className={!favoritesOnly?"ob-rec-active-tab":undefined}><button type="button" className="ob-rec-all-tab" aria-pressed={!favoritesOnly} disabled={viewLocked||!!editor||!!versionEditor} onClick={()=>selectFavorites(false)}>{detailTitle??t.allProfiles}</button></h1>
      <button type="button" className={"ob-rec-tab"+(favoritesOnly?" ob-rec-active-tab":"")} aria-pressed={favoritesOnly} disabled={!favoriteFilterReady} title={favoriteFilterReady?undefined:ft.unavailable} onClick={()=>selectFavorites(true)}>{t.favorite}</button>
      {[t.opened,t.transfer,t.trash].map(label=><button className="ob-rec-tab" key={label} {...disabled}>{label}</button>)}
    </header>:<header className="ob-rec-group-header"><h1>{t.groups}</h1><form className="ob-rec-group-search" onSubmit={search}>{searchField}</form><button className="ob-rec-btn ob-rec-primary" disabled={!canCreate} onClick={()=>openEditor(createKind)}>＋ {t.newGroup}</button><button className="ob-rec-btn ob-rec-icon-btn" aria-label={t.refresh} title={t.refresh} disabled={busy||unavailable||viewLocked} onClick={()=>void refresh()}><RefreshIcon/></button></header>}
    {showProfiles&&<form className="ob-rec-toolbar" onSubmit={search}>
      <button className="ob-rec-btn ob-rec-quick" type="button" disabled={!canCreate||favoritesOnly} title={canCreate&&!favoritesOnly?m.newProfile:t.unavailable} onClick={()=>openEditor(createKind)}>{t.quick}</button>
      {searchField}
      {!detail&&<label className="ob-rec-filter">{t.filter}<select aria-label={t.filterByGroup} disabled={unavailable||!snapshot||viewLocked} value={currentGroup??'*'} onChange={e=>selectGroup(e.target.value==='*'?null:e.target.value)}>
        <option value="*">{t.allGroups}</option><option value="">{t.unassigned}</option>
        {missingGroup&&currentGroup&&<option value={currentGroup}>{t.unknownGroup}</option>}
        {snapshot?.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select></label>}
      <button className="ob-rec-btn ob-rec-icon-btn ob-rec-right" aria-label={t.refresh} title={t.refresh} type="button" disabled={busy||unavailable||viewLocked} onClick={()=>void refresh()}><RefreshIcon/></button>
    </form>}
    {showProfiles&&processes.recoveryPhase==='error'&&<p role="alert" className="ob-rec-error">{pt.markerReadFailed}</p>}
    {showProfiles&&processes.phase==='error'&&<p role="alert" className="ob-rec-error">{pt.readFailed}</p>}
    {showProfiles&&processes.stale&&<p role="alert" className="ob-rec-error">{pt.stale}</p>}
    {createUnavailable&&<p className="ob-rec-error" role="alert">{m.creationUnavailable}</p>}
    {outcome&&<p className={outcome==='saved'?'ob-rec-notice':'ob-rec-error'} role={outcome==='saved'?'status':'alert'}>{m[outcome]}</p>}
    {favoriteAction.pending&&<p className="ob-rec-notice" role="status">{ft.saving}</p>}
    {favoriteAction.outcome&&<p className={favoriteAction.outcome==='saved'?'ob-rec-notice':'ob-rec-error'} role={favoriteAction.outcome==='saved'?'status':'alert'}>{ft[favoriteAction.outcome]}</p>}
    {remarkAction.pending&&<p className="ob-rec-notice" role="status">{rt.saving}</p>}
    {remarkAction.outcome&&<p className={remarkAction.outcome==='saved'?'ob-rec-notice':'ob-rec-error'} role={remarkAction.outcome==='saved'?'status':'alert'}>{rt[remarkAction.outcome]}</p>}
    {busy&&snapshot&&<p className="ob-rec-notice" role="status">{t.loading}</p>}
    {phase==='error'&&snapshot&&<p className="ob-rec-error" role="alert">{t.readStale}</p>}
    <div className="ob-rec-table-scroll" aria-busy={busy}>
      <table className="ob-rec-table" aria-label={showProfiles?t.profiles:t.groups}>
        <thead><tr>{showProfiles?
            [t.number,t.profileName,t.operation,t.remark,t.tags,t.project,t.lastOpened,t.other].map((x,i)=><th key={i} scope="col">{i===3&&anyKnownRemark?<span className="ob-rec-note-header">{x}<button type="button" className="ob-rec-note-eye" aria-label={showRemarks?rt.hide:rt.show} title={showRemarks?rt.hide:rt.show} aria-pressed={showRemarks} disabled={viewLocked} onClick={()=>setShowRemarks(v=>!v)}><NoteEyeIcon visible={showRemarks}/></button></span>:x}</th>):
            [t.groupInfo,t.operation,t.groupCount,t.other].map((x,i)=><th key={i} scope="col">{x}</th>)}</tr></thead>
        <tbody>{showProfiles?(visible as Profile[]).map(row=><tr key={row.id}>
          <td>{t.notKnown}</td><th scope="row"><span className="ob-rec-name">{row.name}</span><small title={t.version} className="ob-rec-version">{row.family==='chromium'?'Chromium':'Firefox'} {row.version}</small></th>
          <td><ProcessActionCell row={row} controller={processes} t={pt} locked={mutationBusy||!!favoriteAction.pending||!!remarkAction.pending||!!shownRemarkEditor||!!editor||!!versionEditor} profileReady={phase==='ready'} refreshProfiles={()=>void refresh()}/></td>
          <td>{typeof row.remark==='string'&&(row.remark.length>0||canSetRemark(binding,row))?<div className="ob-rec-note-cell"><button type="button" className={'ob-rec-btn ob-rec-icon-btn ob-rec-note-icon'+(row.remark?' ob-rec-note-filled':'')} aria-label={noteCanEdit(row)?(row.remark?rt.edit:rt.add):rt.view} title={noteCanView(row)?(noteCanEdit(row)?(row.remark?rt.edit:rt.add):rt.view):rt.unavailable} disabled={!noteCanView(row)} onClick={()=>openRemark(row)}><NoteIcon filled={row.remark.length>0}/></button>{showRemarks&&row.remark!==''&&<span className="ob-rec-note-preview"><bdi>{row.remark}</bdi></span>}</div>:t.notKnown}</td><td>{t.notKnown}</td>
          <td><span className="ob-rec-group-chip"><GroupIcon/>{row.groupId===''?t.unassigned:(byGroup.get(row.groupId)??t.unknownGroup)}</span></td>
          <td>{t.notKnown}</td><td>{typeof row.favorite==='boolean'&&<button type="button" className="ob-rec-btn ob-rec-icon-btn ob-rec-bookmark" aria-label={row.favorite?ft.remove:ft.add} aria-pressed={row.favorite} title={editable&&favoritesKnown&&!editor&&canSetFavorite(binding,row)?(row.favorite?ft.remove:ft.add):ft.unavailable} disabled={!editable||!favoritesKnown||!!editor||!canSetFavorite(binding,row)} onClick={()=>toggleFavorite(row)}><BookmarkIcon selected={row.favorite}/></button>}<button className="ob-rec-btn" disabled={!editable||!supportsMutation(binding,{kind:'profile',row})} onClick={()=>openEditor({kind:'profile',row})}>{m.rename}</button>{(supportsVersionManagement(binding,row)||supportsManualBackup(binding,row))&&<button className="ob-rec-btn" disabled={!editable||!versionSafe(row)||!!editor} title={!versionSafe(row)?(supportsVersionManagement(binding,row)?vt.unsafe:bt.unsafe):(supportsVersionManagement(binding,row)?vt.title:bt.title)} onClick={()=>setVersionEditor(row)}>{supportsVersionManagement(binding,row)?vt.title:bt.title}</button>}</td>
        </tr>):(visible as Group[]).map(row=><tr key={row.id}>
          <th scope="row"><span className="ob-rec-group-name"><GroupIcon/>{row.name}</span></th><td><button className="ob-rec-btn" disabled={viewLocked} onClick={()=>openGroup(row)}>{t.details}</button></td>
          <td>{groupCounts.get(row.id)??0}</td><td><button className="ob-rec-btn" disabled={!editable||!supportsMutation(binding,{kind:'group',row})} onClick={()=>openEditor({kind:'group',row})}>{m.renameGroup}</button></td>
        </tr>)}</tbody>
      </table>
      {unavailable&&<p className="ob-rec-empty" role="status">{t.host}</p>}
      {busy&&!snapshot&&<p className="ob-rec-empty" role="status">{t.loading}</p>}
      {phase==='error'&&!snapshot&&<p className="ob-rec-empty ob-rec-error" role="alert">{t.readFailed}</p>}
      {phase==='ready'&&missingGroup&&<p className="ob-rec-error" role="status">{t.unknownGroup}</p>}
      {favoritesOnly&&snapshot&&!favoritesKnown&&<p className="ob-rec-empty ob-rec-error" role="status">{ft.unavailable}</p>}
      {emptyState&&!missingGroup&&(showProfiles&&favoritesOnly?<p className="ob-rec-empty">{query.trim()||currentGroup!==null?ft.noMatch:ft.empty}</p>:showProfiles&&!query.trim()&&currentGroup===null?
        <EmptyProfileIllustration title={t.emptyProfiles} description={m.localOnly} createLabel={m.newProfile} canCreate={canCreate} onCreate={()=>openEditor(createKind)}/>:
        <p className="ob-rec-empty">{query.trim()||currentGroup!==null?t.noMatch:t.emptyGroups}</p>)}
    </div>
    {/* Persistent preview notices stay outside the scrolling table, above
        its pager. Never hide them to align the legacy column headers. */}
    <div className="ob-rec-advisories">
      <div className="ob-rec-notice" role="note">{supportsAny?m.localOnly:t.pending}</div>
      {showProfiles&&(processes.enabled||processes.recoveryPhase!=='unavailable')&&<div className="ob-rec-notice ob-rec-process-notice">
        <span>{pt.scope}</span><button className="ob-rec-btn" disabled={viewLocked} onClick={()=>void processes.refresh()}>{pt.refresh}</button>
      </div>}
    </div>
    <footer className="ob-rec-footer"><span aria-live="polite">{t.total} {listKnown?total:t.notKnown}</span>
      <label><select aria-label={t.each} value={size} disabled={!listKnown||viewLocked} onChange={e=>{setSize(Number(e.target.value));setPage(1);}}>{PAGE_SIZES.map(value=><option value={value} key={value}>{value} {t.each}</option>)}</select></label>
      <span className="ob-rec-right">{t.page} {listKnown?page:t.notKnown} {t.of} {listKnown?pages:t.notKnown}</span>
      <button className="ob-rec-btn" disabled={!listKnown||viewLocked||page<=1} onClick={()=>setPage(page-1)}>{t.previous}</button>
      <button className="ob-rec-btn" disabled={!listKnown||viewLocked||page>=pages} onClick={()=>setPage(page+1)}>{t.next}</button>
    </footer>
    {shownRemarkEditor&&<RemarkEditor key={shownRemarkEditor.row.id+':'+shownRemarkEditor.row.revision} row={shownRemarkEditor.row} t={rt} editable={shownRemarkEditor.editable} safe={remarkSafe&&(!shownRemarkEditor.editable||remarksKnown&&canSetRemark(binding,shownRemarkEditor.row))} saving={!!remarkAction.pending} onSave={submitRemark} onClose={()=>{if(!remarkAction.pending)setRemarkEditor(null)}}/>}
    {versionEditor&&binding&&<VersionManager binding={binding} profile={versionEditor} locale={locale} safe={versionSafe(versionEditor)} onClose={()=>setVersionEditor(null)} onBusy={busyChange} onReconcile={()=>{void refresh();void processes.refresh();}} onBackupReconcile={async()=>{const [result]=await Promise.all([refresh(),processes.refresh(true)]);return result;}}/>}
    {editor&&<DraftEditor draft={editor} binding={binding} groups={snapshot?.groups??[]} t={t} m={m} onClose={()=>setEditor(null)} onOutcome={done} onBusy={busyChange}/>}
  </section>;
}
