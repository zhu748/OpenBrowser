import {useEffect,useLayoutEffect,useMemo,useRef,useState,type FormEvent,type RefObject} from 'react';
import {countByGroup,searchGroups,searchProfiles,profileFieldSearchUnavailable,type ProfileBinding,type Profile,type Group} from './data';
import {labels,type Labels} from './labels';
import {useSnapshot,type SnapshotController} from './useSnapshot';
import {DraftEditor} from './DraftEditor';
import {GroupPageJump} from './GroupPageJump';
import {mutationLabels} from './mutationLabels';
import {supportsMutation,type DraftKind,type Outcome} from './mutation';
import {usePreviewProcesses,type ProcessController} from './usePreviewProcesses';
import {ProcessActionCell} from './ProcessActionCell';
import {processLabels} from './processLabels';
import {activeStatus,observedOpened} from './processData';
import {VersionManager} from './VersionManager';
import {supportsVersionManagement} from './versionData';
import {versionLabels} from './versionLabels';
import {backupLabels} from './backupLabels';
import {supportsManualBackup} from './manualBackup';
import {archiveLabels} from './archiveLabels';
import {supportsArchiveList,supportsArchiveAction,coherentArchive,type ArchiveObservation} from './archive';
import {useArchiveCatalog} from './useArchiveCatalog';
import {useArchiveMutation} from './useArchiveMutation';
import {ArchiveConfirmation} from './ArchiveConfirmation';
import {ArchivedProfiles} from './ArchivedProfiles';
import {groupRemovalLabels} from './groupRemovalLabels';
import {supportsEmptyGroupRemoval,reviewEmptyGroup,type RemovalEligibility} from './groupRemoval';
import {useGroupRemoval} from './useGroupRemoval';
import {GroupRemovalReview} from './GroupRemovalReview';
import {EmptyProfileIllustration} from './EmptyProfileIllustration';
import {canSetFavorite,knowsFavorites,sameObservedProfile} from './favorite';
import {favoriteLabels} from './favoriteLabels';
import {useFavoriteMutation} from './useFavoriteMutation';
import {canSetRemark,knowsRemarks} from './remark';
import {remarkLabels} from './remarkLabels';
import {RemarkEditor} from './RemarkEditor';
import {FingerprintEditor,supportsFingerprintEditor} from './FingerprintEditor';
import {TabsDialog,tabsCapable,type TabsBinding} from './TabsDialog';
import {ExtensionsDialog} from './ExtensionsDialog';
import {extensionAssignLabels,extensionsCapable,type ExtensionAssignBinding} from './extensionAssign';
import {batchCreateLabels,canBatchCreate,type BatchCreateBinding} from './batchCreate';
import {BatchCreateDialog} from './BatchCreateDialog';
import {ProfileConfigImportDialog} from './ProfileConfigImportDialog';
import {tabsLabels} from './tabsLabels';
import {fingerprintLabels} from './fingerprintLabels';
import {useRemarkMutation} from './useRemarkMutation';
import {blankPageLabels,canSetBlankPage} from './blankPage';
import {useBlankPageMutation} from './useBlankPageMutation';
import {batchEligible,MAX_BATCH_MOVE,supportsBatchMove} from './batchMove';
import {BatchMoveDialog,BatchMoveNotice,batchMoveLabels} from './BatchMoveDialog';
import {knownOpening,nextOrder,orderRows,readTableOrder,rememberTableOrder,type SortField} from './tableOrder';
import {TagEditor} from './TagEditor';
import {useTagMutation} from './useTagMutation';
import {sameTagView,tagQuery,type CatalogRow} from './workspaceCatalog';
import {tagLabels} from './tagLabels';
import {useBatchMove} from './useBatchMove';
import type {TemplateWindowRequest} from '../templates/handoff';
import type {TemplateBinding} from '../templates/data';
import {TransferPanel,type TransferBinding} from './TransferPanel';
import {TagManagerDialog} from './TagManagerDialog';
import {exportProfilesCSV,downloadTextFile} from './profileExport';

export type Section = 'profiles'|'groups';
export type ProfileStats={profileCount?:number;runningCount?:number};
export type ProfileGroupPageProps={binding?:ProfileBinding;transferBinding?:TransferBinding;onOpenAutomation?:()=>void;section:Section;locale:string;onMutationBusyChange?:(busy:boolean)=>void;createProfileRequest?:number;templateWindowRequest?:TemplateWindowRequest;templateBinding?:TemplateBinding;showOpenedRequest?:number;onStats?:(stats:ProfileStats)=>void;active?:boolean};
const PAGE_SIZES=[10,20,50] as const;
function RefreshIcon(){return <svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20.4 12a8.4 8.4 0 1 1-2.5-5.9M20 3v6h-6"/></svg>}
function SearchIcon(){return <svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg>}
function BookmarkIcon({selected}:{selected:boolean}){return <svg width="15" height="15" viewBox="0 0 24 24" fill={selected?"currentColor":"none"} stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true"><path d="M6 3h12v18l-6-4-6 4z"/></svg>}
function NoteIcon({filled}:{filled:boolean}){return <svg width="15" height="15" viewBox="0 0 24 24" fill={filled?'currentColor':'none'} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 3h9l4 4v14H6z"/><path d="M15 3v5h4" fill="none"/>{!filled&&<path d="M9 12h7m-3.5-3.5v7"/>}</svg>}
function NoteEyeIcon({visible}:{visible:boolean}){return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 12s3-6 9-6 9 6 9 6-3 6-9 6-9-6-9-6Z"/><circle cx="12" cy="12" r="2.5"/>{!visible&&<path d="m4 4 16 16"/>}</svg>}
function GroupIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinejoin="round" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Z M3 12l9 5 9-5M3 16l9 5 9-5"/></svg>}
function TrashIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>}
function GearIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v2.4M12 18.8v2.4M4.8 6l1.7 1.7M17.5 16.3l1.7 1.7M2.8 12h2.4M18.8 12h2.4M4.8 18l1.7-1.7M17.5 7.7l1.7-1.7"/></svg>}
function TagIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinejoin="round" aria-hidden="true"><path d="M3 3h8l10 10-8 8L3 11z"/><circle cx="7.5" cy="7.5" r="1.2"/></svg>}
function QuickCreateIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18M12 12v5M9.5 14.5h5"/></svg>}
function FilterIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4"/></svg>}
function AiBotIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" aria-hidden="true"><rect x="4" y="6" width="16" height="12" rx="6"/><circle cx="9.5" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="14.5" cy="12" r="1.2" fill="currentColor" stroke="none"/></svg>}
function GaugeIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 13l3.5-3.5M4.9 18.2A9 9 0 1 1 19.1 18.2"/></svg>}
function SlidersIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinecap="round" aria-hidden="true"><path d="M6 4v16M12 4v16M18 4v16M4 9h4M10 15h4M16 11h4"/></svg>}
function SortGlyph(){return <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2"><path className="up" d="m3 5 3-3 3 3"/><path className="down" d="m3 7 3 3 3-3"/></svg>}
function GripIcon(){return <svg width="12" height="14" viewBox="0 0 12 14" fill="currentColor" aria-hidden="true"><circle cx="4" cy="3" r="1"/><circle cx="8" cy="3" r="1"/><circle cx="4" cy="7" r="1"/><circle cx="8" cy="7" r="1"/><circle cx="4" cy="11" r="1"/><circle cx="8" cy="11" r="1"/></svg>}
function ChevronIcon({dir}:{dir:'left'|'right'}){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={dir==='left'?'m15 6-6 6 6 6':'m9 6 6 6-6 6'}/></svg>}
export function ProfileGroupPage(props:ProfileGroupPageProps) {
  // A lightweight, persistent controller supplies honest shell counts before
  // either records page is visited. Keep process/recovery observations and
  // unresolved writes alive across navigation; only the heavy list DOM is lazy.
  const active=props.active??true,[visited,setVisited]=useState(active);
  const processes=usePreviewProcesses(props.binding,props.onMutationBusyChange);
  const metadata=useSnapshot(props.binding),handledCreateRequest=useRef(0),handledOpenedRequest=useRef(0),handledTemplateRequest=useRef(0);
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
  const opened=useMemo(()=>phase==='ready'?observedOpened(snapshot,processes):undefined,[phase,snapshot,processes.phase,processes.recoveryPhase,processes.recoveries,processes.pending,processes.rows,processes.uncertain]);
  const stats=useMemo<ProfileStats>(()=>phase==='ready'&&snapshot?{profileCount:snapshot.profiles.length,...(opened?{runningCount:opened.size}:{})}:{},[phase,snapshot,opened]);
  // Keep the shell's visible counters in the same committed paint as the
  // corresponding metadata/process view rather than one passive effect late.
  useLayoutEffect(()=>{statsCallback.current?.(stats);},[stats.profileCount,stats.runningCount]);
  // Preserve drafts/search/detail after first visit, but reset per-section
  // view state as before when switching between profiles and groups.
  return active||visited?<RecordSection key={props.section} {...props} metadata={view} processes={processes} openedObservation={opened} handledCreateRequest={handledCreateRequest} handledOpenedRequest={handledOpenedRequest} handledTemplateRequest={handledTemplateRequest}/>:null;
}
function RecordSection({binding,transferBinding,onOpenAutomation,section,locale,onMutationBusyChange,processes,createProfileRequest,templateWindowRequest,templateBinding,showOpenedRequest,active,metadata,openedObservation,handledCreateRequest,handledOpenedRequest,handledTemplateRequest}:ProfileGroupPageProps&{processes:ProcessController;metadata:SnapshotController;openedObservation?:ReadonlySet<string>;handledCreateRequest:RefObject<number>;handledOpenedRequest:RefObject<number>;handledTemplateRequest:RefObject<number>}){
  const t=labels(locale),m=mutationLabels(locale),pt=processLabels(locale),vt=versionLabels(locale),bt=backupLabels(locale),at=archiveLabels(locale),gt=groupRemovalLabels(locale),ft=favoriteLabels(locale),rt=remarkLabels(locale),fpText=fingerprintLabels(locale),tbText=tabsLabels(locale),exText=extensionAssignLabels(locale),bcText=batchCreateLabels(locale),blankText=blankPageLabels(locale),batchText=batchMoveLabels(locale);
  const {snapshot,phase,refresh}=metadata;
  const archive=useArchiveCatalog(binding),[archiveOpen,setArchiveOpen]=useState(false),[transferOpen,setTransferOpen]=useState(false),[archiveChecking,setArchiveChecking]=useState(false),archiveTicket=useRef(0);
  const [archiveDraft,setArchiveDraft]=useState<{binding?:ProfileBinding;row:Profile;target:boolean}|null>(null);
  const shownArchiveDraft=archiveDraft?.binding===binding?archiveDraft:null;
  useEffect(()=>{++archiveTicket.current;setArchiveOpen(false);setTransferOpen(false);setArchiveDraft(null);setArchiveChecking(false)},[binding]);
  const [groupRemovalReview,setGroupRemovalReview]=useState<{binding?:ProfileBinding;group:Group;checking:boolean;observation?:ArchiveObservation}|null>(null);
  const shownGroupRemovalReview=groupRemovalReview?.binding===binding?groupRemovalReview:null;
  useEffect(()=>{setGroupRemovalReview(null)},[binding]);
  const reconcilePartitions=async(includeProcesses:boolean):Promise<ArchiveObservation>=>{
    const n=++archiveTicket.current;setArchiveChecking(true);
    try{const [active,archived]=await Promise.all([refresh(),archive.refresh(),includeProcesses?processes.refresh(true):Promise.resolve()]);return {active,archived}}
    finally{if(n===archiveTicket.current)setArchiveChecking(false)}
  };
  const reconcileArchive=()=>reconcilePartitions(true);
  // Empty project removal is metadata only, not a browser or process action.
  const reconcileGroupMetadata=()=>reconcilePartitions(false);
  const archiveAction=useArchiveMutation(binding,reconcileArchive,onMutationBusyChange);
  const groupRemoval=useGroupRemoval(binding,reconcileGroupMetadata,onMutationBusyChange);
  const archiveCoherent=useMemo(()=>phase==='ready'&&archive.phase==='ready'&&coherentArchive(snapshot,archive.rows),[phase,archive.phase,snapshot,archive.rows]);
  const archivedByID=useMemo(()=>new Map(archive.rows?.map(row=>[row.id,row])??[]),[archive.rows]);
  const activeByID=useMemo(()=>new Map(snapshot?.profiles.map(row=>[row.id,row])??[]),[snapshot]);
  const archiveConflicts=useMemo(()=>new Set(phase==='ready'&&archive.phase==='ready'?[...activeByID.keys()].filter(id=>archivedByID.has(id)):[]),[phase,archive.phase,activeByID,archivedByID]);
  const refreshRecordLists=()=>openedOnly?refreshOpened():groupRemoval.outcome&&groupRemoval.outcome!=='deleted'?reconcileGroupMetadata():archiveConflicts.size||archiveAction.outcome&&archiveAction.outcome!=='archived'&&archiveAction.outcome!=='restored'?reconcileArchive():refresh();
  const [draft,setDraft]=useState(''), [query,setQuery]=useState('');
  const [groupSelection,setGroupSelection]=useState<string|null>(null),[favoritesOnly,setFavoritesOnly]=useState(false),[openedOnly,setOpenedOnly]=useState(false);
  const [openedChecking,setOpenedChecking]=useState(false),openedTicket=useRef(0);
  useEffect(()=>{setOpenedOnly(false);setOpenedChecking(false);return()=>{++openedTicket.current}},[binding]);
  const refreshOpened=async()=>{
    const n=++openedTicket.current;setOpenedChecking(true);
    try{await Promise.all([refresh(),processes.refresh(true,true,true),...(archiveConflicts.size?[archive.refresh()]:[])])}
    finally{if(n===openedTicket.current)setOpenedChecking(false)}
  };
  const tagText=tagLabels(locale),tagAction=useTagMutation(binding,refresh,onMutationBusyChange);
  const [tagDraft,setTagDraft]=useState<{binding?:ProfileBinding;row:Profile;entry:CatalogRow}|null>(null);
  const shownTag=tagDraft?.binding===binding?tagDraft:null;
  useEffect(()=>{setTagDraft(null)},[binding,section,active]);
  const favoriteAction=useFavoriteMutation(binding,refresh,onMutationBusyChange),remarkAction=useRemarkMutation(binding,refresh,onMutationBusyChange);
  const blankAction=useBlankPageMutation(binding,refresh,onMutationBusyChange),batchAction=useBatchMove(binding,refresh,onMutationBusyChange);
  const [selection,setSelection]=useState<{binding?:ProfileBinding;scope:string;rows:Profile[]}|null>(null);
  const [batchReview,setBatchReview]=useState<{binding?:ProfileBinding;rows:Profile[];groups:Group[]}|null>(null);
  const shownBatchReview=batchReview?.binding===binding?batchReview:null;
  useEffect(()=>{setBatchReview(null);setSelection(null)},[binding,active]);
  const [showRemarks,setShowRemarks]=useState(true),[remarkEditor,setRemarkEditor]=useState<{binding?:ProfileBinding;row:Profile;editable:boolean}|null>(null);
  const shownRemarkEditor=remarkEditor?.binding===binding?remarkEditor:null;
  const [fingerprintEditor,setFingerprintEditor]=useState<{binding?:ProfileBinding;row:Profile}|null>(null);
  const [tabsRow,setTabsRow]=useState<Profile|null>(null);
  const [extensionsRow,setExtensionsRow]=useState<Profile|null>(null);
  const [batchOpen,setBatchOpen]=useState(false);
  const [importConfigOpen,setImportConfigOpen]=useState(false);
  const [splitOpen,setSplitOpen]=useState(false),[filterOpen,setFilterOpen]=useState(false);
  const [tabSettingsOpen,setTabSettingsOpen]=useState(false),[colSettingsOpen,setColSettingsOpen]=useState(false),[tagManagerOpen,setTagManagerOpen]=useState(false);
  const [compactRows,setCompactRows]=useState(false);
  const [toolNotice,setToolNotice]=useState('');
  const [proxyTesting,setProxyTesting]=useState(false);
  const [visibleCols,setVisibleCols]=useState<{remark:boolean;tags:boolean;project:boolean;lastOpened:boolean}>(()=>{
    try{const raw=localStorage.getItem('ob-profile-cols');if(raw){const p=JSON.parse(raw);if(typeof p==='object'&&p)return {remark:p.remark!==false,tags:p.tags!==false,project:p.project!==false,lastOpened:p.lastOpened!==false};}}catch{}
    return {remark:true,tags:true,project:true,lastOpened:true};
  });
  const toggleCol=(key:'remark'|'tags'|'project'|'lastOpened')=>{
    setVisibleCols(prev=>{const next={...prev,[key]:!prev[key]};try{localStorage.setItem('ob-profile-cols',JSON.stringify(next));}catch{}return next;});
  };
  const runBatchProxyTest=async()=>{
    if(!binding?.CheckPreviewProxy||!snapshot)return;
    const ids=Array.from(new Set(snapshot.profiles.map(p=>p.proxyId).filter((x):x is string=>!!x)));
    if(ids.length===0){setToolNotice(locale==='en'?'No assigned proxies to test.':'当前没有窗口绑定代理 IP。');return;}
    setProxyTesting(true);setToolNotice(locale==='en'?`Testing ${ids.length} proxies…`:`正在检测 ${ids.length} 个代理…`);
    let ok=0,fail=0;
    for(const pid of ids){
      try{const res=await binding.CheckPreviewProxy(pid,'https://example.com') as {reachable?:boolean};if(res?.reachable)ok++;else fail++;}
      catch{fail++;}
    }
    setProxyTesting(false);
    setToolNotice(locale==='en'?`Proxy test done: ${ok} reachable, ${fail} failed.`:`代理检测完成：${ok} 可达，${fail} 失败。`);
  };
  const clearCacheFor=async(row:Profile)=>{
    if(!binding?.ClearPreviewProfileCache)return;
    setToolNotice('');
    try{
      const r=await binding.ClearPreviewProfileCache(row.id,row.revision);
      const mb=(r.removedBytes/(1024*1024)).toFixed(2);
      setToolNotice(locale==='en'?`Cleared ${r.removedDirs} cache dirs (${mb} MB) for ${row.name}.`:`已清理「${row.name}」的 ${r.removedDirs} 个缓存目录（${mb} MB）。`);
    }catch(e){
      setToolNotice(e instanceof Error?e.message:String(e));
    }
  };
  const splitRef=useRef<HTMLDivElement>(null),searchInputRef=useRef<HTMLInputElement>(null);
  const [profileJumpDraft,setProfileJumpDraft]=useState('1');
  const shownFingerprintEditor=fingerprintEditor?.binding===binding?fingerprintEditor:null;
  useEffect(()=>{setRemarkEditor(null);setFingerprintEditor(null);setTabsRow(null);setExtensionsRow(null);setBatchOpen(false);setImportConfigOpen(false);setSplitOpen(false);setFilterOpen(false);setTabSettingsOpen(false);setColSettingsOpen(false);setTagManagerOpen(false)},[binding]);
  useEffect(()=>{
    if(!splitOpen)return;
    const onDown=(e:Event)=>{const target=e.target as Node|null;if(splitRef.current&&target&&!splitRef.current.contains(target))setSplitOpen(false)};
    const onKey=(e:KeyboardEvent)=>{if(e.key==='Escape')setSplitOpen(false)};
    const root=splitRef.current?.getRootNode();
    root?.addEventListener('pointerdown',onDown);window.addEventListener('keydown',onKey);
    return()=>{root?.removeEventListener('pointerdown',onDown);window.removeEventListener('keydown',onKey)};
  },[splitOpen]);
  const [detail,setDetail]=useState<Group|null>(null);
  const [editor,setEditor]=useState<DraftKind|null>(null),[mutationBusy,setMutationBusy]=useState(false),[outcome,setOutcome]=useState<Outcome|null>(null);
  const [createUnavailable,setCreateUnavailable]=useState(false);
  const [versionDraft,setVersionDraft]=useState<{binding?:ProfileBinding;row:Profile}|null>(null);
  const versionEditor=versionDraft?.binding===binding?versionDraft?.row??null:null;
  const setVersionEditor=(row:Profile|null)=>setVersionDraft(row?{binding,row}:null);
  useEffect(()=>{setVersionDraft(null)},[binding]);
  const [requestedPage,setPage]=useState(1), [size,setSize]=useState<number>(10);
  const showProfiles=section==='profiles'||detail!==null;
  useEffect(()=>{
    if(active===false||!showProfiles||archiveOpen)return;
    const onKey=(e:KeyboardEvent)=>{if((e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==='f'){if(searchInputRef.current&&!searchInputRef.current.disabled){e.preventDefault();searchInputRef.current.focus();searchInputRef.current.select()}}};
    window.addEventListener('keydown',onKey);return()=>window.removeEventListener('keydown',onKey);
  },[active,showProfiles,archiveOpen]);
  // Preserve the existing Last opened column; never invent historical data
  // for a profile that the current local manager has not actually observed.
  const lastStartFormat=useMemo(()=>{const language=locale.toLowerCase().split('-')[0];return new Intl.DateTimeFormat(language==='en'?'en':language==='ru'?'ru':'zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})},[locale]);
  const [order,setOrder]=useState(readTableOrder);
  const changeOrder=(field:SortField)=>{const next=nextOrder(order,field);setOrder(next);rememberTableOrder(next);setPage(1);setSelection(null)};
  const openings=useMemo(()=>{
    const found=new Map<string,NonNullable<ReturnType<typeof knownOpening>>>();
    for(const row of snapshot?.profiles??[]){
      const observed=processes.phase==='ready'&&!processes.uncertain.has(row.id)?processes.rows.get(row.id)?.startedAt:undefined;
      const entry=knownOpening(snapshot?.catalog?.rows.get(row.id)?.lastOpenedUTC,observed);if(entry)found.set(row.id,entry);
    }
    return found;
  },[snapshot,processes.phase,processes.rows,processes.uncertain]);
  const hasNumbers=!!snapshot?.profiles.some(p=>p.previewNumber!==undefined);
  const numberCell=(row:Profile)=><span title={row.previewNumber===undefined?t.numberUnknown:t.numberSource}>{row.previewNumber===undefined?t.notKnown:'#'+row.previewNumber}</span>;
  const sortButton=(field:SortField,label:string)=><button type="button" className="ob-rec-sort" data-sort={field} title={label+' · '+t.sort} disabled={viewLocked||!!editor||!!versionEditor||phase!=='ready'} onClick={()=>changeOrder(field)}>{label}<SortGlyph/></button>;
  const lastStart=(row:Profile)=>{
    const entry=openings.get(row.id);
    return entry?<time dateTime={entry.time} title={entry.source==='recorded'?tagText.history:pt.lastObservedStart}>{lastStartFormat.format(entry.date)}</time>:t.notKnown;
  };
  const byGroup=useMemo(()=>new Map(snapshot?.groups.map(g=>[g.id,g.name])??[]),[snapshot]);
  const groupCounts=useMemo(()=>countByGroup(snapshot?.profiles??[]),[snapshot]);
  // A group removed during a refresh is explicitly unavailable, not converted to "all".
  const currentGroup=detail?.id??groupSelection;
  const favoritesKnown=useMemo(()=>knowsFavorites(snapshot,binding),[snapshot,binding]);
  const remarksKnown=useMemo(()=>knowsRemarks(snapshot,binding),[snapshot,binding]);
  const anyKnownRemark=remarksKnown||!!snapshot?.profiles.some(p=>typeof p.remark==='string');
  const openedIDs=phase==='ready'&&!openedChecking&&!archiveConflicts.size?openedObservation:undefined;
  const filteredProfiles=useMemo(()=>snapshot&&showProfiles?searchProfiles(snapshot,query,currentGroup,remarksKnown).filter(row=>(!favoritesOnly||favoritesKnown&&row.favorite===true)&&(!openedOnly||openedIDs?.has(row.id)===true)):[],[snapshot,showProfiles,query,currentGroup,favoritesOnly,favoritesKnown,remarksKnown,openedOnly,openedIDs]);
  const profiles=useMemo(()=>orderRows(filteredProfiles,order,locale,id=>openings.get(id)?.key),[filteredProfiles,order,locale,openings]);
  const groups=useMemo(()=>snapshot&&!showProfiles?searchGroups(snapshot,query):[],[snapshot,showProfiles,query]);
  const tagSearchUnavailable=!!snapshot&&showProfiles&&tagQuery(query)!==null&&!snapshot.catalog;
  const fieldSearchUnavailable=!!snapshot&&showProfiles&&profileFieldSearchUnavailable(snapshot,query,remarksKnown);
  const listKnown=!!snapshot&&!tagSearchUnavailable&&!fieldSearchUnavailable&&(!showProfiles||(!favoritesOnly||favoritesKnown)&&(!openedOnly||openedIDs!==undefined));
  const total=showProfiles?profiles.length:groups.length;
  const pages=Math.max(1,Math.ceil(total/size)),page=Math.min(requestedPage,pages);
  useEffect(()=>{if(requestedPage!==page)setPage(page)},[requestedPage,page]);
  useEffect(()=>{setProfileJumpDraft(listKnown&&total>0?String(page):'0')},[listKnown,total,page]);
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
  const openGroup=(g:Group)=>{setArchiveOpen(false);setTransferOpen(false);setDetail(g);selectGroup(null);setFavoritesOnly(false);setOpenedOnly(false);clearQuery();};
  const closeGroup=()=>{setArchiveOpen(false);setTransferOpen(false);setDetail(null);setFavoritesOnly(false);setOpenedOnly(false);clearQuery();};
  const emptyState=phase==='ready'&&listKnown&&total===0;
  const createKind:DraftKind=showProfiles?{kind:'profile',initialGroup:currentGroup??''}:{kind:'group'};
  const actionBusy=mutationBusy||!!tagAction.pending||!!processes.pending||!!favoriteAction.pending||!!remarkAction.pending||!!blankAction.pending||!!batchAction.pending||!!archiveAction.pending||!!groupRemoval.pending;
  const viewLocked=actionBusy||!!shownTag||!!shownRemarkEditor||!!shownFingerprintEditor||!!tabsRow||!!extensionsRow||!!batchOpen||!!importConfigOpen||!!shownArchiveDraft||!!shownGroupRemovalReview||!!shownBatchReview;
  const editable=!!snapshot&&phase==='ready'&&!viewLocked&&!versionEditor;
  const profileEditable=(row:Profile)=>editable&&!archiveConflicts.has(row.id);
  const canCreate=editable&&!missingGroup&&supportsMutation(binding,createKind);
  // Restore the existing profile-table multi-selection only for its local,
  // explicitly reviewed Move to project operation. No hidden page/route
  // selection, no browser action, no legacy split-inventory mutation.
  const batchAvailable=active!==false&&showProfiles&&!archiveOpen&&!transferOpen&&!favoritesOnly&&!openedOnly&&!missingGroup&&snapshot?.consistency==='atomic'&&supportsBatchMove(binding)&&snapshot.groups.length>0;
  const batchScope=JSON.stringify([section,detail?.id??null,currentGroup,query,page,size,archiveOpen,transferOpen,favoritesOnly,openedOnly,order]);
  const eligibleVisible=batchAvailable&&phase==='ready'?(visible as Profile[]).filter(row=>batchEligible(row)&&!archiveConflicts.has(row.id)):[];
  const selectedRows=selection?.binding===binding&&selection?.scope===batchScope&&selection.rows.every(row=>eligibleVisible.some(current=>sameObservedProfile(current,row)))?selection.rows:[];
  useLayoutEffect(()=>{if(selection&&(selection.binding!==binding||selection.scope!==batchScope||selectedRows.length!==selection.rows.length))setSelection(null)},[binding,batchScope,selection,selectedRows.length]);
  const batchCanSelect=batchAvailable&&editable&&!editor;
  const pageSelected=eligibleVisible.length>0&&eligibleVisible.every(row=>selectedRows.some(selected=>selected.id===row.id));
  const selectRow=(row:Profile,checked:boolean)=>{
    if(!batchCanSelect||!eligibleVisible.some(current=>sameObservedProfile(current,row)))return;
    setSelection(previous=>{
      const prior=previous?.binding===binding&&previous?.scope===batchScope&&previous.rows.every(selected=>eligibleVisible.some(current=>sameObservedProfile(current,selected)))?previous.rows:[];
      const next=prior.filter(selected=>selected.id!==row.id);
      if(checked){if(next.length>=MAX_BATCH_MOVE)return previous;next.push(row)}
      return {binding,scope:batchScope,rows:next};
    });
  };
  const selectPage=(checked:boolean)=>{if(!batchCanSelect||eligibleVisible.length>MAX_BATCH_MOVE)return;setSelection({binding,scope:batchScope,rows:checked?eligibleVisible.slice():[]})};
  const openBatchReview=()=>{if(batchCanSelect&&selectedRows.length&&snapshot){batchAction.clear();setBatchReview({binding,rows:selectedRows.slice(),groups:snapshot.groups.slice()})}};
  const batchSafe=!!shownBatchReview&&batchAvailable&&phase==='ready'&&shownBatchReview.rows.every(row=>!archiveConflicts.has(row.id)&&!!snapshot?.profiles.some(current=>sameObservedProfile(row,current)));
  const submitBatchMove=async(destination:Group)=>{
    if(!shownBatchReview||!batchSafe||actionBusy)return;
    const review=shownBatchReview,result=await batchAction.run(review.rows,destination);
    if(result){setBatchReview(current=>current===review?null:current);setSelection(null)}
  };
  const favoriteFilterReady=favoritesKnown&&phase==='ready'&&!viewLocked&&!editor&&!versionEditor;
  const selectFavorites=(only:boolean)=>{if(viewLocked||editor||versionEditor||only&&!favoriteFilterReady)return;setArchiveOpen(false);setTransferOpen(false);setOpenedOnly(false);setFavoritesOnly(only);setPage(1);};
  const openedTabEnabled=processes.enabled&&!viewLocked&&!editor&&!versionEditor&&!unavailable;
  const selectOpened=()=>{if(!openedTabEnabled||openedChecking)return;setArchiveOpen(false);setTransferOpen(false);setFavoritesOnly(false);setOpenedOnly(true);setPage(1);void refreshOpened();};
  const archiveTabEnabled=supportsArchiveList(binding)&&!viewLocked&&!editor&&!versionEditor;
  const selectArchive=()=>{if(!archiveTabEnabled||archiveOpen)return;setOpenedOnly(false);setTransferOpen(false);setArchiveOpen(true);void reconcileArchive();};
  const transferTabEnabled=!viewLocked&&!editor&&!versionEditor&&!!transferBinding;
  const selectTransfer=()=>{if(!transferTabEnabled)return;setArchiveOpen(false);setOpenedOnly(false);setFavoritesOnly(false);setTransferOpen(true);};
  const toggleFavorite=(row:Profile)=>{
    if(!profileEditable(row)||!favoritesKnown||editor||!canSetFavorite(binding,row)||!snapshot?.profiles.some(p=>sameObservedProfile(p,row)))return;
    void favoriteAction.run(row,!row.favorite);
  };
  const blankCanEdit=(row:Profile)=>profileEditable(row)&&!editor&&canSetBlankPage(binding,row)&&!!snapshot?.profiles.some(p=>sameObservedProfile(p,row));
  const toggleBlankPage=(row:Profile)=>{if(blankCanEdit(row))void blankAction.run(row,!row.openBlankPage)};
  const canEditTags=(row:Profile)=>!!snapshot?.catalog?.rows.has(row.id)&&row.archived===false&&typeof binding?.SetPreviewProfileTags==='function'&&profileEditable(row)&&!editor;
  const openTags=(row:Profile)=>{const entry=snapshot?.catalog?.rows.get(row.id);if(entry&&canEditTags(row))setTagDraft({binding,row,entry})};
  const tagSafe=!!shownTag&&phase==='ready'&&!archiveConflicts.has(shownTag.row.id)&&!!snapshot?.profiles.some(p=>sameObservedProfile(p,shownTag.row))&&sameTagView(snapshot.catalog?.rows.get(shownTag.row.id),shownTag.entry);
  const submitTags=async(tags:string[])=>{if(!shownTag||!tagSafe||actionBusy)return;const draft=shownTag;
    const result=await tagAction.run(draft.row,draft.entry,tags);if(result)setTagDraft(current=>current===draft?null:current)};
  const running=(id:string)=>processes.rows.get(id)?.state==='running';
  const noteCanEdit=(row:Profile)=>profileEditable(row)&&remarksKnown&&!editor&&canSetRemark(binding,row);
  const noteCanView=(row:Profile)=>!viewLocked&&!editor&&!versionEditor&&phase==='ready'&&typeof row.remark==='string'&&(row.remark.length>0||noteCanEdit(row));
  const openRemark=(row:Profile)=>{if(noteCanView(row))setRemarkEditor({binding,row,editable:noteCanEdit(row)});};
  const remarkSafe=!!shownRemarkEditor&&!archiveConflicts.has(shownRemarkEditor.row.id)&&phase==='ready'&&!!snapshot?.profiles.some(p=>sameObservedProfile(p,shownRemarkEditor.row));
  const submitRemark=async(wanted:string)=>{
    if(!shownRemarkEditor?.editable||!remarkSafe||!remarksKnown||actionBusy||editor||versionEditor||!canSetRemark(binding,shownRemarkEditor.row))return;
    const selected=shownRemarkEditor,result=await remarkAction.run(selected.row,wanted);
    if(result)setRemarkEditor(current=>current===selected?null:current);
  };
  const openEditor=(kind:DraftKind)=>{if(editable&&!(kind.kind==='profile'&&kind.row&&archiveConflicts.has(kind.row.id))&&supportsMutation(binding,kind)){setOutcome(null);setCreateUnavailable(false);setEditor(kind);}};
  const busyChange=(value:boolean)=>{setMutationBusy(value);onMutationBusyChange?.(value);};
  const done=(result:Outcome)=>{setEditor(null);setOutcome(result);void refresh();};
  const supportsAny=!!(binding?.DeleteEmptyPreviewGroup||binding?.ArchivePreviewProfile||binding?.RestoreArchivedPreviewProfile||binding?.CreatePreviewProfile||binding?.CreatePreviewGroup||binding?.RenamePreviewProfile||binding?.RenamePreviewGroup||binding?.SetPreviewProfileFavorite||binding?.SetPreviewProfileTags||binding?.SetPreviewProfileRemark||binding?.SetPreviewProfileOpenBlankPage);
  // The header create action is an intent to open the draft, never a write.
  // It is consumed at most once across record sections (and the outer shell).
  useEffect(()=>{
    if(section!=='profiles'||typeof createProfileRequest!=='number'||!Number.isSafeInteger(createProfileRequest)||createProfileRequest<=handledCreateRequest.current)return;
    if(phase==='loading'||phase==='idle')return;
    handledCreateRequest.current=createProfileRequest;
    if(editor||versionEditor||shownTag||shownRemarkEditor||shownArchiveDraft||shownGroupRemovalReview||shownBatchReview)return; // Preserve the user's already-open draft or staged operation.
    if(canCreate){setArchiveOpen(false);setOutcome(null);setCreateUnavailable(false);setFavoritesOnly(false);setOpenedOnly(false);setPage(1);setEditor({kind:'profile',initialGroup:currentGroup??''});}
    else setCreateUnavailable(true);
  },[section,createProfileRequest,handledCreateRequest,phase,canCreate,editor,versionEditor,shownRemarkEditor,shownArchiveDraft,shownGroupRemovalReview,shownBatchReview,currentGroup]);

  // A verified template handoff opens the same ordinary single-profile draft.
  // The ephemeral request is consumed once; it cannot overwrite an existing
  // draft or trigger a native creation, even after a route remount.
  useEffect(()=>{
    if(active===false||section!=='profiles'||!templateWindowRequest||!Number.isSafeInteger(templateWindowRequest.sequence)||templateWindowRequest.sequence<=handledTemplateRequest.current)return;
    if(phase==='loading'||phase==='idle')return;
    handledTemplateRequest.current=templateWindowRequest.sequence;
    if(!editable||editor||versionEditor||shownTag||shownRemarkEditor||shownArchiveDraft||shownGroupRemovalReview||shownBatchReview||
      typeof templateBinding?.GetPreviewTemplate!=='function'||!supportsMutation(binding,{kind:'profile'})){setCreateUnavailable(true);return;}
    setArchiveOpen(false);setOutcome(null);setCreateUnavailable(false);setFavoritesOnly(false);setOpenedOnly(false);
    setDetail(null);setGroupSelection(null);clearQuery();setPage(1);
    setEditor({kind:'profile',initialGroup:'',templateSeed:templateWindowRequest.seed});
  },[active,section,templateWindowRequest,handledTemplateRequest,phase,editable,editor,versionEditor,shownTag,shownRemarkEditor,shownArchiveDraft,shownGroupRemovalReview,shownBatchReview,templateBinding,binding]);

  // The existing sidebar running metric is a navigation intent only. Enter
  // the legacy Opened tab and obtain current observations, never start/stop.
  useEffect(()=>{
    if(active===false||section!=='profiles'||typeof showOpenedRequest!=='number'||!Number.isSafeInteger(showOpenedRequest)||showOpenedRequest<=handledOpenedRequest.current)return;
    if(phase==='loading'||phase==='idle'||processes.phase==='loading')return;
    handledOpenedRequest.current=showOpenedRequest;
    if(openedTabEnabled&&!openedChecking){selectGroup(null);clearQuery();selectOpened();}
  },[active,section,showOpenedRequest,handledOpenedRequest,phase,processes.phase,openedTabEnabled,openedChecking]);

  // Version changes require a fresh metadata revision, an observed stopped
  // supervisor state, and a successful persisted recovery scan. Backend
  // independently holds the data-directory lease throughout the operation.
  const knownStopped=(row:Profile)=>processes.enabled&&processes.phase==='ready'&&processes.recoveryPhase==='ready'&&!processes.pending&&!processes.recoveries.has(row.id)&&!processes.uncertain.has(row.id)&&!activeStatus(processes.rows.get(row.id))&&!processes.rows.get(row.id)?.cleanupUnconfirmed;
  const archiveRowSafe=(row:Profile)=>{
    const latest=(row.archived===true?archivedByID:activeByID).get(row.id);
    return !archiveChecking&&archiveCoherent&&typeof row.archived==='boolean'&&!!latest&&sameObservedProfile(latest,row)&&knownStopped(row);
  };
  const versionSafe=(row:Profile)=>{
    if(row.archived===true)return archiveRowSafe(row);
    const latest=activeByID.get(row.id);
    return !archiveConflicts.has(row.id)&&phase==='ready'&&!!latest&&sameObservedProfile(latest,row)&&knownStopped(row);
  };
  const openArchiveDraft=(row:Profile,target:boolean)=>{
    if(viewLocked||editor||versionEditor||!supportsArchiveAction(binding,row,target)||!(target?versionSafe(row):archiveRowSafe(row)))return;
    setArchiveDraft({binding,row,target});void reconcileArchive();
  };
  const submitArchive=async()=>{
    if(!shownArchiveDraft||actionBusy||!archiveRowSafe(shownArchiveDraft.row)||!supportsArchiveAction(binding,shownArchiveDraft.row,shownArchiveDraft.target))return;
    const draft=shownArchiveDraft,result=await archiveAction.run(draft.row,draft.target);
    if(result)setArchiveDraft(current=>current===draft?null:current);
  };
  const canReviewGroup=(group:Group)=>!showProfiles&&editable&&!editor&&!archiveChecking&&snapshot?.consistency==='atomic'&&supportsEmptyGroupRemoval(binding)&&!groupCounts.has(group.id)&&snapshot.groups.some(g=>g.id===group.id&&g.revision===group.revision&&g.name===group.name);
  const reviewGroupRemoval=async(group:Group)=>{
    if(!canReviewGroup(group))return;
    const next={binding,group,checking:true};setGroupRemovalReview(next);
    let observation:ArchiveObservation|undefined;
    try{observation=await reconcileGroupMetadata()}catch{/* no eligibility */}
    setGroupRemovalReview(current=>current===next?{...next,checking:false,observation}:current);
  };
  const removalObservation=shownGroupRemovalReview?.observation;
  // A review can only use the exact two successful observations it requested,
  // not stale cached rows or a newer unrelated refresh that superseded it.
  const removalEligibility:RemovalEligibility=shownGroupRemovalReview&&removalObservation&&phase==='ready'&&archive.phase==='ready'&&removalObservation.active===snapshot&&removalObservation.archived===archive.rows?
    reviewEmptyGroup(shownGroupRemovalReview.group,removalObservation):{state:'unconfirmed'};
  const submitGroupRemoval=async(name:string)=>{
    if(!shownGroupRemovalReview||shownGroupRemovalReview.checking||archiveChecking||actionBusy||removalEligibility.state!=='eligible'||!supportsEmptyGroupRemoval(binding)||name!==shownGroupRemovalReview.group.name)return;
    const review=shownGroupRemovalReview,result=await groupRemoval.run(review.group,name);
    if(result)setGroupRemovalReview(current=>current===review?null:current);
  };



  const searchLabel=showProfiles&&remarksKnown?rt.search:t.search;
  const searchPlaceholder=showProfiles?`${searchLabel} Ctrl + F`:searchLabel;
  const searchField=<label className="ob-rec-search"><SearchIcon/><input ref={showProfiles?searchInputRef:undefined} aria-label={searchLabel} placeholder={searchPlaceholder} value={draft} onChange={e=>{setDraft(e.target.value);setQuery(e.target.value);setPage(1);}} disabled={unavailable||viewLocked}/></label>;
  const canImportConfig=typeof binding?.ImportPreviewProfileConfig==='function'&&typeof binding?.ListInstalledKernels==='function';
  const showFilterSelect=!detail&&(filterOpen||currentGroup!==null);
  const submitProfileJump=(e:FormEvent)=>{e.preventDefault();if(!listKnown||total===0||viewLocked)return;if(/^[0-9]+$/.test(profileJumpDraft)){const n=Number(profileJumpDraft);if(Number.isSafeInteger(n)&&n>=1&&n<=pages){setPage(n);return}}setProfileJumpDraft(String(page))};
  return <section className="ob-records" aria-label={showProfiles?t.profiles:t.groups}>
    {showProfiles?<header className="ob-rec-tabs">
      {detail&&<button className="ob-rec-btn" disabled={viewLocked} onClick={closeGroup}>{t.back}</button>}
      <h1 className={!favoritesOnly&&!archiveOpen&&!transferOpen&&!openedOnly?"ob-rec-active-tab":undefined}><button type="button" className="ob-rec-all-tab" aria-pressed={!favoritesOnly&&!archiveOpen&&!transferOpen&&!openedOnly} disabled={viewLocked||!!editor||!!versionEditor} onClick={()=>selectFavorites(false)}>{detailTitle??t.allProfiles}</button></h1>
      <button type="button" className={"ob-rec-tab"+(favoritesOnly&&!archiveOpen&&!transferOpen?" ob-rec-active-tab":"")} aria-pressed={favoritesOnly&&!archiveOpen&&!transferOpen} disabled={!favoriteFilterReady} title={favoriteFilterReady?undefined:ft.unavailable} onClick={()=>selectFavorites(true)}>{t.favorite}</button>
      <button type="button" className={"ob-rec-tab"+(openedOnly&&!archiveOpen&&!transferOpen?" ob-rec-active-tab":"")} aria-pressed={openedOnly&&!archiveOpen&&!transferOpen} disabled={!openedTabEnabled||openedChecking} title={!openedTabEnabled?pt.unavailable:undefined} onClick={selectOpened}>{t.opened}</button>
      <button type="button" className={"ob-rec-tab"+(transferOpen?" ob-rec-active-tab":"")} aria-pressed={transferOpen} disabled={!transferTabEnabled} title={transferTabEnabled?t.transfer:t.unavailable} onClick={selectTransfer}>{t.transfer}</button>
      <button type="button" className={"ob-rec-tab"+(archiveOpen?" ob-rec-active-tab":"")} aria-pressed={archiveOpen} disabled={!archiveTabEnabled} title={archiveTabEnabled?at.scope:at.unavailable} onClick={selectArchive}><TrashIcon/>{supportsArchiveList(binding)?at.tab:t.trash}</button>
      <div className="ob-rec-tabs-suffix">
        <span style={{position:'relative',display:'inline-flex'}}>
          <button type="button" className="ob-rec-tab-icon-btn" aria-label={t.tabSettings} title={t.tabSettings} aria-expanded={tabSettingsOpen} onClick={()=>{setTabSettingsOpen(v=>!v);setColSettingsOpen(false);}}><GearIcon/></button>
          {tabSettingsOpen&&<div className="ob-rec-split-menu" role="menu" style={{right:0,left:'auto',top:'calc(100% + 4px)',minWidth:180}}>
            <label style={{display:'flex',alignItems:'center',gap:6,padding:'6px 10px',fontSize:12,cursor:'pointer'}}><input type="checkbox" checked={compactRows} onChange={e=>setCompactRows(e.target.checked)}/>{locale==='en'?'Compact rows':'紧凑行高'}</label>
            <label style={{display:'flex',alignItems:'center',gap:6,padding:'6px 10px',fontSize:12,cursor:'pointer'}}><input type="checkbox" checked={showRemarks} onChange={e=>setShowRemarks(e.target.checked)}/>{locale==='en'?'Show remarks':'默认显示备注'}</label>
            <button type="button" role="menuitem" onClick={()=>{setCompactRows(false);setVisibleCols({remark:true,tags:true,project:true,lastOpened:true});try{localStorage.removeItem('ob-profile-cols');}catch{}setTabSettingsOpen(false);}}>{locale==='en'?'Reset view defaults':'重置视图默认'}</button>
          </div>}
        </span>
        <button type="button" className="ob-rec-tab-icon-btn" aria-label={t.tabTags} title={t.tabTags} disabled={!snapshot?.catalog} onClick={()=>setTagManagerOpen(true)}><TagIcon/></button>
      </div>
    </header>:<header className="ob-rec-group-header"><h1>{t.groups}</h1><form className="ob-rec-group-search" onSubmit={search}>{searchField}</form><button className="ob-rec-btn ob-rec-primary" disabled={!canCreate} onClick={()=>openEditor(createKind)}>＋ {t.newGroup}</button><span className="ob-rec-toolbar-divider" aria-hidden="true"/><button className="ob-rec-btn ob-rec-icon-btn" aria-label={t.refresh} title={t.refresh} disabled={busy||unavailable||viewLocked} onClick={()=>void refreshRecordLists()}><RefreshIcon/></button></header>}
    {toolNotice&&<p className="ob-rec-notice" role="status">{toolNotice}</p>}
    {groupRemoval.outcome&&<p className={groupRemoval.outcome==='deleted'?'ob-rec-notice':'ob-rec-error'} role={groupRemoval.outcome==='deleted'?'status':'alert'}>{gt[groupRemoval.outcome]}</p>}
    {archiveAction.outcome&&<p className={archiveAction.outcome==='archived'||archiveAction.outcome==='restored'?'ob-rec-notice':'ob-rec-error'} role={archiveAction.outcome==='archived'||archiveAction.outcome==='restored'?'status':'alert'}>{at[archiveAction.outcome]}</p>}
    {showProfiles&&transferOpen?<TransferPanel binding={transferBinding} locale={locale==='en'?'en':locale==='ru'?'ru':'zh-CN'} profiles={snapshot?.profiles??[]} defaultGroupId={detail?.id??currentGroup??''} onImported={async()=>{await refresh();}}/>:showProfiles&&archiveOpen?<ArchivedProfiles binding={binding} catalog={archive} t={t} at={at} pt={pt} groups={snapshot?.groups??[]} fixedGroup={detail?.id} coherent={archiveCoherent} checking={archiveChecking} locked={viewLocked||!!editor||!!versionEditor} showRemarks={showRemarks} safe={archiveRowSafe} onRestore={row=>openArchiveDraft(row,false)} onPurge={()=>{void refresh();void reconcileArchive();}} onHistory={row=>{if(archiveRowSafe(row)&&!viewLocked&&!editor&&!versionEditor)setVersionEditor(row)}} onRefresh={()=>void reconcileArchive()} onProcessRefresh={()=>void reconcileArchive()}/>:<>
    {showProfiles&&<form className="ob-rec-toolbar" onSubmit={search}>
      <div className="ob-rec-split" ref={splitRef}>
        <button className="ob-rec-btn ob-rec-quick" type="button" disabled={!canCreate||favoritesOnly||openedOnly} title={canCreate&&!favoritesOnly&&!openedOnly?m.newProfile:t.unavailable} onClick={()=>openEditor(createKind)}><QuickCreateIcon/>{t.quick}</button>
        <button className="ob-rec-btn ob-rec-quick ob-rec-split-toggle" type="button" aria-label={bcText.title} aria-haspopup="menu" aria-expanded={splitOpen} title={bcText.title+' / '+fpText.importConfig} disabled={viewLocked||favoritesOnly||openedOnly} onClick={()=>setSplitOpen(v=>!v)}><GearIcon/></button>
        {splitOpen&&<div className="ob-rec-split-menu" role="menu">
          {canBatchCreate(binding)&&<button type="button" role="menuitem" disabled={!canCreate||favoritesOnly||openedOnly||!!batchOpen} onClick={()=>{setSplitOpen(false);setBatchOpen(true)}}>{bcText.title}</button>}
          {canImportConfig&&<button type="button" role="menuitem" disabled={!editable||favoritesOnly||openedOnly||!!importConfigOpen} onClick={()=>{setSplitOpen(false);setImportConfigOpen(true)}}>{fpText.importConfig}</button>}
          {snapshot&&snapshot.profiles.length>0&&<button type="button" role="menuitem" onClick={()=>{setSplitOpen(false);downloadTextFile('openbrowser-profiles.csv',exportProfilesCSV(snapshot.profiles,snapshot.groups));setToolNotice(locale==='en'?`Exported ${snapshot.profiles.length} profiles to CSV.`:`已导出 ${snapshot.profiles.length} 个窗口 CSV。`);}}>{locale==='en'?'Export CSV':'导出 CSV'}</button>}
          {!canBatchCreate(binding)&&!canImportConfig&&<button type="button" role="menuitem" disabled>{t.unavailable}</button>}
        </div>}
      </div>
      {searchField}
      {!detail&&<><span className="ob-rec-toolbar-divider" aria-hidden="true"/><button type="button" className="ob-rec-btn ob-rec-filter-toggle" aria-expanded={showFilterSelect} disabled={unavailable||!snapshot||viewLocked} onClick={()=>setFilterOpen(v=>!v)}><FilterIcon/>{t.filter}</button>{showFilterSelect&&<label className="ob-rec-filter"><select aria-label={t.filterByGroup} disabled={unavailable||!snapshot||viewLocked} value={currentGroup??'*'} onChange={e=>selectGroup(e.target.value==='*'?null:e.target.value)}>
        <option value="*">{t.allGroups}</option><option value="">{t.unassigned}</option>
        {missingGroup&&currentGroup&&<option value={currentGroup}>{t.unknownGroup}</option>}
        {snapshot?.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select></label>}</>}
      {selectedRows.length>0&&<button className="ob-rec-btn" type="button" disabled={!batchCanSelect} title={batchText.limit} onClick={openBatchReview}>{batchText.move} ({selectedRows.length})</button>}
      <div className="ob-rec-toolbar-right">
        <button type="button" className="ob-rec-ai-btn" disabled={!onOpenAutomation} title={onOpenAutomation?t.aiAuto:t.unavailable} onClick={onOpenAutomation}><AiBotIcon/>{t.aiAuto}</button>
        <button type="button" className="ob-rec-btn" disabled={proxyTesting||!binding?.CheckPreviewProxy||!snapshot} title={binding?.CheckPreviewProxy?t.testAllProxies:t.unavailable} onClick={()=>void runBatchProxyTest()}><GaugeIcon/>{proxyTesting?(locale==='en'?'Testing…':'检测中…'):t.testAllProxies}</button>
        <span style={{position:'relative',display:'inline-flex'}}>
          <button type="button" className="ob-rec-btn ob-rec-icon-btn" aria-label={t.columnSettings} title={t.columnSettings} aria-expanded={colSettingsOpen} onClick={()=>{setColSettingsOpen(v=>!v);setTabSettingsOpen(false);}}><SlidersIcon/></button>
          {colSettingsOpen&&<div className="ob-rec-split-menu" role="menu" style={{right:0,left:'auto',top:'calc(100% + 4px)',minWidth:160}}>
            {(['remark','tags','project','lastOpened'] as const).map(k=><label key={k} style={{display:'flex',alignItems:'center',gap:6,padding:'6px 10px',fontSize:12,cursor:'pointer'}}><input type="checkbox" checked={visibleCols[k]} onChange={()=>toggleCol(k)}/>{k==='remark'?t.remark:k==='tags'?t.tags:k==='project'?t.project:t.lastOpened}</label>)}
          </div>}
        </span>
        <span className="ob-rec-toolbar-divider" aria-hidden="true"/>
        <button className="ob-rec-btn ob-rec-icon-btn" aria-label={t.refresh} title={t.refresh} type="button" disabled={busy||unavailable||viewLocked||openedChecking} onClick={()=>void refreshRecordLists()}><RefreshIcon/></button>
      </div>
    </form>}
    {showProfiles&&archiveConflicts.size>0&&<p role="alert" className="ob-rec-error">{at.inconsistent}</p>}
    {showProfiles&&processes.recoveryPhase==='error'&&<p role="alert" className="ob-rec-error">{pt.markerReadFailed}</p>}
    {showProfiles&&processes.phase==='error'&&<p role="alert" className="ob-rec-error">{pt.readFailed}</p>}
    {showProfiles&&processes.stale&&<p role="alert" className="ob-rec-error">{pt.stale}</p>}
    {createUnavailable&&<p className="ob-rec-error" role="alert">{m.creationUnavailable}</p>}
    {outcome&&<p className={outcome==='saved'?'ob-rec-notice':'ob-rec-error'} role={outcome==='saved'?'status':'alert'}>{m[outcome]}</p>}
    {showProfiles&&(fieldSearchUnavailable||tagSearchUnavailable||typeof binding?.SetPreviewProfileTags==='function'&&phase==='ready'&&!!snapshot&&!snapshot.catalog)&&<p role="alert" className="ob-rec-error">{fieldSearchUnavailable?t.searchFieldUnavailable:tagText.unavailable}</p>}
    {tagAction.pending&&<p className="ob-rec-notice" role="status">{tagText.saving}</p>}
    {tagAction.outcome&&<p className={tagAction.outcome==='saved'?'ob-rec-notice':'ob-rec-error'} role={tagAction.outcome==='saved'?'status':'alert'}>{tagText[tagAction.outcome]}</p>}
    {favoriteAction.pending&&<p className="ob-rec-notice" role="status">{ft.saving}</p>}
    {favoriteAction.outcome&&<p className={favoriteAction.outcome==='saved'?'ob-rec-notice':'ob-rec-error'} role={favoriteAction.outcome==='saved'?'status':'alert'}>{ft[favoriteAction.outcome]}</p>}
    {batchAction.result&&<BatchMoveNotice result={batchAction.result} t={batchText}/>}
    {blankAction.pending&&<p className="ob-rec-notice" role="status">{blankText.saving}</p>}
    {blankAction.outcome&&<p className={blankAction.outcome==='saved'?'ob-rec-notice':'ob-rec-error'} role={blankAction.outcome==='saved'?'status':'alert'}>{blankText[blankAction.outcome]}</p>}
    {remarkAction.pending&&<p className="ob-rec-notice" role="status">{rt.saving}</p>}
    {remarkAction.outcome&&<p className={remarkAction.outcome==='saved'?'ob-rec-notice':'ob-rec-error'} role={remarkAction.outcome==='saved'?'status':'alert'}>{rt[remarkAction.outcome]}</p>}
    {busy&&snapshot&&<p className="ob-rec-notice" role="status">{t.loading}</p>}
    {phase==='error'&&snapshot&&<p className="ob-rec-error" role="alert">{t.readStale}</p>}
    <div className="ob-rec-table-scroll" aria-busy={busy}>
      <table className={'ob-rec-table'+(compactRows?' ob-rec-compact':'')} aria-label={showProfiles?t.profiles:t.groups}>
        <thead><tr>{showProfiles?
            [t.number,t.profileName,t.operation,t.remark,t.tags,t.project,t.lastOpened,t.other].map((x,i)=>{
              if((i===3&&!visibleCols.remark)||(i===4&&!visibleCols.tags)||(i===5&&!visibleCols.project)||(i===6&&!visibleCols.lastOpened))return null;
              return <th key={i} scope="col" aria-sort={i===(order?.field==='name'?1:order?.field==='lastOpened'?6:order?.field==='previewNumber'&&hasNumbers?0:-1)?order?.direction:undefined}>{i===1||i===6?sortButton(i===1?'name':'lastOpened',x):i===0&&batchAvailable&&visible.length>0?<span className="ob-rec-batch-column"><input type="checkbox" aria-label={batchText.selectAll} title={batchText.limit} checked={pageSelected} ref={node=>{if(node)node.indeterminate=!pageSelected&&selectedRows.length>0}} disabled={!batchCanSelect||eligibleVisible.length===0||eligibleVisible.length>MAX_BATCH_MOVE} onChange={event=>selectPage(event.target.checked)}/>{hasNumbers?sortButton('previewNumber',x):x}</span>:i===0&&visible.length===0?<span className="ob-rec-batch-column"><input type="checkbox" aria-label={batchText.selectAll} disabled/><span className="ob-rec-sort-static">{x}<SortGlyph/></span></span>:i===0&&hasNumbers?sortButton('previewNumber',x):i===3&&anyKnownRemark?<span className="ob-rec-note-header">{x}<button type="button" className="ob-rec-note-eye" aria-label={showRemarks?rt.hide:rt.show} title={showRemarks?rt.hide:rt.show} aria-pressed={showRemarks} disabled={viewLocked} onClick={()=>setShowRemarks(v=>!v)}><NoteEyeIcon visible={showRemarks}/></button></span>:i===3&&visible.length===0?<span className="ob-rec-note-header">{x}<span className="ob-rec-note-eye-static" aria-hidden="true"><NoteEyeIcon visible={true}/></span></span>:x}</th>;
            }):
            [<th key="g0" scope="col">{t.groupInfo}</th>,<th key="g1" scope="col">{t.operation}</th>,<th key="g2" scope="col">{t.groupCount}</th>,<th key="g3" scope="col">{t.other}</th>]}</tr></thead>
        <tbody>{showProfiles?(visible as Profile[]).map(row=><tr key={row.id}>
          <td>{batchAvailable?<span className="ob-rec-batch-column"><input type="checkbox" aria-label={batchText.select+' · '+row.name} title={batchText.limit} checked={selectedRows.some(selected=>selected.id===row.id)} disabled={!batchCanSelect||!eligibleVisible.some(current=>current.id===row.id)||selectedRows.length>=MAX_BATCH_MOVE&&!selectedRows.some(selected=>selected.id===row.id)} onChange={event=>selectRow(row,event.target.checked)}/>{numberCell(row)}</span>:numberCell(row)}</td><th scope="row"><span className="ob-rec-name">{row.name}</span><small title={t.version} className="ob-rec-version">{row.family==='chromium'?'Chromium':'Firefox'} {row.version}</small></th>
          <td><ProcessActionCell row={row} controller={processes} t={pt} locked={archiveConflicts.has(row.id)||viewLocked||!!editor||!!versionEditor} profileReady={phase==='ready'} refreshProfiles={()=>void refresh()}/></td>
          {visibleCols.remark&&<td>{typeof row.remark==='string'&&(row.remark.length>0||canSetRemark(binding,row))?<div className="ob-rec-note-cell"><button type="button" className={'ob-rec-btn ob-rec-icon-btn ob-rec-note-icon'+(row.remark?' ob-rec-note-filled':'')} aria-label={noteCanEdit(row)?(row.remark?rt.edit:rt.add):rt.view} title={noteCanView(row)?(noteCanEdit(row)?(row.remark?rt.edit:rt.add):rt.view):rt.unavailable} disabled={!noteCanView(row)} onClick={()=>openRemark(row)}><NoteIcon filled={row.remark.length>0}/></button>{showRemarks&&row.remark!==''&&<span className="ob-rec-note-preview"><bdi>{row.remark}</bdi></span>}</div>:t.notKnown}</td>}{visibleCols.tags&&<td>{snapshot?.catalog?.rows.has(row.id)?<span className="ob-rec-tags-cell">{snapshot.catalog.rows.get(row.id)!.tags.map(v=><bdi className="ob-rec-tag" key={v}>{v}</bdi>)}{typeof binding?.SetPreviewProfileTags==='function'?<button type="button" className="ob-rec-btn ob-rec-icon-btn" aria-label={tagText.edit+' · '+row.name} title={tagText.edit} disabled={!canEditTags(row)} onClick={()=>openTags(row)}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M3 3h8l10 10-8 8L3 11z"/><circle cx="7.5" cy="7.5" r="1"/></svg></button>:snapshot.catalog.rows.get(row.id)!.tags.length===0?t.notKnown:null}</span>:t.notKnown}</td>}
          {visibleCols.project&&<td><span className="ob-rec-group-chip"><GroupIcon/>{row.groupId===''?t.unassigned:(byGroup.get(row.groupId)??t.unknownGroup)}</span></td>}
          {visibleCols.lastOpened&&<td>{lastStart(row)}</td>}<td>{typeof row.favorite==='boolean'&&<button type="button" className="ob-rec-btn ob-rec-icon-btn ob-rec-bookmark" aria-label={row.favorite?ft.remove:ft.add} aria-pressed={row.favorite} title={profileEditable(row)&&favoritesKnown&&!editor&&canSetFavorite(binding,row)?(row.favorite?ft.remove:ft.add):ft.unavailable} disabled={!profileEditable(row)||!favoritesKnown||!!editor||!canSetFavorite(binding,row)} onClick={()=>toggleFavorite(row)}><BookmarkIcon selected={row.favorite}/></button>}<button className="ob-rec-btn" disabled={!profileEditable(row)||!supportsMutation(binding,{kind:'profile',row})} onClick={()=>openEditor({kind:'profile',row})}>{m.rename}</button>{typeof binding?.ClearPreviewProfileCache==='function'&&!running(row.id)&&<button type="button" className="ob-rec-btn" disabled={!profileEditable(row)||!!editor||!!versionEditor} title={locale==='en'?'Clear disposable cache (keeps Cookies & storage)':'清理缓存（保留 Cookie 与存储）'} onClick={()=>void clearCacheFor(row)}>{locale==='en'?'Clear cache':'清理缓存'}</button>}{typeof row.openBlankPage==='boolean'&&typeof binding?.SetPreviewProfileOpenBlankPage==='function'&&<button type="button" className="ob-rec-btn" aria-label={blankText.label+' · '+row.name} aria-pressed={row.openBlankPage} title={blankText.scope} disabled={!blankCanEdit(row)} onClick={()=>toggleBlankPage(row)}>{row.openBlankPage?blankText.blank:blankText.native}</button>}{row.family==='chromium'&&extensionsCapable(binding)&&<button type="button" className="ob-rec-btn" disabled={!profileEditable(row)||!!editor||!!versionEditor} title={exText.title+' · '+row.name} aria-label={exText.title+' · '+row.name} onClick={()=>setExtensionsRow(row)}>{exText.title}{row.extensionIds?.length?` (${row.extensionIds.length})`:''}</button>}{tabsCapable(binding)&&running(row.id)&&<button type="button" className="ob-rec-btn" disabled={!!editor||!!versionEditor} title={tbText.title+' · '+row.name} onClick={()=>setTabsRow(row)}>{tbText.title}</button>}{supportsFingerprintEditor(binding)&&<button type="button" className="ob-rec-btn" disabled={!profileEditable(row)||!!editor} title={fpText.edit+' · '+row.name} onClick={()=>setFingerprintEditor({binding,row})}>{fpText.title}</button>}{(supportsVersionManagement(binding,row)||supportsManualBackup(binding,row))&&<button className="ob-rec-btn" disabled={!editable||!versionSafe(row)||!!editor} title={!versionSafe(row)?(supportsVersionManagement(binding,row)?vt.unsafe:bt.unsafe):(supportsVersionManagement(binding,row)?vt.title:bt.title)} onClick={()=>setVersionEditor(row)}>{supportsVersionManagement(binding,row)?vt.title:bt.title}</button>}{supportsArchiveList(binding)&&typeof binding.ArchivePreviewProfile==='function'&&<button type="button" className="ob-rec-btn ob-rec-archive-btn" disabled={!editable||!!editor||!versionSafe(row)||!supportsArchiveAction(binding,row,true)} title={!versionSafe(row)?at.unsafe:at.archive} onClick={()=>openArchiveDraft(row,true)}>{at.archive}</button>}</td>
        </tr>):(visible as Group[]).map(row=><tr key={row.id}>
          <th scope="row"><span className="ob-rec-group-name"><span className="ob-rec-grip-inline" aria-hidden="true"><GripIcon/></span><GroupIcon/>{row.name}</span></th><td><button className="ob-rec-btn" disabled={viewLocked} onClick={()=>openGroup(row)}>{t.details}</button></td>
          <td>{groupCounts.get(row.id)??0}</td><td><button className="ob-rec-btn" disabled={!editable||!supportsMutation(binding,{kind:'group',row})} onClick={()=>openEditor({kind:'group',row})}>{m.renameGroup}</button><button type="button" className="ob-rec-btn ob-rec-group-remove-btn" aria-label={gt.review+' · '+row.name} disabled={!canReviewGroup(row)} title={!supportsEmptyGroupRemoval(binding)?gt.unavailable:groupCounts.has(row.id)?gt.activeReference:gt.review} onClick={()=>void reviewGroupRemoval(row)}>{gt.review}</button></td>
        </tr>)}</tbody>
      </table>
      {unavailable&&<p className="ob-rec-empty" role="status">{t.host}</p>}
      {busy&&!snapshot&&<p className="ob-rec-empty" role="status">{t.loading}</p>}
      {phase==='error'&&!snapshot&&<p className="ob-rec-empty ob-rec-error" role="alert">{t.readFailed}</p>}
      {phase==='ready'&&missingGroup&&<p className="ob-rec-error" role="status">{t.unknownGroup}</p>}
      {openedOnly&&openedIDs===undefined&&<p className="ob-rec-empty ob-rec-error" role={openedChecking||busy||processes.pending?'status':'alert'}>{openedChecking||busy||processes.pending?pt.openedReading:pt.openedUnknown}</p>}
      {favoritesOnly&&snapshot&&!favoritesKnown&&<p className="ob-rec-empty ob-rec-error" role="status">{ft.unavailable}</p>}
      {emptyState&&!missingGroup&&(showProfiles&&openedOnly?<p className="ob-rec-empty">{query.trim()||currentGroup!==null?pt.openedNoMatch:pt.openedEmpty}</p>:showProfiles&&favoritesOnly?<p className="ob-rec-empty">{query.trim()||currentGroup!==null?ft.noMatch:ft.empty}</p>:showProfiles&&!query.trim()&&currentGroup===null?
        <EmptyProfileIllustration title={t.emptyProfiles} description={t.emptyProfilesDesc} createLabel={m.newProfile} canCreate={canCreate} onCreate={()=>openEditor(createKind)}/>:
        <p className="ob-rec-empty">{query.trim()||currentGroup!==null?t.noMatch:t.emptyGroups}</p>)}
    </div>
    {/* Persistent preview notices stay outside the scrolling table, above
        its pager. Never hide them to align the legacy column headers. */}
    <div className="ob-rec-advisories">
      <div className="ob-rec-notice" role="note">{supportsAny?m.localOnly:t.pending}</div>
      {showProfiles&&(processes.enabled||processes.recoveryPhase!=='unavailable')&&<div className="ob-rec-notice ob-rec-process-notice">
        <span>{pt.scope}</span><button className="ob-rec-btn" disabled={viewLocked||openedChecking} onClick={()=>void (openedOnly?refreshOpened():processes.refresh())}>{pt.refresh}</button>
      </div>}
    </div>
    <footer className="ob-rec-footer"><span aria-live="polite">{t.total} {listKnown?total:t.notKnown}{t.totalUnit?' '+t.totalUnit:''}</span>
      <label><select aria-label={t.each} value={size} disabled={!listKnown||viewLocked} onChange={e=>{setSize(Number(e.target.value));setPage(1);}}>{PAGE_SIZES.map(value=><option value={value} key={value}>{value} {t.each}</option>)}</select></label>
      <div className="ob-rec-footer-right">
        {!showProfiles?<><GroupPageJump page={page} pages={pages} ready={phase==='ready'&&listKnown&&total>0} locked={viewLocked||!!editor||!!versionEditor} scope={JSON.stringify([query,size])} t={t} onJump={setPage}/>
        <span aria-live="polite">{t.page} {listKnown?page:t.notKnown} {t.of} {listKnown?pages:t.notKnown}</span></>:
        <form className="ob-rec-profile-jump" onSubmit={submitProfileJump}><label>{t.jumpToPage} <input type="text" inputMode="numeric" aria-label={t.jumpToPage} value={listKnown?profileJumpDraft:t.notKnown} disabled={!listKnown||total===0||viewLocked} onChange={e=>setProfileJumpDraft(e.target.value)}/></label></form>}
        <button type="button" className="ob-rec-page-arrow" aria-label={t.previous} title={t.previous} disabled={!listKnown||viewLocked||page<=1} onClick={()=>setPage(page-1)}><ChevronIcon dir="left"/></button>
        {!showProfiles&&total>0&&<span className="ob-rec-page-badge" aria-current="page">{page}</span>}
        <button type="button" className="ob-rec-page-arrow" aria-label={t.next} title={t.next} disabled={!listKnown||viewLocked||page>=pages} onClick={()=>setPage(page+1)}><ChevronIcon dir="right"/></button>
      </div>
    </footer></>}
    {shownBatchReview&&<BatchMoveDialog rows={shownBatchReview.rows} groups={shownBatchReview.groups} observedGroups={snapshot?.groups??[]} safe={batchSafe} busy={!!batchAction.pending} t={batchText} onClose={()=>{if(!batchAction.pending)setBatchReview(null)}} onConfirm={destination=>void submitBatchMove(destination)}/>}
    {shownTag&&<TagEditor key={shownTag.row.id+':'+shownTag.entry.tagRevision} entry={shownTag.entry} name={shownTag.row.name} t={tagText} safe={tagSafe} saving={!!tagAction.pending} onSave={submitTags} onClose={()=>{if(!tagAction.pending)setTagDraft(null)}}/>}
    {shownRemarkEditor&&<RemarkEditor key={shownRemarkEditor.row.id+':'+shownRemarkEditor.row.revision} row={shownRemarkEditor.row} t={rt} editable={shownRemarkEditor.editable} safe={remarkSafe&&(!shownRemarkEditor.editable||remarksKnown&&canSetRemark(binding,shownRemarkEditor.row))} saving={!!remarkAction.pending} onSave={submitRemark} onClose={()=>{if(!remarkAction.pending)setRemarkEditor(null)}}/>}
    {batchOpen&&binding&&<BatchCreateDialog binding={binding as ProfileBinding&BatchCreateBinding} groupId={detail?.id??currentGroup??''} groups={snapshot?.groups??[]} t={bcText} safe={phase==='ready'} busy={actionBusy} onClose={()=>setBatchOpen(false)} onDone={async()=>{await refresh();}}/>}
    {importConfigOpen&&binding&&<ProfileConfigImportDialog binding={binding} groups={snapshot?.groups??[]} initialGroupId={detail?.id??currentGroup??''} t={fpText} safe={phase==='ready'} busy={actionBusy} onClose={()=>setImportConfigOpen(false)} onDone={async()=>{await refresh();}}/>}
    {extensionsRow&&binding&&<ExtensionsDialog key={extensionsRow.id+':'+extensionsRow.revision} binding={binding as ProfileBinding&ExtensionAssignBinding} row={extensionsRow} t={exText} safe={phase==='ready'} busy={actionBusy} onClose={()=>setExtensionsRow(null)} onSaved={async()=>{await refresh();}}/>}
    {tabsRow&&binding&&<TabsDialog key={tabsRow.id} binding={binding as ProfileBinding&TabsBinding} row={tabsRow} t={tbText} safe={phase==='ready'} busy={actionBusy} onClose={()=>setTabsRow(null)}/>}
    {shownFingerprintEditor&&binding&&<FingerprintEditor key={shownFingerprintEditor.row.id} binding={binding} row={shownFingerprintEditor.row} t={fpText} safe={phase==='ready'&&!!snapshot?.profiles.some(p=>sameObservedProfile(p,shownFingerprintEditor.row))} busy={actionBusy} onClose={()=>setFingerprintEditor(null)} onReconcile={async()=>{await refresh();}} onRowUpdated={next=>setFingerprintEditor(cur=>cur&&cur.row.id===shownFingerprintEditor.row.id?{...cur,row:{...cur.row,...next}}:cur)}/>}
    {versionEditor&&binding&&<VersionManager binding={binding} profile={versionEditor} locale={locale} safe={versionSafe(versionEditor)} onClose={()=>setVersionEditor(null)} onBusy={busyChange} onReconcile={()=>{void refresh();void processes.refresh();}} onBackupReconcile={async()=>{
      if(versionEditor.archived===true){const result=await reconcileArchive();return coherentArchive(result.active,result.archived)?{profiles:result.archived!,groups:result.active!.groups}:undefined;}
      const [result]=await Promise.all([refresh(),processes.refresh(true)]);return result;
    }}/>}
    {shownArchiveDraft&&<ArchiveConfirmation row={shownArchiveDraft.row} target={shownArchiveDraft.target} t={at} preparing={archiveChecking} safe={archiveRowSafe(shownArchiveDraft.row)&&supportsArchiveAction(binding,shownArchiveDraft.row,shownArchiveDraft.target)} busy={!!archiveAction.pending} onClose={()=>{if(!archiveAction.pending)setArchiveDraft(null)}} onConfirm={()=>void submitArchive()}/>}
    {shownGroupRemovalReview&&<GroupRemovalReview key={shownGroupRemovalReview.group.id+':'+shownGroupRemovalReview.group.revision} group={shownGroupRemovalReview.group} t={gt} eligibility={removalEligibility} checking={shownGroupRemovalReview.checking||archiveChecking} busy={!!groupRemoval.pending} onClose={()=>{if(!groupRemoval.pending)setGroupRemovalReview(null)}} onConfirm={name=>void submitGroupRemoval(name)}/>}
    {tagManagerOpen&&snapshot&&<TagManagerDialog binding={binding} profiles={snapshot.profiles} catalogRows={snapshot.catalog?.rows} locale={locale} onClose={()=>setTagManagerOpen(false)} onUpdated={async()=>{await refresh();}}/>}
    {editor&&<DraftEditor draft={editor} binding={binding} templateBinding={templateBinding} groups={snapshot?.groups??[]} t={t} m={m} onClose={()=>setEditor(null)} onOutcome={done} onBusy={busyChange}/>}
  </section>;
}
