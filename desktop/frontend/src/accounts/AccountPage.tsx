import {useEffect,useMemo,useRef,useState,type FormEvent} from 'react';
import {canWrite,type AccountBinding,type AccountDraft,type AccountRecord} from './data';
import {accountLabels,type Labels} from './labels';
import {AccountEditor} from './AccountEditor';
import {useAccountCatalog} from './useAccountCatalog';
import {downloadTextFile} from '../profiles/profileExport';
export type AccountPageProps={binding?:AccountBinding;locale:string;onMutationBusyChange?:(busy:boolean)=>void};
const iconPaths={account:<><rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="9" r="2.5"/><path d="M8 17v-2a4 4 0 0 1 8 0v2"/></>,add:<><rect x="3" y="4" width="14" height="15" rx="2"/><path d="M8 9a2 2 0 1 0 4 0 2 2 0 1 0-4 0m-2 7v-1a4 4 0 0 1 8 0m5-2v8m-4-4h8"/></>,search:<><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></>,export:<><path d="M12 15V3m-4 4 4-4 4 4M5 13v7h14v-7"/></>,columns:<><path d="M6 3v18m6-18v18m6-18v18M3 8h6m0 8h6m0-9h6"/></>,refresh:<path d="M20 12a8 8 0 1 1-2.3-5.7M20 3v6h-6"/>};
function Icon({name,size=15}:{name:keyof typeof iconPaths;size?:number}){return <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} stroke="currentColor" fill="none" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{iconPaths[name]}</svg>}
function EyeGlyph(){return <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12s3-6 9-6 9 6 9 6-3 6-9 6-9-6-9-6Z"/><circle cx="12" cy="12" r="2.5"/></svg>}
function EmptyAccount({t,canAdd,onAdd}:{t:Labels;canAdd:boolean;onAdd:()=>void}){
  const samples=[
    {c:'#2563eb',g:'A',site:'https://app-a.example.com/',user:'member@example.invalid'},
    {c:'#334155',g:'B',site:'https://app-b.example.com/',user:'member@example.invalid',sel:true},
    {c:'#6366f1',g:'C',site:'https://app-c.example.com/',user:'member@example.invalid'},
    {c:'#0f172a',g:'D',site:'https://app-d.example.com/',user:'member@example.invalid'},
    {c:'#16a34a',g:'E',site:'https://app-e.example.com/',user:'member@example.invalid'},
  ];
  return <div className="ob-ac-empty-wrap"><div className="ob-ac-empty-card">
  <div className="ob-ac-empty-copy"><Icon name="account" size={25}/><h2>{t.noAccount}</h2><p>{t.empty}</p><button className="ob-ac-btn" type="button" disabled={!canAdd} onClick={onAdd}><Icon name="add"/>{t.add}</button></div>
  <div className="ob-ac-illustration" aria-hidden="true"><div className="ob-ac-illustration-title" style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>Accounts<span style={{fontSize:8.5,fontWeight:400,opacity:.55}}>{t.illustration}</span></div><div className="ob-ac-illustration-search"><span>Search</span></div><div className="ob-ac-illustration-head"><span/>Account Info<span>Notes</span></div>{samples.map((s,index)=><div className={'ob-ac-illustration-row'+(s.sel?' is-selected':'')} key={index}><i/><b style={{background:s.c}}>{s.g}</b><div><strong>{s.site}</strong><small>{s.user}</small></div><span/></div>)}</div>
  </div></div>}
function csvCell(v:string){return /[",\r\n]/.test(v)?`"${v.replaceAll('"','""')}"`:v;}
type Editor={binding:AccountBinding|undefined;prior?:AccountRecord;serial:number;notice?:string};
type ColKey='password'|'remark'|'related'|'open';
export function AccountPage({binding,locale,onMutationBusyChange}:AccountPageProps){
  const isEn=locale==='en';
  const t=accountLabels(locale),catalog=useAccountCatalog(binding,onMutationBusyChange);
  const [editor,setEditor]=useState<Editor|null>(null),[query,setQuery]=useState(''),[size,setSize]=useState(10),[pageRequest,setPage]=useState(1),[jump,setJump]=useState('1');
  const [selected,setSelected]=useState<Record<string,boolean>>({}),[confirmDelete,setConfirmDelete]=useState(false),[deleting,setDeleting]=useState(false);
  const [colOpen,setColOpen]=useState(false),[toolNotice,setToolNotice]=useState('');
  const [visibleCols,setVisibleCols]=useState<Record<ColKey,boolean>>({password:true,remark:true,related:true,open:true});
  const search=useRef<HTMLInputElement>(null),serial=useRef(0);
  const canDelete=typeof binding?.DeletePreviewAccount==='function';
  const known=catalog.rows,ready=catalog.phase==='ready',busy=catalog.saving||deleting,canAdd=ready&&!busy&&!!known&&known.length<5000&&canWrite(binding),shownEditor=editor?.binding===binding?editor:null;
  const filtered=useMemo(()=>known?.filter(row=>{const q=query.trim().toLowerCase();return !q||[row.label,row.platform,row.remark].some(s=>s.toLowerCase().includes(q))})??[],[known,query]);
  const pages=Math.ceil(filtered.length/size),page=Math.min(pageRequest,Math.max(1,pages)),visible=filtered.slice((page-1)*size,page*size);
  const selectedRows=useMemo(()=>filtered.filter(r=>selected[r.id]),[filtered,selected]);
  const allPageSelected=visible.length>0&&visible.every(r=>selected[r.id]);
  useEffect(()=>{if(page!==pageRequest)setPage(page);setJump(known?(pages?String(page):'0'):'')},[page,pageRequest,known,pages]);
  useEffect(()=>{setEditor(null);setQuery('');setPage(1);setSelected({});setConfirmDelete(false)},[binding]);
  const goPage=(e:FormEvent)=>{e.preventDefault();if(!known||pages===0)return;const n=/^\d+$/.test(jump)?Number(jump):0;const next=Number.isSafeInteger(n)&&n>=1&&n<=pages?n:page;setPage(next);setJump(String(next))};
  const openAdd=()=>{if(canAdd)setEditor({binding,serial:++serial.current})};
  const submit=async(draft:AccountDraft,addMore:boolean)=>{
    if(!shownEditor)return;const selectedItem=shownEditor,result=await catalog.save(draft,selectedItem.prior);if(!result)return;
    if(addMore&&result.outcome==='saved'&&result.readConfirmed&&result.canCreateMore)setEditor(e=>e===selectedItem?{binding,serial:++serial.current,notice:t.saved}:e);
    else setEditor(e=>e===selectedItem?null:e);
  };
  const submitBatch=async(drafts:AccountDraft[])=>{
    if(!binding?.CreatePreviewAccount||!drafts.length)return;
    let ok=0,fail=0;
    for(const d of drafts){
      try{await binding.CreatePreviewAccount(d.label,d.platform,d.remark);ok++;}
      catch{fail++;}
    }
    setEditor(null);
    setToolNotice(isEn?`Imported ${ok} account entries (${fail} failed).`:`已导入 ${ok} 条账号元数据（失败 ${fail}）。`);
    await catalog.refresh();
  };
  const exportCSV=()=>{
    if(!filtered.length)return;
    const lines=[['platform','label','remark'],...filtered.map(r=>[r.platform,r.label,r.remark])].map(row=>row.map(csvCell).join(',')).join('\n');
    downloadTextFile('openbrowser-accounts.csv',lines);
    setToolNotice(isEn?`Exported ${filtered.length} account records.`:`已导出 ${filtered.length} 条账号元数据。`);
  };
  const deleteSelected=async()=>{
    if(!binding?.DeletePreviewAccount||!selectedRows.length)return;
    setDeleting(true);setConfirmDelete(false);setToolNotice('');
    let ok=0,fail=0;
    for(const row of selectedRows){
      try{const r=await binding.DeletePreviewAccount(row.id,row.revision) as {deleted?:boolean};if(r?.deleted)ok++;else fail++;}
      catch{fail++;}
    }
    setSelected({});setDeleting(false);
    setToolNotice(isEn?`Deleted ${ok} records (${fail} failed).`:`已删除 ${ok} 条记录（失败 ${fail}）。`);
    await catalog.refresh();
  };
  if(shownEditor)return <AccountEditor key={shownEditor.serial} prior={shownEditor.prior} t={t} locale={locale} notice={shownEditor.notice} saving={busy} onSave={(draft,more)=>void submit(draft,more)} onBatchSave={!shownEditor.prior&&binding?.CreatePreviewAccount?drafts=>void submitBatch(drafts):undefined} onClose={()=>{if(!busy)setEditor(null)}}/>;
  return <section className="ob-account-page" aria-label={t.title} onKeyDown={e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='f'){e.preventDefault();search.current?.focus()}}}>
    <header className="ob-ac-header"><h1 title={t.scope}>{t.title}</h1><button className="ob-ac-btn ob-ac-primary" type="button" disabled={!canAdd} onClick={openAdd}><Icon name="add"/>{t.add}</button></header>
    <div className="ob-ac-toolbar"><label className="ob-ac-search"><Icon name="search"/><input ref={search} aria-label={t.search} placeholder={t.search+' Ctrl + F'} value={query} disabled={!known} onChange={e=>{setQuery(e.target.value);setPage(1)}}/></label>
      <div className="ob-ac-toolbar-end">
        {canDelete&&selectedRows.length>0&&<button className="ob-ac-btn" type="button" disabled={busy} onClick={()=>setConfirmDelete(true)}>{isEn?`Delete (${selectedRows.length})`:`删除 (${selectedRows.length})`}</button>}
        <button className="ob-ac-btn" type="button" disabled={!filtered.length} onClick={exportCSV}><Icon name="export"/>{t.export}</button>
        <span style={{position:'relative',display:'inline-flex'}}>
          <button className="ob-ac-btn ob-ac-icon-btn" type="button" aria-label={t.columns} title={t.columns} aria-expanded={colOpen} onClick={()=>setColOpen(v=>!v)}><Icon name="columns"/></button>
          {colOpen&&<div role="menu" style={{position:'absolute',right:0,top:'calc(100% + 4px)',zIndex:20,minWidth:150,background:'var(--ac-card)',color:'var(--ac-fg)',border:'1px solid var(--ac-border)',borderRadius:8,padding:6,boxShadow:'0 8px 24px rgba(15,23,42,.22)',display:'grid',gap:4}}>
            {(['password','remark','related','open'] as ColKey[]).map(k=><label key={k} style={{display:'flex',alignItems:'center',gap:6,fontSize:12,padding:'2px 4px',cursor:'pointer'}}><input type="checkbox" checked={visibleCols[k]} onChange={()=>setVisibleCols(prev=>({...prev,[k]:!prev[k]}))}/>{t[k]}</label>)}
          </div>}
        </span>
        <span className="ob-ac-divider"/><button className="ob-ac-btn ob-ac-icon-btn" type="button" aria-label={t.refresh} title={t.refresh} disabled={catalog.phase==='loading'||catalog.phase==='unavailable'||busy} onClick={()=>void catalog.refresh()}><Icon name="refresh"/></button>
      </div>
    </div>
    {confirmDelete&&<div className="ob-ac-alert" role="alert" style={{display:'flex',alignItems:'center',gap:10}}><span>{isEn?`Delete ${selectedRows.length} selected entries?`:`确认删除所选 ${selectedRows.length} 条记录？`}</span><button type="button" className="ob-ac-btn" disabled={busy} onClick={()=>void deleteSelected()}>{isEn?'Confirm':'确认删除'}</button><button type="button" className="ob-ac-btn" disabled={busy} onClick={()=>setConfirmDelete(false)}>{isEn?'Cancel':'取消'}</button></div>}
    {toolNotice&&<p className="ob-ac-notice" role="status">{toolNotice}</p>}
    {catalog.outcome&&<p className={catalog.outcome==='saved'?'ob-ac-notice':'ob-ac-alert'} role={catalog.outcome==='saved'?'status':'alert'}>{t[catalog.outcome]}</p>}
    {catalog.phase==='error'&&<p className="ob-ac-alert" role="alert">{known?t.readStale:t.readError}</p>}
    {ready&&known&&known.length>=5000&&<p className="ob-ac-notice" role="status">{t.capacity}</p>}
    <div className="ob-ac-table-scroll" aria-busy={catalog.phase==='loading'}><table className="ob-ac-table" aria-label={t.title}><thead><tr><th scope="col"><input type="checkbox" disabled={!canDelete||visible.length===0} checked={allPageSelected} aria-label={isEn?'Select all':'全选'} onChange={e=>{const c=e.target.checked;setSelected(prev=>{const next={...prev};for(const r of visible)next[r.id]=c;return next;});}}/></th><th scope="col">{t.platform}</th><th scope="col">{t.label}</th>{visibleCols.password&&<th scope="col" title={t.unavailable}>{t.password}</th>}{visibleCols.remark&&<th scope="col"><span className="ob-ac-th-inner">{t.remark}<EyeGlyph/></span></th>}{visibleCols.related&&<th scope="col" title={t.unavailable}>{t.related}</th>}{visibleCols.open&&<th scope="col" title={t.unavailable}>{t.open}</th>}<th scope="col">{t.actions}</th></tr></thead><tbody>
      {visible.map(row=><tr key={row.id}><td><input type="checkbox" disabled={!canDelete} checked={!!selected[row.id]} aria-label={row.label} onChange={e=>setSelected(prev=>({...prev,[row.id]:e.target.checked}))}/></td><td><Icon name="account"/><bdi>{row.platform}</bdi></td><th scope="row"><bdi>{row.label}</bdi><small>{t.readOnly}</small></th>{visibleCols.password&&<td title={t.unavailable}>{t.notObserved}</td>}{visibleCols.remark&&<td className="ob-ac-remark"><bdi>{row.remark||t.notObserved}</bdi></td>}{visibleCols.related&&<td title={t.unavailable}>{t.notObserved}</td>}{visibleCols.open&&<td title={t.unavailable}>{t.notObserved}</td>}<td><button type="button" className="ob-ac-btn" disabled={!ready||busy||!canWrite(binding,row)} onClick={()=>setEditor({binding,prior:row,serial:++serial.current})}>{t.edit}</button></td></tr>)}
    </tbody></table>
    {catalog.phase==='unavailable'&&<div className="ob-ac-center" role="status">{t.hostUnavailable}</div>}
    {catalog.phase==='loading'&&!known&&<div className="ob-ac-center" role="status">{t.loading}</div>}
    {ready&&known&&known.length===0&&!query.trim()&&<EmptyAccount t={t} canAdd={canAdd} onAdd={openAdd}/>}
    {ready&&known&&filtered.length===0&&(known.length>0||!!query.trim())&&<div className="ob-ac-center">{t.noMatch}</div>}
    </div>
    <footer className="ob-ac-footer"><span>{t.total} {known?filtered.length:t.notObserved}{t.totalUnit?' '+t.totalUnit:''}</span><select aria-label={t.perPage} value={size} disabled={!known} onChange={e=>{setSize(Number(e.target.value));setPage(1)}}>{[10,20,50].map(n=><option key={n} value={n}>{n} {t.perPage}</option>)}</select><form className="ob-ac-pages" onSubmit={goPage}><label>{t.page}<input type="text" inputMode="numeric" aria-label={t.page} value={jump} disabled={!known||pages===0} onChange={e=>setJump(e.target.value)} onBlur={()=>setJump(known?(pages?String(page):'0'):'')}/></label><button className="ob-ac-arrow" type="button" disabled={!known||page<=1} aria-label={t.prev} onClick={()=>setPage(page-1)}>‹</button><button className="ob-ac-arrow" type="button" disabled={!known||page>=pages} aria-label={t.next} onClick={()=>setPage(page+1)}>›</button></form></footer>
  </section>;
}
