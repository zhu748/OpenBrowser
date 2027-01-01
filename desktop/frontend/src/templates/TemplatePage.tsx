import {useId} from 'react';
import {templateLabels,templateLocale} from './labels';
import {useTemplateCatalog} from './useTemplateCatalog';
import {TemplateEditor,TemplateModal} from './TemplateEditor';
import {TemplateDeleteConfirm} from './TemplateDeleteConfirm';
import type {TemplateBinding} from './data';
import type {TemplateWindowDraft} from './handoff';
export type TemplatePageProps={binding?:TemplateBinding;locale:string;onMutationBusyChange?:(busy:boolean)=>void;onOpenWindowDraft?:(seed:TemplateWindowDraft)=>void};

export function TemplatePage({binding,locale,onMutationBusyChange,onOpenWindowDraft}:TemplatePageProps){
  const t=templateLabels(locale),catalog=useTemplateCatalog(binding,onMutationBusyChange);
  const title=useId(),collection=useId();
  const rows=catalog.rows,known=rows!==undefined,loading=catalog.phase==='loading'||catalog.phase==='idle';
  const op=catalog.operation;
  const editor=op.kind==='editing'||op.kind==='saving'?op.editor:null;
  const deleting=op.kind==='confirmDelete'||op.kind==='deleting'?op.prior:null;
  const positive=catalog.notice==='savedResult'||catalog.notice==='reconciled'||catalog.notice==='deleteResult';
  return <section className="ob-tpl-page" aria-labelledby={title}>
    <div className="ob-tpl-wrap">
      <header className="ob-tpl-heading"><div><h1 id={title}>{t.title}</h1><p>{t.subtitle}</p></div>
        <div className="ob-tpl-actions"><button type="button" className="ob-tpl-btn" disabled title={t.unsupported}>{t.import}</button><button type="button" className="ob-tpl-btn ob-tpl-primary" disabled={!catalog.canCreate} onClick={catalog.openCreate}>{t.create}</button></div>
      </header>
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
          <div className="ob-tpl-actions"><button type="button" className="ob-tpl-btn ob-tpl-quiet" disabled={!catalog.canUpdate} onClick={()=>void catalog.openEdit(row)}>{t.edit}</button>
            <button type="button" className="ob-tpl-btn ob-tpl-quiet" disabled={!catalog.canOpenWindowDraft||!onOpenWindowDraft} title={catalog.canOpenWindowDraft&&onOpenWindowDraft?t.draftNotice:t.unsupported} onClick={()=>{if(onOpenWindowDraft)void catalog.openWindowDraft(row,onOpenWindowDraft)}}>{onOpenWindowDraft?t.openDraft:t.use}</button><button type="button" className="ob-tpl-btn ob-tpl-quiet ob-tpl-danger" disabled={!catalog.canDelete} title={catalog.canDelete?t.deleteScope:t.unsupported} onClick={()=>void catalog.openDelete(row)}>{t.remove}</button></div>
        </li>)}</ul>}
      </section>
    </div>
    {op.kind==='opening'&&<TemplateModal title={t.opening} busy onClose={()=>{}} t={t}><p role="status" className="ob-tpl-subtle">{t.opening}</p></TemplateModal>}
    {deleting&&<TemplateDeleteConfirm key={deleting.id+':'+deleting.revision} row={deleting} t={t} busy={op.kind==='deleting'} onClose={catalog.closeDelete} onConfirm={confirmed=>void catalog.deleteConfirmed(confirmed)}/>}
    {editor&&<TemplateEditor key={editor.kind==='edit'?editor.prior.id+':'+editor.prior.revision:'create'} editor={editor} t={t} saving={op.kind==='saving'} onSave={(draft,selection)=>void catalog.save(draft,selection)} onClose={catalog.closeEditor}/>}
  </section>;
}
