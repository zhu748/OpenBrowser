import {useId,useRef,useState,type FormEvent} from 'react';
import {TemplateModal} from './TemplateEditor';
import type {TemplateRecord} from './data';
import type {Labels} from './labels';

export function TemplateDeleteConfirm({row,t,busy,onClose,onConfirm}:{row:TemplateRecord;t:Labels;busy:boolean;onClose:()=>void;onConfirm:(confirmed:boolean)=>void}){
  const [checked,setChecked]=useState(false),sending=useRef(false),checkbox=useId();
  function submit(e:FormEvent){
    e.preventDefault();
    if(!checked||busy||sending.current)return;
    sending.current=true;onConfirm(true);
  }
  return <TemplateModal title={t.deleteTitle} busy={busy} onClose={onClose} t={t}>
    <p className="ob-tpl-subtle" role="note">{t.deleteScope}</p>
    <dl className="ob-tpl-ref-summary">
      <dt>{t.name}</dt><dd><bdi>{row.name}</bdi></dd><dt>{t.deleteID}</dt><dd className="ob-tpl-digest">{row.id}</dd><dt>{t.deleteRevision}</dt><dd>{row.revision}</dd>
      <dt>{t.family}</dt><dd>{t[row.family]}</dd><dt>{t.generation}</dt><dd>{row.version}</dd>
    </dl>
    <form className="ob-tpl-form ob-tpl-delete-form" onSubmit={submit}>
      <label htmlFor={checkbox} className="ob-tpl-delete-consent"><input id={checkbox} type="checkbox" checked={checked} disabled={busy} onChange={e=>setChecked(e.target.checked)}/><span>{t.deleteConsent}</span></label>
      <footer className="ob-tpl-dialog-actions">
        <button type="button" className="ob-tpl-btn" disabled={busy} onClick={onClose}>{t.cancel}</button>
        <button type="submit" className="ob-tpl-btn ob-tpl-danger" disabled={!checked||busy}>{busy?t.deleting:t.deleteSubmit}</button>
      </footer>
    </form>
  </TemplateModal>;
}
