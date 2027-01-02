const CHECK_TARGET='https://www.gstatic.com/generate_204';
import {useEffect,useMemo,useState,useRef} from 'react';
import {formatEndpoint,canWrite,protocols,type ProxyBinding,type ProxyDraft,type ProxyRecord,type Protocol} from './data';
import {proxyLabels,type Labels} from './labels';
import {ProxyEditor} from './ProxyEditor';
import {useProxyCatalog} from './useProxyCatalog';
export type ProxyPageProps={binding?:ProxyBinding;locale:string;onMutationBusyChange?:(busy:boolean)=>void};
const iconPaths={
  add:<path d="M12 5v14M5 12h14"/>,
  search:<><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></>,
  filter:<path d="M4 6h16M7 12h10m-7 6h4"/>,
  refresh:<path d="M20 12a8 8 0 1 1-2.3-5.7M20 3v6h-6"/>,
  test:<><path d="M4 15a8 8 0 0 1 16 0M12 15l4-5"/><circle cx="12" cy="15" r="1.5"/></>,
  columns:<path d="M6 3v18m6-18v18m6-18v18M3 8h6m0 8h6m0-9h6"/>,
  globe:<><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18"/></>,
};
function Icon({name,size=15}:{name:keyof typeof iconPaths;size?:number}){return <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} stroke="currentColor" fill="none" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{iconPaths[name]}</svg>;}
function SortGlyph(){return <svg aria-hidden="true" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2"><path d="m3 5 3-3 3 3"/><path d="m3 7 3 3 3-3"/></svg>}
function EyeGlyph(){return <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12s3-6 9-6 9 6 9 6-3 6-9 6-9-6-9-6Z"/><circle cx="12" cy="12" r="2.5"/></svg>}
function EmptyProxy({t,canAdd,onAdd}:{t:Labels;canAdd:boolean;onAdd:()=>void}){
  const sampleRows=[
    {color:'#ef4444',loc:'Region A',ip:'sample-a · 5d',info:'proxy-a.invalid:8080',meta:'IPv4 · socks5'},
    {color:'#16a34a',loc:'Region B',ip:'sample-b · 5d',info:'proxy-b.invalid:8080',meta:'IPv4 · socks5'},
    {color:'#3b82f6',loc:'Region C',ip:'sample-c · 2d',info:'proxy-c.invalid:8080',meta:'https / socks5'},
    {color:'#3b82f6',loc:'Region D',ip:'sample-d · 5d',info:'proxy-d.invalid:8080',meta:'https / socks5'},
    {color:'#94a3b8',loc:'--',ip:'sample-e · note',info:'proxy-e.invalid:8080',meta:'https / socks5'},
  ];
  return <div className="ob-proxy-empty-wrap"><div className="ob-proxy-empty-card">
    <div className="ob-proxy-empty-copy"><Icon name="globe" size={25}/><h2>{t.noProxy}</h2><p>{t.emptyDescription}</p><button className="ob-proxy-btn" disabled={!canAdd} onClick={onAdd}><Icon name="add"/>{t.add}</button></div>
    <div className="ob-proxy-illustration" aria-hidden="true">
      <div className="ob-proxy-illustration-bar"><span className="ob-proxy-art-pill is-blue">Proxies</span><span className="ob-proxy-art-pill is-outline">+ Add Proxies</span><span style={{marginInlineStart:'auto',fontSize:9,opacity:.55}}>{t.illustration}</span></div>
      <div className="ob-proxy-illustration-head"><i/><span>Outbound IP ↕</span><span>Proxy Info</span></div>
      {sampleRows.map((r,i)=><div className="ob-proxy-illustration-row" key={i}><i/><span className="ob-proxy-art-flag" style={{background:r.color}}/><div className="ob-proxy-art-col"><strong>{r.loc}</strong><small>{r.ip}</small></div><div className="ob-proxy-art-col"><strong>{r.info}</strong><small>{r.meta}</small></div></div>)}
    </div>
  </div></div>;
}
type ColKey='notes'|'related'|'purpose'|'channel'|'source';
export function ProxyPage({binding,locale,onMutationBusyChange}:ProxyPageProps){
  const isEn=locale==='en';
  const t=proxyLabels(locale),catalog=useProxyCatalog(binding,onMutationBusyChange);
  const [checking,setChecking]=useState<Record<string,boolean>>({}),[testingAll,setTestingAll]=useState(false),[results,setResults]=useState<Record<string,string>>({});
  const [selected,setSelected]=useState<Record<string,boolean>>({}),[confirmDelete,setConfirmDelete]=useState(false),[deleting,setDeleting]=useState(false);
  const [colOpen,setColOpen]=useState(false),[toolNotice,setToolNotice]=useState('');
  const [visibleCols,setVisibleCols]=useState<Record<ColKey,boolean>>({notes:true,related:true,purpose:true,channel:true,source:true});
  const canDelete=typeof binding?.DeletePreviewProxy==='function';
  const runCheck=async(row:ProxyRecord):Promise<string>=>{
    if(!binding?.CheckPreviewProxy)return '';
    setChecking(c=>({...c,[row.id]:true}));setResults(r=>({...r,[row.id]:''}));
    try{const raw=await binding.CheckPreviewProxy(row.id,CHECK_TARGET);const x=raw as {ok?:boolean;statusCode?:number;latencyMs?:number;error?:string};const msg=x.ok?t.checkOK(x.statusCode??0,x.latencyMs??0):t.checkFail(x.error??'');setResults(r=>({...r,[row.id]:msg}));return msg;}
    catch{const msg=t.checkFail('');setResults(r=>({...r,[row.id]:msg}));return msg;}
    finally{setChecking(c=>({...c,[row.id]:false}));}
  };
  const check=async(row:ProxyRecord)=>{
    if(!binding?.CheckPreviewProxy||checking[row.id]||testingAll)return;
    await runCheck(row);
  };
  const [editor,setEditor]=useState<{prior?:ProxyRecord}|null>(null),[query,setQuery]=useState(''),[filter,setFilter]=useState<Protocol|''>(''),[filterOpen,setFilterOpen]=useState(false),[size,setSize]=useState(10),[pageRequest,setPage]=useState(1),[jump,setJump]=useState('0');
  const searchInput=useRef<HTMLInputElement>(null);
  const known=catalog.rows,ready=catalog.phase==='ready',busy=catalog.saving||deleting,canAdd=ready&&!busy&&canWrite(binding);
  const filtered=useMemo(()=>known?.filter(row=>(!filter||row.protocol===filter)&&(!query.trim()||[row.name,row.host,formatEndpoint(row),row.remark,row.protocol].some(x=>x.toLowerCase().includes(query.trim().toLowerCase()))))??[],[known,filter,query]);
  const checkAll=async()=>{
    if(!binding?.CheckPreviewProxy||testingAll||!filtered.length)return;
    setTestingAll(true);
    try{
      let next=0;
      const queue=filtered.slice();
      const worker=async()=>{while(next<queue.length){const row=queue[next++];if(row)await runCheck(row);}};
      await Promise.all(Array.from({length:Math.min(4,queue.length)},worker));
    }finally{setTestingAll(false);}
  };
  const pages=Math.max(1,Math.ceil(filtered.length/size)),page=Math.min(pageRequest,pages),visible=filtered.slice((page-1)*size,page*size);
  const selectedRows=useMemo(()=>filtered.filter(r=>selected[r.id]),[filtered,selected]);
  const allPageSelected=visible.length>0&&visible.every(r=>selected[r.id]);
  useEffect(()=>{if(pageRequest!==page)setPage(page);setJump(known?(filtered.length?String(page):'0'):'—')},[pageRequest,page,known,filtered.length]);
  const openAdd=()=>{if(canAdd)setEditor({});};
  const submit=async(draft:ProxyDraft)=>{if(!editor)return;const result=await catalog.save(draft,editor.prior);if(result)setEditor(null);};
  const submitBatch=async(drafts:ProxyDraft[])=>{
    if(!binding?.CreatePreviewProxy||drafts.length===0)return;
    let ok=0,fail=0;
    for(const d of drafts){
      try{await binding.CreatePreviewProxy(d.name,d.protocol,d.host,d.port,d.remark);ok++;}
      catch{fail++;}
    }
    setEditor(null);
    setToolNotice(isEn?`Batch imported ${ok} proxies (${fail} failed).`:`批量导入完成：成功 ${ok}，失败 ${fail}。`);
    await catalog.refresh();
  };
  const deleteSelected=async()=>{
    if(!binding?.DeletePreviewProxy||selectedRows.length===0)return;
    setDeleting(true);setConfirmDelete(false);setToolNotice('');
    let ok=0,inUse=0,fail=0;
    for(const row of selectedRows){
      try{
        const res=await binding.DeletePreviewProxy(row.id,row.revision) as {deleted?:boolean;inUse?:boolean};
        if(res?.deleted)ok++;else if(res?.inUse)inUse++;else fail++;
      }catch(e){
        const msg=e instanceof Error?e.message:String(e);
        if(msg.includes('assigned'))inUse++;else fail++;
      }
    }
    setSelected({});
    setDeleting(false);
    setToolNotice(isEn?`Deleted ${ok} proxies${inUse?`, ${inUse} in use`:''}${fail?`, ${fail} failed`:''}.`:`已删除 ${ok} 个代理${inUse?`，${inUse} 个被窗口引用`:''}${fail?`，${fail} 个失败`:''}。`);
    await catalog.refresh();
  };
  if(editor)return <ProxyEditor key={editor.prior?.id??'new'} prior={editor.prior} t={t} locale={locale} saving={busy} onSave={draft=>void submit(draft)} onBatchSave={!editor.prior&&binding?.CreatePreviewProxy?drafts=>void submitBatch(drafts):undefined} onDetect={editor.prior&&binding?.CheckPreviewProxy?()=>runCheck(editor.prior!):undefined} onClose={()=>{if(!busy)setEditor(null)}}/>;
  return <section className="ob-proxy-page" aria-label={t.title} onKeyDown={e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='f'){e.preventDefault();searchInput.current?.focus();}}}>
    <h1 className="ob-proxy-sr-only">{t.title}</h1>
    <div className="ob-proxy-toolbar">
      <div className="ob-proxy-toolbar-left"><span className="ob-proxy-dot" aria-hidden="true"/><button className="ob-proxy-btn ob-proxy-add" type="button" disabled={!canAdd} onClick={openAdd}><Icon name="add"/>{t.add}</button><span className="ob-proxy-divider"/>
      <button className="ob-proxy-btn ob-proxy-filter-btn" aria-expanded={filterOpen} disabled={!known} onClick={()=>setFilterOpen(x=>!x)}><Icon name="filter"/>{t.filter}</button>
      {filterOpen&&<select aria-label={t.filter} value={filter} onChange={e=>{setFilter(e.target.value as Protocol|'');setPage(1)}}><option value="">{t.all}</option>{protocols.map(p=><option key={p} value={p}>{p.toUpperCase()}</option>)}</select>}
      {canDelete&&selectedRows.length>0&&<button className="ob-proxy-btn" type="button" disabled={busy} onClick={()=>setConfirmDelete(true)}>{isEn?`Delete (${selectedRows.length})`:`删除 (${selectedRows.length})`}</button>}</div>
      <div className="ob-proxy-toolbar-right"><label className="ob-proxy-search"><Icon name="search"/><input ref={searchInput} aria-label={t.search} value={query} placeholder={t.search+' Ctrl + F'} disabled={!known} onChange={e=>{setQuery(e.target.value);setPage(1)}}/></label><span className="ob-proxy-divider"/>
       <button className="ob-proxy-btn" type="button" disabled={typeof binding?.CheckPreviewProxy!=='function'||!ready||busy||testingAll||filtered.length===0} title={typeof binding?.CheckPreviewProxy==='function'?t.checkHelp:t.unavailable} onClick={()=>void checkAll()}><Icon name="test"/>{testingAll?t.checking:t.testAll}</button><span className="ob-proxy-divider"/>
       <span style={{position:'relative',display:'inline-flex'}}>
         <button className="ob-proxy-btn ob-proxy-icon-btn" type="button" aria-label={t.columns} title={t.columns} aria-expanded={colOpen} onClick={()=>setColOpen(v=>!v)}><Icon name="columns"/></button>
         {colOpen&&<div role="menu" style={{position:'absolute',right:0,top:'calc(100% + 4px)',zIndex:20,minWidth:150,background:'var(--px-card)',color:'var(--px-fg)',border:'1px solid var(--px-border)',borderRadius:8,padding:6,boxShadow:'0 8px 24px rgba(15,23,42,.22)',display:'grid',gap:4}}>
           {(['notes','related','purpose','channel','source'] as ColKey[]).map(k=><label key={k} style={{display:'flex',alignItems:'center',gap:6,fontSize:12,padding:'2px 4px',cursor:'pointer'}}><input type="checkbox" checked={visibleCols[k]} onChange={()=>setVisibleCols(prev=>({...prev,[k]:!prev[k]}))}/>{t[k]}</label>)}
         </div>}
       </span><span className="ob-proxy-divider"/>
       <button className="ob-proxy-btn ob-proxy-icon-btn" aria-label={t.refresh} title={t.refresh} disabled={catalog.phase==='loading'||catalog.phase==='unavailable'||busy} onClick={()=>void catalog.refresh()}><Icon name="refresh"/></button>
      </div>
    </div>
    {confirmDelete&&<div className="ob-proxy-alert" role="alert" style={{display:'flex',alignItems:'center',gap:10}}><span>{isEn?`Delete ${selectedRows.length} selected proxies?`:`确认删除所选 ${selectedRows.length} 个代理？`}</span><button type="button" className="ob-proxy-btn" disabled={busy} onClick={()=>void deleteSelected()}>{isEn?'Confirm':'确认删除'}</button><button type="button" className="ob-proxy-btn" disabled={busy} onClick={()=>setConfirmDelete(false)}>{isEn?'Cancel':'取消'}</button></div>}
    {toolNotice&&<p className="ob-proxy-notice" role="status">{toolNotice}</p>}
    {catalog.outcome&&<p className={catalog.outcome==='saved'?'ob-proxy-notice':'ob-proxy-alert'} role={catalog.outcome==='saved'?'status':'alert'}>{t[catalog.outcome]}</p>}
    {catalog.phase==='error'&&<p className="ob-proxy-alert" role="alert">{known?t.readStale:t.readError}</p>}
    <div className="ob-proxy-table-scroll" aria-busy={catalog.phase==='loading'}>
      <table className="ob-proxy-table" aria-label={t.title}><thead><tr><th scope="col"><input aria-label={isEn?'Select all':'全选'} type="checkbox" disabled={!canDelete||visible.length===0} checked={allPageSelected} onChange={e=>{const checked=e.target.checked;setSelected(prev=>{const next={...prev};for(const r of visible)next[r.id]=checked;return next;});}}/></th>
        <th scope="col"><span className="ob-proxy-th-inner">{t.outbound}<SortGlyph/></span></th>
        <th scope="col">{t.info}</th>
        {visibleCols.notes&&<th scope="col"><span className="ob-proxy-th-inner">{t.notes}<EyeGlyph/></span></th>}
        {visibleCols.related&&<th scope="col">{t.related}</th>}
        {visibleCols.purpose&&<th scope="col">{t.purpose}</th>}
        {visibleCols.channel&&<th scope="col"><span className="ob-proxy-th-inner">{t.channel}<SortGlyph/></span></th>}
        {visibleCols.source&&<th scope="col">{t.source}</th>}
        <th scope="col">{t.actions}</th>
      </tr></thead>
      <tbody>{visible.map(row=><tr key={row.id}>
        <td><input type="checkbox" aria-label={row.name} disabled={!canDelete} checked={!!selected[row.id]} onChange={e=>setSelected(prev=>({...prev,[row.id]:e.target.checked}))}/></td><td>{t.notObserved}</td><th scope="row"><span className="ob-proxy-name">{row.name}</span><small className="ob-proxy-address">{row.protocol.toUpperCase()} · {formatEndpoint(row)}</small><small>{row.authenticated?t.authenticated:t.unauthenticated}</small></th>
        {visibleCols.notes&&<td className="ob-proxy-remark">{row.remark||t.notObserved}</td>}
        {visibleCols.related&&<td>{t.notObserved}</td>}
        {visibleCols.purpose&&<td>{t.notObserved}</td>}
        {visibleCols.channel&&<td>{t.notObserved}</td>}
        {visibleCols.source&&<td>{t.local}</td>}
        <td>{typeof binding?.CheckPreviewProxy==='function'&&<button className="ob-proxy-btn" disabled={!ready||busy||!!checking[row.id]} title={t.checkHelp} onClick={()=>void check(row)}>{checking[row.id]?t.checking:t.test}</button>}{results[row.id]&&<small className="ob-proxy-address" role="status">{results[row.id]}</small>}
          <button className="ob-proxy-btn" disabled={!ready||busy||!canWrite(binding,row)} onClick={()=>setEditor({prior:row})}>{t.edit}</button></td>
      </tr>)}</tbody></table>
      {catalog.phase==='unavailable'&&<div className="ob-proxy-center" role="status">{t.hostUnavailable}</div>}
      {catalog.phase==='loading'&&!known&&<div className="ob-proxy-center" role="status">{t.loading}</div>}
      {ready&&known&&known.length===0&&!query.trim()&&!filter&&<EmptyProxy t={t} canAdd={canAdd} onAdd={openAdd}/>}
      {ready&&known&&filtered.length===0&&(known.length>0||!!query.trim()||!!filter)&&<div className="ob-proxy-center">{t.noMatch}</div>}
    </div>
    <footer className="ob-proxy-footer"><span>{t.total} {known?filtered.length:t.notObserved}{t.totalUnit?' '+t.totalUnit:''}</span><select aria-label={t.perPage} disabled={!known} value={size} onChange={e=>{setSize(Number(e.target.value));setPage(1)}}>{[10,20,50].map(n=><option value={n} key={n}>{n} {t.perPage}</option>)}</select><div className="ob-proxy-footer-right"><form className="ob-proxy-jump" onSubmit={e=>{e.preventDefault();if(!known||!filtered.length)return;if(/^\d+$/.test(jump)){const n=Number(jump);if(Number.isSafeInteger(n)&&n>=1&&n<=pages){setPage(n);return}}setJump(String(page))}}><label>{t.jumpToPage} <input type="text" inputMode="numeric" aria-label={t.jumpToPage} value={jump} disabled={!known||filtered.length===0} onChange={e=>setJump(e.target.value)}/></label></form><button type="button" className="ob-proxy-page-arrow" disabled={!known||page<=1} aria-label={t.prev} onClick={()=>setPage(page-1)}>‹</button><button type="button" className="ob-proxy-page-arrow" disabled={!known||page>=pages} aria-label={t.next} onClick={()=>setPage(page+1)}>›</button></div></footer>
  </section>;
}
