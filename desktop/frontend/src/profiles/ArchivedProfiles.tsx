import {useEffect,useMemo,useState} from 'react';
import type {Profile,Group,ProfileBinding} from './data';
import {supportsArchiveAction} from './archive';
import {supportsBackupHistory} from './manualBackup';
import type {ArchiveCatalog} from './useArchiveCatalog';
import type {ArchiveLabels} from './archiveLabels';
import type {Labels} from './labels';
import type {ProcessLabels} from './processLabels';
const SIZES=[10,20,50];
type Props={binding?:ProfileBinding;catalog:ArchiveCatalog;t:Labels;at:ArchiveLabels;pt:ProcessLabels;groups:Group[];fixedGroup?:string;coherent:boolean;checking:boolean;locked:boolean;showRemarks:boolean;safe:(p:Profile)=>boolean;onRestore:(p:Profile)=>void;onPurge?:(p:Profile)=>void;onHistory:(p:Profile)=>void;onRefresh:()=>void;onProcessRefresh:()=>void};
export function ArchivedProfiles({binding,catalog,t,at,pt,groups,fixedGroup,coherent,checking,locked,showRemarks,safe,onRestore,onHistory,onRefresh,onProcessRefresh,onPurge}:Props){
  const [query,setQuery]=useState(''),[group,setGroup]=useState('*'),[requested,setPage]=useState(1),[size,setSize]=useState(10);
  const [purging,setPurging]=useState<{id:string;name:string;busy:boolean;error?:boolean}|null>(null);
  const selection=fixedGroup??group,byGroup=useMemo(()=>new Map(groups.map(g=>[g.id,g.name])),[groups]);
  const records=useMemo(()=>catalog.rows?.filter(p=>(selection==='*'||p.groupId===selection)&&(!query.trim()||p.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())))??[],[catalog.rows,selection,query]);
  const known=catalog.phase==='ready'&&coherent,loading=checking||catalog.phase==='loading'||catalog.phase==='idle',pages=Math.max(1,Math.ceil(records.length/size)),page=Math.min(requested,pages);
  useEffect(()=>{if(page!==requested)setPage(page)},[page,requested]);
  const ready=known&&!loading&&!locked;
  return <>
    <div className="ob-rec-toolbar ob-archive-toolbar">
      <strong>{at.title}</strong><label className="ob-rec-search"><svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg><input aria-label={at.search} placeholder={at.search} value={query} disabled={locked} onChange={e=>{setQuery(e.target.value);setPage(1)}}/></label>
      {fixedGroup===undefined&&<label className="ob-rec-filter">{t.filter}<select aria-label={t.filterByGroup} value={group} disabled={locked} onChange={e=>{setGroup(e.target.value);setPage(1)}}>
        <option value="*">{t.allGroups}</option><option value="">{t.unassigned}</option>{group!==''&&group!=='*'&&!byGroup.has(group)&&<option value={group}>{t.unknownGroup}</option>}
        {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select></label>}
      <button type="button" className="ob-rec-btn ob-rec-icon-btn ob-rec-right" aria-label={t.refresh} title={t.refresh} disabled={locked||loading||catalog.phase==='unavailable'} onClick={onRefresh}><svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" aria-hidden="true"><path d="M20.4 12a8.4 8.4 0 1 1-2.5-5.9M20 3v6h-6"/></svg></button>
    </div>
    {catalog.phase==='error'&&<p className="ob-rec-error" role="alert">{at.readError}</p>}
    {!loading&&catalog.phase==='ready'&&!coherent&&<p className="ob-rec-error" role="alert">{at.inconsistent}</p>}
    {loading&&<p className="ob-rec-notice" role="status">{at.checking}</p>}
    <div className="ob-rec-table-scroll" aria-busy={loading}>
      <table className="ob-rec-table ob-archive-table" aria-label={at.title}><thead><tr>{[t.number,t.profileName,t.operation,t.remark,t.tags,t.project,at.status,t.other].map(label=><th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{records.slice((page-1)*size,page*size).map(row=>{
          const canOperate=ready&&safe(row);return <tr key={row.id}>
          <td>{t.notKnown}</td><th scope="row"><span className="ob-rec-name">{row.name}</span><small className="ob-rec-version">{row.family==='chromium'?'Chromium':'Firefox'} {row.version}</small></th>
          <td><div className="ob-rec-process"><button type="button" className="ob-rec-btn" disabled={!canOperate||!supportsArchiveAction(binding,row,false)} title={!canOperate?at.unsafe:undefined} onClick={()=>onRestore(row)}>{at.restore}</button>{typeof binding?.PurgeArchivedPreviewProfile==='function'&&<button type="button" className="ob-rec-btn ob-rec-archive-btn" disabled={!canOperate||!!purging?.busy} title={at.purgeTitle} aria-pressed={purging?.id===row.id} onClick={()=>setPurging(purging?.id===row.id?null:{id:row.id,name:'',busy:false})}>{at.purge}</button>}{purging?.id===row.id&&<form className="ob-archive-purge" onSubmit={e=>{e.preventDefault();const p=purging;if(!p||p.busy)return;if(p.name!==row.name){setPurging({...p,error:true});return;}setPurging({...p,busy:true,error:false});void binding!.PurgeArchivedPreviewProfile!(row.id,row.revision,row.name).then(()=>{setPurging(null);onRefresh();}).catch(()=>setPurging({...p,busy:false,error:true}));}}><label>{at.purgePrompt} <input value={purging.name} autoFocus autoComplete="off" disabled={purging.busy} onChange={e=>setPurging({...purging,name:e.target.value,error:false})}/></label>{purging.error&&<span role="alert">{purging.name===row.name?at.purgeFailed:at.purgeMismatch}</span>}<button type="submit" className="ob-rec-btn ob-rec-archive-btn" disabled={purging.busy||purging.name!==row.name}>{purging.busy?at.purgeBusy:at.purgeConfirm}</button><button type="button" className="ob-rec-btn" disabled={purging.busy} onClick={()=>setPurging(null)}>{at.cancel}</button></form>}<small className="ob-rec-process-status">{canOperate?at.noLaunch:at.unknown}</small></div></td>
          <td>{showRemarks&&row.remark?<span className="ob-rec-note-preview"><bdi>{row.remark}</bdi></span>:t.notKnown}</td><td>{t.notKnown}</td>
          <td><span className="ob-rec-group-chip">{row.groupId===''?t.unassigned:byGroup.get(row.groupId)??t.unknownGroup}</span></td><td>{at.archivedStatus}</td>
          <td>{row.favorite===true&&<span className="ob-archive-favorite" aria-label={at.favorite} title={at.favorite}>★</span>}{supportsBackupHistory(binding,row)&&<button type="button" className="ob-rec-btn" disabled={!canOperate} title={!canOperate?at.unsafe:undefined} onClick={()=>onHistory(row)}>{at.history}</button>}</td>
          </tr>})}</tbody>
      </table>
      {known&&!records.length&&<p className="ob-rec-empty">{query.trim()||selection!=='*'?at.noMatch:at.empty}</p>}
      {catalog.phase==='unavailable'&&<p className="ob-rec-empty" role="status">{at.unavailable}</p>}
    </div>
    <div className="ob-rec-advisories"><div className="ob-rec-notice" role="note">{at.scope}</div><div className="ob-rec-notice ob-rec-process-notice"><span>{pt.scope}</span><button className="ob-rec-btn" disabled={locked||loading} onClick={onProcessRefresh}>{pt.refresh}</button></div></div>
    <footer className="ob-rec-footer"><span aria-live="polite">{t.total} {known?records.length:t.notKnown}</span><label><select aria-label={t.each} value={size} disabled={!known||locked} onChange={e=>{setSize(Number(e.target.value));setPage(1)}}>{SIZES.map(n=><option value={n} key={n}>{n} {t.each}</option>)}</select></label><span className="ob-rec-right">{t.page} {known?page:t.notKnown} {t.of} {known?pages:t.notKnown}</span><button className="ob-rec-btn" disabled={!known||locked||page<=1} onClick={()=>setPage(page-1)}>{t.previous}</button><button className="ob-rec-btn" disabled={!known||locked||page>=pages} onClick={()=>setPage(page+1)}>{t.next}</button></footer>
  </>;
}
