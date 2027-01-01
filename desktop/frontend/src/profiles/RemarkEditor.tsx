import {useEffect,useRef,useState,type FormEvent} from 'react';
import {MAX_REMARK_RUNES,validRemarkText} from './remarkText';
import type {Profile} from './data';
import type {RemarkLabels} from './remarkLabels';
export function RemarkEditor({row,t,editable,safe,saving,onSave,onClose}:{row:Profile;t:RemarkLabels;editable:boolean;safe:boolean;saving:boolean;onSave:(remark:string)=>Promise<void>;onClose:()=>void}){
  const [draft,setDraft]=useState(row.remark??'');
  const field=useRef<HTMLTextAreaElement>(null),dialog=useRef<HTMLDivElement>(null),sending=useRef(false);
  const valid=validRemarkText(draft),changed=draft!==row.remark,canEdit=editable&&safe&&!saving;
  useEffect(()=>{
    const root=field.current?.getRootNode(),previous=root instanceof ShadowRoot?root.activeElement:document.activeElement;
    field.current?.focus();
    return()=>{if(previous instanceof HTMLElement&&previous.isConnected&&!previous.hasAttribute('disabled'))previous.focus()};
  },[]);
  const submit=async(e:FormEvent)=>{
    e.preventDefault();if(sending.current||!canEdit||!changed||!valid)return;
    sending.current=true;try{await onSave(draft)}finally{sending.current=false}
  };
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-remark-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="ob-rec-remark-title" onKeyDown={e=>{
    if(e.key==='Escape'&&!saving&&!sending.current){e.preventDefault();onClose();return;}
    if(e.key==='Tab'){
      const controls=Array.from(dialog.current?.querySelectorAll<HTMLElement>('textarea:not(:disabled),button:not(:disabled)')??[]);
      const first=controls[0],last=controls.at(-1);
      if(!first){e.preventDefault();return;}
      if(e.shiftKey&&e.target===first&&last){e.preventDefault();last.focus()}else if(!e.shiftKey&&e.target===last){e.preventDefault();first.focus()}
    }
  }}>
    <h2 id="ob-rec-remark-title">{editable?(row.remark?t.edit:t.add):t.view} · {row.name}</h2>
    <p id="ob-rec-remark-scope" className="ob-rec-draft-notice">{t.scope}</p>
    <form onSubmit={e=>void submit(e)} noValidate>
      <label htmlFor="ob-rec-remark-text">{editable?t.edit:t.view}</label>
      <textarea id="ob-rec-remark-text" ref={field} rows={6} maxLength={MAX_REMARK_RUNES*2+2} value={draft} disabled={saving} readOnly={!canEdit} autoComplete="off" spellCheck={false} aria-invalid={!valid||undefined} aria-describedby={'ob-rec-remark-scope ob-rec-remark-size'+(!valid?' ob-rec-remark-invalid':'')} onChange={e=>{if(canEdit)setDraft(e.target.value)}}/>
      <p id="ob-rec-remark-size" className="ob-rec-remark-size">{Array.from(draft).length} / {MAX_REMARK_RUNES}</p>
      {!valid&&<p id="ob-rec-remark-invalid" role="alert">{t.invalid}</p>}
      {!safe&&!saving&&!sending.current&&<p role="alert">{editable?t.changed:t.unavailable}</p>}
      <div className="ob-rec-draft-actions ob-rec-remark-actions">
        {editable&&<button className="ob-rec-btn ob-rec-remark-clear" type="button" disabled={!canEdit||draft===''} onClick={()=>setDraft('')}>{t.clear}</button>}
        <button className="ob-rec-btn" type="button" disabled={saving} onClick={()=>{if(!sending.current)onClose()}}>{editable?t.cancel:t.close}</button>
        {editable&&<button className="ob-rec-btn ob-rec-primary" type="submit" disabled={!canEdit||!valid||!changed}>{saving?t.saving:t.save}</button>}
      </div>
    </form>
  </div></div>;
}
