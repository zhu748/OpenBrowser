import {useId,useState} from 'react';
import {templateLabels,templateLocale} from './labels';
import {useTemplateCatalog} from './useTemplateCatalog';
import {TemplateEditor,TemplateModal} from './TemplateEditor';
import {TemplateDeleteConfirm} from './TemplateDeleteConfirm';
import type {TemplateBinding,TemplateRecord} from './data';
import type {TemplateWindowDraft} from './handoff';
import {downloadTextFile} from '../profiles/profileExport';
export type TemplatePageProps={binding?:TemplateBinding;locale:string;onMutationBusyChange?:(busy:boolean)=>void;onOpenWindowDraft?:(seed:TemplateWindowDraft)=>void};

export function TemplatePage({binding,locale,onMutationBusyChange,onOpenWindowDraft}:TemplatePageProps){
  const isEn=locale==='en';
  const t=templateLabels(locale),catalog=useTemplateCatalog(binding,onMutationBusyChange);
  const title=useId(),collection=useId();
  const [importOpen,setImportOpen]=useState(false),[importText,setImportText]=useState(''),[importErr,setImportErr]=useState(''),[importing,setImporting]=useState(false),[localNotice,setLocalNotice]=useState('');
  const canImport=typeof binding?.ImportPreviewTemplateJSON==='function';
  const canExport=typeof binding?.ExportPreviewTemplateJSON==='function';
  const rows=catalog.rows,known=rows!==undefined,loading=catalog.phase==='loading'||catalog.phase==='idle';
  const op=catalog.operation;
  const editor=op.kind==='editing'||op.kind==='saving'?op.editor:null;
  const deleting=op.kind==='confirmDelete'||op.kind==='deleting'?op.prior:null;
  const positive=catalog.notice==='savedResult'||catalog.notice==='reconciled'||catalog.notice==='deleteResult';
  const exportOne=async(row:TemplateRecord)=>{
    if(!binding?.ExportPreviewTemplateJSON)return;
    setLocalNotice('');setImportErr('');
    try{
      const json=await binding.ExportPreviewTemplateJSON(row.id);
      downloadTextFile(`${row.name.replace(/[^\w\u4e00-\u9fa5-]+/g,'_')||'template'}.json`,json,'application/json;charset=utf-8');
      setLocalNotice(isEn?`Exported template "${row.name}".`:`已导出模板「${row.name}」。`);
    }catch(e){setImportErr(e instanceof Error?e.message:String(e));}
  };
  const submitImport=async()=>{
    if(!binding?.ImportPreviewTemplateJSON||!importText.trim())return;
    setImporting(true);setImportErr('');setLocalNotice('');
    try{
      await binding.ImportPreviewTemplateJSON(importText);
      setImportOpen(false);setImportText('');
      setLocalNotice(isEn?'Imported template successfully.':'模板 JSON 导入成功。');
      catalog.refresh();
    }catch(e){setImportErr(e instanceof Error?e.message:String(e));}
    finally{setImporting(false);}
  };
  return <section className="ob-tpl-page" aria-labelledby={title}>
    <div className="ob-tpl-wrap">
      <header className="ob-tpl-heading"><div><h1 id={title}>{t.title}</h1><p>{t.subtitle}</p></div>
        <div className="ob-tpl-actions"><button type="button" className="ob-tpl-btn" disabled={!canImport||catalog.busy} title={canImport?t.import:t.unsupported} onClick={()=>{setImportErr('');setImportOpen(true);}}>{t.import}</button><button type="button" className="ob-tpl-btn ob-tpl-primary" disabled={!catalog.canCreate} onClick={catalog.openCreate}>{t.create}</button></div>
      </header>
      {localNotice&&<p className="ob-tpl-message" role="status">{localNotice}</p>}
      {importErr&&!importOpen&&<p className="ob-tpl-alert" role="alert">{importErr}</p>}
      {catalog.notice&&<p className={positive?'ob-tpl-message':'ob-tpl-alert'} role={positive?'status':'alert'}>{t[catalog.notice]}</p>}
      {catalog.blocked&&<p className="ob-tpl-subtle" role="note">{t.blocked}</p>}
      {catalog.phase==='error'&&<p className="ob-tpl-alert" role="alert">{known?t.readStale:t.readError}</p>}
      <section className="ob-tpl-collection" aria-labelledby={collection} aria-busy={loading||catalog.busy}>
        <header className="ob-tpl-collection-head"><h2 id={collection}>{t.saved}</h2><button type="button" className="ob-tpl-btn ob-tpl-quiet" disabled={loading||catalog.busy||catalog.phase==='unavailable'} onClick={catalog.refresh}>{t.refresh}</button></header>
        {catalog.phase==='unavailable'&&<p className="ob-tpl-empty" role="status">{t.unavailable}</p>}
        {loading&&!known&&<p className="ob-tpl-empty" role="status">{t.loading}</p>}
        {catalog.phase==='ready'&&known&&rows.length===0&&<p className="ob-tpl-empty">{t.empty}</p>}
        {!!rows?.length&&<ul aria-label={t.saved}>{rows.map(row=><li key={row.id}>
          <div className="ob-tpl-row-copy"><span className="ob-tpl-row-name">{row.name}</span><span className="ob-tpl-row-ref" title={row.kernelDigest}>{t[row.family]} · {row.version} · {row.kernelDigest.slice(0,12)}…</span><span className="ob-tpl-row-status">{t.stored}</span>
            {row.remark&&<span className="ob-tpl-row-remark">{row.remark}</span>}<small className="ob-tpl-row-date">{t.updated}: {new Intl.DateTimeFormat(templateLocale(locale),{dateStyle:'medium',timeStyle:'short'}).format(new Date(row.updatedAt))}</small></div>
          <div className="ob-tpl-actions">{canExport&&<button type="button" className="ob-tpl-btn ob-tpl-quiet" disabled={catalog.busy} onClick={()=>void exportOne(row)}>{isEn?'Export':'导出'}</button>}<button type="button" className="ob-tpl-btn ob-tpl-quiet" disabled={!catalog.canUpdate} onClick={()=>void catalog.openEdit(row)}>{t.edit}</button>
            <button type="button" className="ob-tpl-btn ob-tpl-quiet" disabled={!catalog.canOpenWindowDraft||!onOpenWindowDraft} title={catalog.canOpenWindowDraft&&onOpenWindowDraft?t.draftNotice:t.unsupported} onClick={()=>{if(onOpenWindowDraft)void catalog.openWindowDraft(row,onOpenWindowDraft)}}>{onOpenWindowDraft?t.openDraft:t.use}</button><button type="button" className="ob-tpl-btn ob-tpl-quiet ob-tpl-danger" disabled={!catalog.canDelete} title={catalog.canDelete?t.deleteScope:t.unsupported} onClick={()=>void catalog.openDelete(row)}>{t.remove}</button></div>
        </li>)}</ul>}
      </section>
    </div>
    {importOpen&&<TemplateModal title={t.import} busy={importing} onClose={()=>{if(!importing)setImportOpen(false);}} t={t}>
      <p className="ob-tpl-subtle">{isEn?'Paste an exported template JSON. Its kernel version and SHA-256 digest must match a locally verified installation.':'粘贴导出的模板 JSON。其内核版本与 SHA-256 必须匹配本机已校验安装。'}</p>
      <textarea aria-label={t.import} rows={8} style={{width:'100%',fontFamily:'monospace',fontSize:12,padding:8,borderRadius:6,background:'var(--tpl-dialog)',color:'var(--tpl-fg)',border:'1px solid var(--tpl-line)',boxSizing:'border-box'}} value={importText} onChange={e=>{setImportText(e.target.value);setImportErr('');}} placeholder='{"schema":1,"name":"My Template","remark":"","family":"chromium","version":"...","kernelDigest":"..."}'/>
      {importErr&&<p className="ob-tpl-alert" role="alert">{importErr}</p>}
      <div className="ob-tpl-actions" style={{justifyContent:'flex-end',marginTop:10}}>
        <button type="button" className="ob-tpl-btn" disabled={importing} onClick={()=>setImportOpen(false)}>{t.cancel}</button>
        <button type="button" className="ob-tpl-btn ob-tpl-primary" disabled={importing||!importText.trim()} onClick={()=>void submitImport()}>{importing?t.saving:t.import}</button>
      </div>
    </TemplateModal>}
    {op.kind==='opening'&&<TemplateModal title={t.opening} busy onClose={()=>{}} t={t}><p role="status" className="ob-tpl-subtle">{t.opening}</p></TemplateModal>}
    {deleting&&<TemplateDeleteConfirm key={deleting.id+':'+deleting.revision} row={deleting} t={t} busy={op.kind==='deleting'} onClose={catalog.closeDelete} onConfirm={confirmed=>void catalog.deleteConfirmed(confirmed)}/>}
    {editor&&<TemplateEditor key={editor.kind==='edit'?editor.prior.id+':'+editor.prior.revision:'create'} editor={editor} t={t} saving={op.kind==='saving'} onSave={(draft,selection)=>void catalog.save(draft,selection)} onClose={catalog.closeEditor}/>}
  </section>;
}
