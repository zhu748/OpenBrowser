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
function EmptyProxy({t,canAdd,onAdd}:{t:Labels;canAdd:boolean;onAdd:()=>void}){
  return <div className="ob-proxy-empty-wrap"><div className="ob-proxy-empty-card">
    <div className="ob-proxy-empty-copy"><Icon name="globe" size={25}/><h2>{t.noProxy}</h2><p>{t.emptyDescription}</p><button className="ob-proxy-btn" disabled={!canAdd} onClick={onAdd}><Icon name="add"/>{t.add}</button></div>
    <div className="ob-proxy-illustration" aria-hidden="true"><div className="ob-proxy-illustration-bar"><span>{t.illustration}</span></div><div className="ob-proxy-illustration-head"/>{Array.from({length:5},(_,i)=><div className="ob-proxy-illustration-row" key={i}><i/><b/><em/></div>)}</div>
  </div></div>;
}
export function ProxyPage({binding,locale,onMutationBusyChange}:ProxyPageProps){
  const t=proxyLabels(locale),catalog=useProxyCatalog(binding,onMutationBusyChange);
  const [checking,setChecking]=useState<Record<string,boolean>>({}),[testingAll,setTestingAll]=useState(false),[results,setResults]=useState<Record<string,string>>({});
  const runCheck=async(row:ProxyRecord)=>{
    if(!binding?.CheckPreviewProxy)return;
    setChecking(c=>({...c,[row.id]:true}));setResults(r=>({...r,[row.id]:''}));
    try{const raw=await binding.CheckPreviewProxy(row.id,CHECK_TARGET);const x=raw as {ok?:boolean;statusCode?:number;latencyMs?:number;error?:string};setResults(r=>({...r,[row.id]:x.ok?t.checkOK(x.statusCode??0,x.latencyMs??0):t.checkFail(x.error??'')}));}
    catch{setResults(r=>({...r,[row.id]:t.checkFail('')}));}
    finally{setChecking(c=>({...c,[row.id]:false}));}
  };
  const check=async(row:ProxyRecord)=>{
    if(!binding?.CheckPreviewProxy||checking[row.id]||testingAll)return;
    await runCheck(row);
  };
  const [editor,setEditor]=useState<{prior?:ProxyRecord}|null>(null),[query,setQuery]=useState(''),[filter,setFilter]=useState<Protocol|''>(''),[filterOpen,setFilterOpen]=useState(false),[size,setSize]=useState(10),[pageRequest,setPage]=useState(1);
  const searchInput=useRef<HTMLInputElement>(null);
  const known=catalog.rows,ready=catalog.phase==='ready',busy=catalog.saving,canAdd=ready&&!busy&&canWrite(binding);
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
  useEffect(()=>{if(pageRequest!==page)setPage(page)},[pageRequest,page]);
  const openAdd=()=>{if(canAdd)setEditor({});};
  const submit=async(draft:ProxyDraft)=>{if(!editor)return;const result=await catalog.save(draft,editor.prior);if(result)setEditor(null);};
  if(editor)return <ProxyEditor key={editor.prior?.id??'new'} prior={editor.prior} t={t} saving={busy} onSave={draft=>void submit(draft)} onClose={()=>{if(!busy)setEditor(null)}}/>;
  return <section className="ob-proxy-page" aria-label={t.title} onKeyDown={e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='f'){e.preventDefault();searchInput.current?.focus();}}}>
    <h1 className="ob-proxy-sr-only">{t.title}</h1>
    <div className="ob-proxy-toolbar">
      <div className="ob-proxy-toolbar-left"><button className="ob-proxy-btn ob-proxy-add" type="button" disabled={!canAdd} onClick={openAdd}><Icon name="add"/>{t.add}</button><span className="ob-proxy-divider"/>
      <button className="ob-proxy-btn" aria-expanded={filterOpen} disabled={!known} onClick={()=>setFilterOpen(x=>!x)}><Icon name="filter"/>{t.filter}</button>
      {filterOpen&&<select aria-label={t.filter} value={filter} onChange={e=>{setFilter(e.target.value as Protocol|'');setPage(1)}}><option value="">{t.all}</option>{protocols.map(p=><option key={p} value={p}>{p.toUpperCase()}</option>)}</select>}</div>
      <div className="ob-proxy-toolbar-right"><label className="ob-proxy-search"><Icon name="search"/><input ref={searchInput} aria-label={t.search} value={query} placeholder={t.search+' Ctrl + F'} disabled={!known} onChange={e=>{setQuery(e.target.value);setPage(1)}}/></label><span className="ob-proxy-divider"/>
       <button className="ob-proxy-btn" type="button" disabled={typeof binding?.CheckPreviewProxy!=='function'||!ready||busy||testingAll||filtered.length===0} title={typeof binding?.CheckPreviewProxy==='function'?t.checkHelp:t.unavailable} onClick={()=>void checkAll()}><Icon name="test"/>{testingAll?t.checking:t.testAll}</button><span className="ob-proxy-divider"/>
       <button className="ob-proxy-btn ob-proxy-icon-btn" aria-label={t.columns} title={t.unavailable} disabled><Icon name="columns"/></button><span className="ob-proxy-divider"/>
       <button className="ob-proxy-btn ob-proxy-icon-btn" aria-label={t.refresh} title={t.refresh} disabled={catalog.phase==='loading'||catalog.phase==='unavailable'||busy} onClick={()=>void catalog.refresh()}><Icon name="refresh"/></button>
      </div>
    </div>
    {catalog.outcome&&<p className={catalog.outcome==='saved'?'ob-proxy-notice':'ob-proxy-alert'} role={catalog.outcome==='saved'?'status':'alert'}>{t[catalog.outcome]}</p>}
    {catalog.phase==='error'&&<p className="ob-proxy-alert" role="alert">{known?t.readStale:t.readError}</p>}
    <div className="ob-proxy-table-scroll" aria-busy={catalog.phase==='loading'}>
      <table className="ob-proxy-table" aria-label={t.title}><thead><tr><th scope="col"><input aria-label={t.unavailable} type="checkbox" disabled/></th>{[t.outbound,t.info,t.notes,t.related,t.purpose,t.channel,t.source,t.actions].map(x=><th scope="col" key={x}>{x}</th>)}</tr></thead>
      <tbody>{visible.map(row=><tr key={row.id}>
        <td><input type="checkbox" aria-label={t.unavailable} disabled/></td><td>{t.notObserved}</td><th scope="row"><span className="ob-proxy-name">{row.name}</span><small className="ob-proxy-address">{row.protocol.toUpperCase()} · {formatEndpoint(row)}</small><small>{row.authenticated?t.authenticated:t.unauthenticated}</small></th>
        <td className="ob-proxy-remark">{row.remark||t.notObserved}</td><td>{t.notObserved}</td><td>{t.notObserved}</td><td>{t.notObserved}</td><td>{t.local}</td>
        <td>{typeof binding?.CheckPreviewProxy==='function'&&<button className="ob-proxy-btn" disabled={!ready||busy||!!checking[row.id]} title={t.checkHelp} onClick={()=>void check(row)}>{checking[row.id]?t.checking:t.test}</button>}{results[row.id]&&<small className="ob-proxy-address" role="status">{results[row.id]}</small>}
          <button className="ob-proxy-btn" disabled={!ready||busy||!canWrite(binding,row)} onClick={()=>setEditor({prior:row})}>{t.edit}</button></td>
      </tr>)}</tbody></table>
      {catalog.phase==='unavailable'&&<div className="ob-proxy-center" role="status">{t.hostUnavailable}</div>}
      {catalog.phase==='loading'&&!known&&<div className="ob-proxy-center" role="status">{t.loading}</div>}
      {ready&&known&&known.length===0&&!query.trim()&&!filter&&<EmptyProxy t={t} canAdd={canAdd} onAdd={openAdd}/>}
      {ready&&known&&filtered.length===0&&(known.length>0||!!query.trim()||!!filter)&&<div className="ob-proxy-center">{t.noMatch}</div>}
    </div>
    <footer className="ob-proxy-footer"><span>{t.total} {known?filtered.length:t.notObserved}</span><select aria-label={t.perPage} disabled={!known} value={size} onChange={e=>{setSize(Number(e.target.value));setPage(1)}}>{[10,20,50].map(n=><option value={n} key={n}>{n} {t.perPage}</option>)}</select><span className="ob-proxy-page-num">{t.page} {known?page:t.notObserved} / {known?pages:t.notObserved}</span><button className="ob-proxy-btn" disabled={!known||page<=1} aria-label={t.prev} onClick={()=>setPage(page-1)}>‹</button><button className="ob-proxy-btn" disabled={!known||page>=pages} aria-label={t.next} onClick={()=>setPage(page+1)}>›</button></footer>
  </section>;
}
