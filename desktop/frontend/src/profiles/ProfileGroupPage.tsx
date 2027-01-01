import {useEffect,useMemo,useState,type FormEvent} from 'react';
import {countByGroup,searchGroups,searchProfiles,type ProfileBinding,type Profile,type Group} from './data';
import {labels,type Labels} from './labels';
import {useSnapshot} from './useSnapshot';

export type Section = 'profiles'|'groups';
export type ProfileGroupPageProps={binding?:ProfileBinding;section:Section;locale:string};
const PAGE_SIZES=[10,20,50] as const;
function RefreshIcon(){return <svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20.4 12a8.4 8.4 0 1 1-2.5-5.9M20 3v6h-6"/></svg>}
function SearchIcon(){return <svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg>}
function GroupIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinejoin="round" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Z M3 12l9 5 9-5M3 16l9 5 9-5"/></svg>}
export function ProfileGroupPage(props:ProfileGroupPageProps) {
  // Force separate query/detail state when parent navigation changes section.
  return <RecordSection key={props.section} {...props}/>;
}
function RecordSection({binding,section,locale}:ProfileGroupPageProps){
  const t=labels(locale);
  const {snapshot,phase,refresh}=useSnapshot(binding);
  const [draft,setDraft]=useState(''), [query,setQuery]=useState('');
  const [groupSelection,setGroupSelection]=useState<string|null>(null);
  const [detail,setDetail]=useState<Group|null>(null);
  const [requestedPage,setPage]=useState(1), [size,setSize]=useState<number>(10);
  const showProfiles=section==='profiles'||detail!==null;
  const byGroup=useMemo(()=>new Map(snapshot?.groups.map(g=>[g.id,g.name])??[]),[snapshot]);
  const groupCounts=useMemo(()=>countByGroup(snapshot?.profiles??[]),[snapshot]);
  // A group removed during a refresh is explicitly unavailable, not converted to "all".
  const currentGroup=detail?.id??groupSelection;
  const profiles=useMemo(()=>snapshot&&showProfiles?searchProfiles(snapshot,query,currentGroup):[],[snapshot,showProfiles,query,currentGroup]);
  const groups=useMemo(()=>snapshot&&!showProfiles?searchGroups(snapshot,query):[],[snapshot,showProfiles,query]);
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
  const openGroup=(g:Group)=>{setDetail(g);selectGroup(null);clearQuery();};
  const closeGroup=()=>{setDetail(null);clearQuery();};
  const emptyState=phase==='ready'&&snapshot&&total===0;
  return <section className="ob-records" aria-label={showProfiles?t.profiles:t.groups}>
    {showProfiles?<header className="ob-rec-tabs">
      {detail&&<button className="ob-rec-btn" onClick={closeGroup}>{t.back}</button>}
      <h1>{detailTitle??t.allProfiles}</h1>
      {[t.favorite,t.opened,t.transfer,t.trash].map(label=><button className="ob-rec-tab" key={label} {...disabled}>{label}</button>)}
    </header>:<header className="ob-rec-group-header"><h1>{t.groups}</h1><button className="ob-rec-btn ob-rec-primary" {...disabled}>＋ {t.newGroup}</button><button className="ob-rec-btn ob-rec-icon-btn" aria-label={t.refresh} title={t.refresh} disabled={busy||unavailable} onClick={()=>void refresh()}><RefreshIcon/></button></header>}
    <form className="ob-rec-toolbar" onSubmit={search}>
      {showProfiles&&<button className="ob-rec-btn ob-rec-quick" type="button" {...disabled}>{t.quick}</button>}
      <label className="ob-rec-search"><SearchIcon/><input aria-label={t.search} placeholder={t.search} value={draft} onChange={e=>{setDraft(e.target.value); setQuery(e.target.value);setPage(1);}} disabled={unavailable}/></label>
      {showProfiles&&!detail&&<label className="ob-rec-filter">{t.filter}<select aria-label={t.filterByGroup} disabled={unavailable||!snapshot} value={currentGroup??'*'} onChange={e=>selectGroup(e.target.value==='*'?null:e.target.value)}>
        <option value="*">{t.allGroups}</option><option value="">{t.unassigned}</option>
        {missingGroup&&currentGroup&&<option value={currentGroup}>{t.unknownGroup}</option>}
        {snapshot?.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select></label>}
      {showProfiles&&<button className="ob-rec-btn ob-rec-icon-btn ob-rec-right" aria-label={t.refresh} title={t.refresh} type="button" disabled={busy||unavailable} onClick={()=>void refresh()}><RefreshIcon/></button>}
    </form>
    <div className="ob-rec-notice" role="note">{t.pending}</div>
    <div className="ob-rec-table-scroll" aria-busy={busy}>
      <table className="ob-rec-table" aria-label={showProfiles?t.profiles:t.groups}>
        <thead><tr>{showProfiles?
            [t.number,t.profileName,t.operation,t.remark,t.tags,t.project,t.lastOpened,t.other].map((x,i)=><th key={i} scope="col">{x}</th>):
            [t.groupInfo,t.operation,t.groupCount,t.other].map((x,i)=><th key={i} scope="col">{x}</th>)}</tr></thead>
        <tbody>{showProfiles?(visible as Profile[]).map(row=><tr key={row.id}>
          <td>{t.notKnown}</td><th scope="row"><span className="ob-rec-name">{row.name}</span><small title={t.version} className="ob-rec-version">{row.family==='chromium'?'Chromium':'Firefox'} {row.version}</small></th>
          <td><button className="ob-rec-btn" {...disabled}>{t.open}</button></td><td>{t.notKnown}</td><td>{t.notKnown}</td>
          <td><span className="ob-rec-group-chip"><GroupIcon/>{row.groupId===''?t.unassigned:(byGroup.get(row.groupId)??t.unknownGroup)}</span></td>
          <td>{t.notKnown}</td><td>{t.notKnown}</td>
        </tr>):(visible as Group[]).map(row=><tr key={row.id}>
          <th scope="row"><span className="ob-rec-group-name"><GroupIcon/>{row.name}</span></th><td><button className="ob-rec-btn" onClick={()=>openGroup(row)}>{t.details}</button></td>
          <td>{groupCounts.get(row.id)??0}</td><td>{t.notKnown}</td>
        </tr>)}</tbody>
      </table>
      {unavailable&&<p className="ob-rec-empty" role="status">{t.host}</p>}
      {busy&&!snapshot&&<p className="ob-rec-empty" role="status">{t.loading}</p>}
      {phase==='error'&&<p className={snapshot?'ob-rec-error':'ob-rec-empty ob-rec-error'} role="alert">{snapshot?t.readStale:t.readFailed}</p>}
      {phase==='ready'&&missingGroup&&<p className="ob-rec-error" role="status">{t.unknownGroup}</p>}
      {emptyState&&!missingGroup&&<p className="ob-rec-empty">{query.trim()||currentGroup!==null?t.noMatch:showProfiles?t.emptyProfiles:t.emptyGroups}</p>}
    </div>
    <footer className="ob-rec-footer"><span aria-live="polite">{t.total} {snapshot?total:t.notKnown}</span>
      <label><select aria-label={t.each} value={size} disabled={!snapshot} onChange={e=>{setSize(Number(e.target.value));setPage(1);}}>{PAGE_SIZES.map(value=><option value={value} key={value}>{value} {t.each}</option>)}</select></label>
      <span className="ob-rec-right">{t.page} {snapshot?page:t.notKnown} {t.of} {snapshot?pages:t.notKnown}</span>
      <button className="ob-rec-btn" disabled={!snapshot||page<=1} onClick={()=>setPage(page-1)}>{t.previous}</button>
      <button className="ob-rec-btn" disabled={!snapshot||page>=pages} onClick={()=>setPage(page+1)}>{t.next}</button>
    </footer>
  </section>;
}
