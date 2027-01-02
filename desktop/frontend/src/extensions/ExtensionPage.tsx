import {useEffect,useId,useMemo,useRef,useState,type FormEvent,type KeyboardEvent,type ReactNode} from 'react';
import {formatBytes,permissionKeys,supportsImport,type ExtensionBinding,type ExtensionRecord} from './data';
import {extensionLabels,numberLocale,type Labels} from './labels';
import {useExtensionInventory} from './useExtensionInventory';

export type ExtensionProfileAssignBinding={
  ListProfiles:()=>Promise<unknown>;
  SetPreviewProfileExtensions:(id:string,expected:number,extensionIDs:string[])=>Promise<unknown>;
};
export type ExtensionPageProps={binding?:ExtensionBinding;profileAssignBinding?:ExtensionProfileAssignBinding;locale:string;onMutationBusyChange?:(busy:boolean)=>void};
const icons={
  store:<><path d="M7 17h-.5A4.5 4.5 0 0 1 7 8a6 6 0 0 1 11.6.6 4.1 4.1 0 0 1-.5 8.4h-1.3"/><path d="M12 11v10m-4-4 4 4 4-4"/></>,
  upload:<><path d="M12 16V3m-5 5 5-5 5 5M3 15v6h18v-6"/></>,
  refresh:<><path d="M20.5 12a8.5 8.5 0 1 1-2.5-6M20.5 3v6h-6"/></>,
  layers:<><path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/></>,
  plugin:<><path d="M9 3h4v4a2.5 2.5 0 1 0 4-2V3h4v6h-4a2.5 2.5 0 1 0 2 4h2v8h-8v-4a2.5 2.5 0 1 0-4 2v2H3v-8h4a2.5 2.5 0 1 0-2-4H3V3h6Z"/></>,
  pin:<><path d="m9 3 6 0-1 7 4 4H6l4-4-1-7ZM12 14v7"/></>,
  shield:<><path d="m12 3 8 3v5c0 5-3 8-8 10-5-2-8-5-8-10V6l8-3Z"/><path d="M12 8v8M8 12h8"/></>,
  clock:<><circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l4 2"/></>,
  more:<><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></>,
  folder:<><path d="M3 6h7l2 2h9v12H3z"/></>,
  file:<><path d="M5 3h8l6 6v12H5V3Zm8 0v6h6"/></>
};
function Icon({name,size=15}:{name:keyof typeof icons;size?:number}){
  return <svg width={size} height={size} viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons[name]}</svg>;
}
function sourceText(row:ExtensionRecord,t:Labels){return t[row.source];}

function Modal({title,children,onDismiss,busy=false,closeLabel}:{title:string;children:ReactNode;onDismiss:()=>void;busy?:boolean;closeLabel:string}){
  const titleID=useId(),panel=useRef<HTMLDivElement>(null),heading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    const root=panel.current?.getRootNode();
    const old=root&&'activeElement' in root?(root.activeElement as HTMLElement|null):document.activeElement as HTMLElement|null;
    heading.current?.focus();
    return ()=>{if(old?.isConnected)old.focus();};
  },[]);
  function onKeyDown(e:KeyboardEvent<HTMLDivElement>){
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();if(!busy)onDismiss();return;}
    if(e.key!=='Tab')return;
    const controls=Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]')??[]);
    const first=controls[0],last=controls.at(-1);
    const root=panel.current?.getRootNode();
    const active=root&&'activeElement' in root?root.activeElement:document.activeElement;
    if(!first||!last){e.preventDefault();heading.current?.focus();return;}
    if(e.shiftKey&&(active===first||active===heading.current)){e.preventDefault();last.focus();}
    else if(!e.shiftKey&&active===last){e.preventDefault();first.focus();}
  }
  return <div className="ob-ext-backdrop"><div className="ob-ext-dialog" role="dialog" aria-modal="true" aria-labelledby={titleID} aria-busy={busy} ref={panel} onKeyDown={onKeyDown}>
    <header className="ob-ext-dialog-head"><h2 id={titleID} tabIndex={-1} ref={heading}>{title}</h2><button type="button" className="ob-ext-dialog-close" disabled={busy} onClick={onDismiss} aria-label={closeLabel} title={closeLabel}>×</button></header>
    {children}
  </div></div>;
}

function MetadataReview({row,t,locale,showImportedAt=false}:{row:ExtensionRecord;t:Labels;locale:string;showImportedAt?:boolean}){
  const m=row.metadata;
  return <div className="ob-ext-metadata">
    <dl>
      <dt>{t.info}</dt><dd>{m.name}</dd>
      <dt>{t.version}</dt><dd>{m.version}</dd>
      {m.versionName&&<><dt>{t.displayVersion}</dt><dd>{m.versionName}</dd></>}
      <dt>{t.manifest}</dt><dd>v{m.manifestVersion}</dd>
      <dt>{t.source}</dt><dd>{sourceText(row,t)}</dd>
      <dt>{t.description}</dt><dd className="ob-ext-description">{m.description||t.unknown}</dd>
      <dt>{t.files}</dt><dd>{new Intl.NumberFormat(numberLocale(locale)).format(row.fileCount)}</dd>
      <dt>{t.size}</dt><dd>{formatBytes(row.sizeBytes,numberLocale(locale))}</dd>
      <dt>{t.sha}</dt><dd className="ob-ext-hash">{row.sha256}</dd>
      {showImportedAt&&<><dt>{t.importedAt}</dt><dd>{new Intl.DateTimeFormat(numberLocale(locale),{dateStyle:'medium',timeStyle:'short'}).format(new Date(row.importedAt))}</dd></>}
    </dl>
    {m.localizationUnresolved&&<p className="ob-ext-review-warning" role="note">{t.localization}</p>}
    <h3>{t.declared}</h3>
    {permissionKeys.map(key=><section className="ob-ext-permission" key={key} aria-label={t[key]}>
      <h4>{t[key]}</h4>
      {m.declaredPermissions[key].length===0?<p>{t.none}</p>:<ul>{m.declaredPermissions[key].map((value,index)=><li key={index}>{value}</li>)}</ul>}
    </section>)}
  </div>;
}

type SimpleProfile={id:string;name:string;family:string;revision:number;extensionIds?:string[]};

export function ExtensionPage({binding,profileAssignBinding,locale,onMutationBusyChange}:ExtensionPageProps){
  const isEn=locale==='en';
  const t=extensionLabels(locale),inventory=useExtensionInventory(binding,onMutationBusyChange);
  const [pageRequest,setPage]=useState(1),[size,setSize]=useState(10),[jump,setJump]=useState('1');
  const [inspected,setInspected]=useState<ExtensionRecord|null>(null);
  const [storeGuideOpen,setStoreGuideOpen]=useState(false);
  const [assignRow,setAssignRow]=useState<ExtensionRecord|null>(null),[assignProfiles,setAssignProfiles]=useState<SimpleProfile[]>([]),[assignBusy,setAssignBusy]=useState(false);
  const [selected,setSelected]=useState<Record<string,boolean>>({}),[confirmRemove,setConfirmRemove]=useState(false);
  const [actionNotice,setActionNotice]=useState(''),[actionError,setActionError]=useState('');
  const [pinned,setPinned]=useState<string[]>(()=>{try{const r=localStorage.getItem('ob-pinned-extensions');if(r){const a=JSON.parse(r);if(Array.isArray(a))return a.filter((x):x is string=>typeof x==='string');}}catch{}return [];});
  const togglePin=(id:string)=>{
    setPinned(prev=>{
      const next=prev.includes(id)?prev.filter(x=>x!==id):[...prev,id];
      try{localStorage.setItem('ob-pinned-extensions',JSON.stringify(next));}catch{}
      return next;
    });
  };
  const canRemove=typeof binding?.RemovePreviewExtension==='function';
  const canVerify=typeof binding?.VerifyPreviewExtension==='function';
  const canAssign=!!profileAssignBinding;
  const rows=inventory.rows,known=rows!==undefined,busy=inventory.busy||assignBusy,loading=inventory.phase==='loading'||inventory.phase==='idle';
  const sortedRows=useMemo(()=>{
    if(!rows)return undefined;
    const pinSet=new Set(pinned);
    return [...rows].sort((a,b)=>(pinSet.has(a.id)?0:1)-(pinSet.has(b.id)?0:1));
  },[rows,pinned]);
  const total=sortedRows?.length??0,pages=Math.max(1,Math.ceil(total/size)),page=Math.min(pageRequest,pages);
  const visible=useMemo(()=>sortedRows?.slice((page-1)*size,page*size)??[],[sortedRows,page,size]);
  const selectedIds=useMemo(()=>sortedRows?.filter(r=>selected[r.id]).map(r=>r.id)??[],[sortedRows,selected]);
  const allPageSelected=visible.length>0&&visible.every(r=>selected[r.id]);
  useEffect(()=>{if(pageRequest!==page)setPage(page);setJump(String(page));},[page,pageRequest]);
  const go=(n:number)=>{const target=Math.max(1,Math.min(pages,n));setPage(target);setJump(String(target));};
  function jumpPage(event:FormEvent){
    event.preventDefault();
    const value=/^\d{1,6}$/.test(jump)?Number(jump):NaN;
    if(!Number.isSafeInteger(value)){setJump(String(page));return;}
    go(value);
  }
  const verifyRow=async(row:ExtensionRecord)=>{
    if(!binding?.VerifyPreviewExtension)return;
    setActionNotice('');setActionError('');
    try{await binding.VerifyPreviewExtension(row.id);setActionNotice(isEn?`Verified integrity of ${row.metadata.name}.`:`已校验「${row.metadata.name}」的完整性与清单。`);}
    catch(e){setActionError(e instanceof Error?e.message:String(e));}
  };
  const removeSelected=async()=>{
    if(!binding?.RemovePreviewExtension||!selectedIds.length)return;
    setConfirmRemove(false);setActionNotice('');setActionError('');
    let ok=0,fail=0;
    for(const id of selectedIds){
      try{await binding.RemovePreviewExtension(id);ok++;}
      catch(e){fail++;setActionError(e instanceof Error?e.message:String(e));}
    }
    setSelected({});
    if(ok>0)setActionNotice(isEn?`Removed ${ok} extension(s)${fail?`, ${fail} failed`:''}.`:`已移除 ${ok} 个扩展${fail?`，${fail} 个失败`:''}。`);
    await inventory.refresh();
  };
  const openAssign=async(row:ExtensionRecord)=>{
    if(!profileAssignBinding)return;
    setAssignRow(row);setActionError('');setAssignBusy(true);
    try{
      const raw=await profileAssignBinding.ListProfiles();
      const list=Array.isArray(raw)?raw as SimpleProfile[]:[];
      setAssignProfiles(list.filter(p=>p.family==='chromium'));
    }catch(e){setActionError(e instanceof Error?e.message:String(e));}
    finally{setAssignBusy(false);}
  };
  const toggleProfileAssign=async(p:SimpleProfile,extId:string,enable:boolean)=>{
    if(!profileAssignBinding)return;
    setAssignBusy(true);setActionError('');
    try{
      const cur=Array.isArray(p.extensionIds)?p.extensionIds:[];
      const next=enable?Array.from(new Set([...cur,extId])):cur.filter(x=>x!==extId);
      const res=await profileAssignBinding.SetPreviewProfileExtensions(p.id,p.revision,next) as {profile?:{revision?:number;extensionIds?:string[]}};
      setAssignProfiles(prev=>prev.map(x=>x.id===p.id?{...x,revision:res?.profile?.revision??x.revision+1,extensionIds:res?.profile?.extensionIds??next}:x));
      setActionNotice(isEn?`Updated extension assignment for ${p.name}.`:`已更新窗口「${p.name}」的扩展绑定。`);
    }catch(e){setActionError(e instanceof Error?e.message:String(e));}
    finally{setAssignBusy(false);}
  };
  const flow=inventory.flow;
  const notice=inventory.notice,noticesSuccess=notice==='imported'||notice==='duplicate'||notice==='canceled';
  return <section className="ob-ext" aria-label={t.title}>
    <header className="ob-ext-tabs"><h1 title={t.scope}>{t.title}</h1></header>
    <div className="ob-ext-toolbar">
      <button type="button" className="ob-ext-btn ob-ext-store" title={t.google} onClick={()=>setStoreGuideOpen(true)}><Icon name="store"/>{t.google}</button>
      <button type="button" className="ob-ext-btn" disabled={!inventory.canImport} title={!supportsImport(binding)?t.reviewUnavailable:inventory.blocked?t.newImportBlocked:t.upload} onClick={inventory.openChooser}><Icon name="upload"/>{t.upload}</button>
      {canRemove&&selectedIds.length>0&&<button type="button" className="ob-ext-btn" disabled={busy} onClick={()=>setConfirmRemove(true)}>{isEn?`Remove (${selectedIds.length})`:`移除 (${selectedIds.length})`}</button>}
      <button type="button" className="ob-ext-btn ob-ext-right" aria-label={t.refresh} disabled={loading||inventory.phase==='unavailable'||busy} title={t.refresh} onClick={()=>void inventory.refresh()}><Icon name="refresh"/>{t.refresh}</button>
    </div>
    {confirmRemove&&<div className="ob-ext-alert" role="alert" style={{display:'flex',alignItems:'center',gap:10}}><span>{isEn?`Remove ${selectedIds.length} unassigned extension package(s)?`:`确认移除所选 ${selectedIds.length} 个未绑定扩展？`}</span><button type="button" className="ob-ext-btn" onClick={()=>void removeSelected()}>{isEn?'Confirm':'确认移除'}</button><button type="button" className="ob-ext-btn" onClick={()=>setConfirmRemove(false)}>{isEn?'Cancel':'取消'}</button></div>}
    {actionNotice&&<p role="status" className="ob-ext-notice">{actionNotice}</p>}
    {actionError&&<p role="alert" className="ob-ext-alert">{actionError}</p>}
    {notice&&<p role={noticesSuccess?'status':'alert'} className={noticesSuccess?'ob-ext-notice':'ob-ext-alert'}>{t[notice]}</p>}
    {inventory.phase==='error'&&<p role="alert" className="ob-ext-alert">{known?t.readStale:t.readFailed}</p>}
    <div className="ob-ext-table-scroll" aria-busy={loading}>
      <table className="ob-ext-table" aria-label={t.title}><colgroup><col className="ob-ext-col-check"/><col className="ob-ext-col-info"/><col className="ob-ext-col-source"/><col className="ob-ext-col-project"/><col className="ob-ext-col-update"/><col className="ob-ext-col-action"/></colgroup>
        <thead><tr><th scope="col"><input type="checkbox" disabled={!canRemove||visible.length===0} checked={allPageSelected} aria-label={t.selection} onChange={e=>{const c=e.target.checked;setSelected(prev=>{const next={...prev};for(const r of visible)next[r.id]=c;return next;});}}/></th>{[t.info,t.source,t.installedProjects,t.updateInfo,t.actions].map(x=><th scope="col" key={x}>{x}</th>)}</tr></thead>
        <tbody>{visible.map(row=>{const isPinned=pinned.includes(row.id);return <tr key={row.id}>
          <td><input type="checkbox" disabled={!canRemove} checked={!!selected[row.id]} aria-label={row.metadata.name} onChange={e=>setSelected(prev=>({...prev,[row.id]:e.target.checked}))}/></td>
          <th scope="row"><div className="ob-ext-info"><span className="ob-ext-icon-box"><Icon name="plugin" size={23}/></span><div className="ob-ext-names"><span className="ob-ext-name">{isPinned?'★ ':''}{row.metadata.name}</span><span className="ob-ext-version">v{row.metadata.version}</span></div></div></th>
          <td><span>{t.local}</span><small className="ob-ext-format">{sourceText(row,t)}</small></td>
          <td><span className="ob-ext-project"><span className="ob-ext-layer-box"><Icon name="layers"/></span>{t.notInstalled}</span></td>
          <td title={t.unavailable}>--</td>
          <td className="ob-ext-actions">
            <button className="ob-ext-icon-btn" type="button" aria-label={t.pins} aria-pressed={isPinned} title={isPinned?(isEn?'Unpin':'取消置顶'):(isEn?'Pin':'置顶')} onClick={()=>togglePin(row.id)}><Icon name="pin"/></button>
            <button className="ob-ext-icon-btn" type="button" aria-label={t.assignment} title={canAssign?(isEn?'Assign to Chromium profiles':'分配到 Chromium 窗口'):t.unavailable} disabled={!canAssign||busy} onClick={()=>void openAssign(row)}><Icon name="shield"/></button>
            <button className="ob-ext-icon-btn" type="button" aria-label={t.update} title={canVerify?(isEn?'Verify integrity':'校验完整性'):t.unavailable} disabled={!canVerify||busy} onClick={()=>void verifyRow(row)}><Icon name="clock"/></button>
            <button className="ob-ext-icon-btn" type="button" aria-label={t.details} title={t.details} disabled={busy} onClick={()=>setInspected(row)}><Icon name="more"/></button></td>
        </tr>;})}</tbody>
      </table>
      {inventory.phase==='unavailable'&&<p className="ob-ext-empty" role="status">{t.hostUnavailable}</p>}
      {loading&&!known&&<p className="ob-ext-empty" role="status">{t.loading}</p>}
      {inventory.phase==='ready'&&known&&total===0&&<p className="ob-ext-empty">{t.empty}</p>}
    </div>
    <footer className="ob-ext-footer"><span aria-live="polite">{t.total} {known?total:t.unknown}{t.totalUnit?' '+t.totalUnit:''}</span>
      <label><select aria-label={t.perPage.trim()} disabled={!known||busy} value={size} onChange={e=>{setSize(Number(e.target.value));setPage(1);}}>{[10,20,50,100].map(n=><option key={n} value={n}>{n}{t.perPage}</option>)}</select></label>
      <form className="ob-ext-pagination" onSubmit={jumpPage}><label>{t.jump}<input aria-label={t.jump} inputMode="numeric" disabled={!known||busy} value={jump} onChange={e=>setJump(e.target.value)} onBlur={()=>setJump(String(page))}/></label>
        <button className="ob-ext-page-arrow" type="button" aria-label={t.previous} title={t.previous} disabled={!known||page<=1||busy} onClick={()=>go(page-1)}>‹</button>
        <span className="ob-ext-page-current" aria-current="page" aria-label={t.page+' '+(known?page:t.unknown)}>{known?page:t.unknown}</span>
        <button className="ob-ext-page-arrow" type="button" aria-label={t.next} title={t.next} disabled={!known||page>=pages||busy} onClick={()=>go(page+1)}>›</button>
      </form>
    </footer>
    {storeGuideOpen&&<Modal key="store-guide" title={t.google} closeLabel={t.close} onDismiss={()=>setStoreGuideOpen(false)}>
      <p className="ob-ext-dialog-caption">{isEn?'OpenBrowser does not scrape remote extension stores. To install a store extension safely offline: export or download its unpacked directory or .zip/.xpi package locally, then click Upload Extension to inspect permissions and commit it with SHA-256 verification.':'OpenBrowser 不在后台抓取第三方扩展商店。如需安全安装扩展，请先在本地获取解压目录或 .zip/.xpi 安装包，再点击「上传扩展」执行清单权限审查与 SHA-256 校验导入。'}</p>
      <footer className="ob-ext-dialog-actions"><button type="button" className="ob-ext-btn ob-ext-primary" onClick={()=>{setStoreGuideOpen(false);if(inventory.canImport)inventory.openChooser();}}>{t.upload}</button><button type="button" className="ob-ext-btn" onClick={()=>setStoreGuideOpen(false)}>{t.close}</button></footer>
    </Modal>}
    {assignRow&&<Modal key="assign" title={`${t.assignment} · ${assignRow.metadata.name}`} closeLabel={t.close} busy={assignBusy} onDismiss={()=>setAssignRow(null)}>
      {assignProfiles.length===0?<p className="ob-ext-dialog-caption">{isEn?'No Chromium profiles available. (Only Chromium-family kernels support unpacked extensions.)':'暂无可分配的 Chromium 窗口（仅 Chromium 系列内核支持加载本地扩展）。'}</p>:(
        <div style={{display:'grid',gap:6,maxHeight:260,overflow:'auto'}}>
          {assignProfiles.map(p=>{
            const has=(p.extensionIds??[]).includes(assignRow.id);
            return <label key={p.id} style={{display:'flex',alignItems:'center',gap:8,padding:'6px 8px',border:'1px solid color-mix(in srgb, currentColor 18%, transparent)',borderRadius:6,cursor:'pointer'}}>
              <input type="checkbox" checked={has} disabled={assignBusy} onChange={e=>void toggleProfileAssign(p,assignRow.id,e.target.checked)}/>
              <span>{p.name}</span>
            </label>;
          })}
        </div>
      )}
      <footer className="ob-ext-dialog-actions"><button type="button" className="ob-ext-btn" disabled={assignBusy} onClick={()=>setAssignRow(null)}>{t.close}</button></footer>
    </Modal>}
    {flow.kind==='choose'&&<Modal key="choose" title={t.selectTitle} closeLabel={t.close} onDismiss={inventory.closeChooser}><p className="ob-ext-dialog-caption">{t.selectDesc}</p>
      <div className="ob-ext-selection-buttons"><button type="button" className="ob-ext-btn" onClick={()=>void inventory.choose('file')}><Icon name="file" size={20}/>{t.chooseFile}</button><button type="button" className="ob-ext-btn" onClick={()=>void inventory.choose('directory')}><Icon name="folder" size={20}/>{t.chooseFolder}</button></div>
      <footer className="ob-ext-dialog-actions"><button type="button" className="ob-ext-btn" onClick={inventory.closeChooser}>{t.cancel}</button></footer>
    </Modal>}
    {flow.kind==='review'&&<Modal key="review" title={t.reviewTitle} closeLabel={t.cancel} onDismiss={()=>void inventory.cancel()}><p className="ob-ext-review-warning">{t.reviewNotice}</p>
      <MetadataReview row={flow.candidate.extension} t={t} locale={locale}/>
      <footer className="ob-ext-dialog-actions"><button type="button" className="ob-ext-btn" onClick={()=>void inventory.cancel()}>{t.cancel}</button><button type="button" className="ob-ext-btn ob-ext-primary" onClick={()=>void inventory.confirm()}>{t.confirm}</button></footer>
    </Modal>}
    {(flow.kind==='selecting'||flow.kind==='committing'||flow.kind==='cancelling')&&<Modal key={flow.kind} busy title={flow.kind==='selecting'?t.selecting:flow.kind==='committing'?t.committing:t.cancelling} closeLabel={t.close} onDismiss={()=>{}}><p className="ob-ext-dialog-caption" role="status">{flow.kind==='selecting'?t.selecting:flow.kind==='committing'?t.committing:t.cancelling}</p></Modal>}
    {inspected&&flow.kind==='idle'&&<Modal key="details" title={t.details} closeLabel={t.close} onDismiss={()=>setInspected(null)}><p className="ob-ext-review-warning">{t.reviewNotice}</p><MetadataReview row={inspected} t={t} locale={locale} showImportedAt/><footer className="ob-ext-dialog-actions"><button type="button" className="ob-ext-btn" onClick={()=>setInspected(null)}>{t.close}</button></footer></Modal>}
  </section>;
}
