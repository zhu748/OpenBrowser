import {useEffect,useRef,useState,type FormEvent} from 'react';
import {sameTags,validTags,type CatalogRow} from './workspaceCatalog';
import type {TagLabels} from './tagLabels';
export function TagEditor({entry,name,t,safe,saving,onSave,onClose}:{entry:CatalogRow;name:string;t:TagLabels;safe:boolean;saving:boolean;onSave:(v:string[])=>Promise<void>;onClose:()=>void}){
  const [text,setText]=useState(entry.tags.join('\n'));
  const field=useRef<HTMLTextAreaElement>(null),dialog=useRef<HTMLDivElement>(null),sending=useRef(false);
  const tags=text===''?[]:text.split('\n'),valid=validTags(tags),changed=valid&&!sameTags(tags,entry.tags);
  useEffect(()=>{const root=field.current?.getRootNode();const before=root instanceof ShadowRoot?root.activeElement:document.activeElement;field.current?.focus();
    return()=>{if(before instanceof HTMLElement&&before.isConnected&&!before.hasAttribute('disabled'))before.focus()}},[]);
  const submit=async(e:FormEvent)=>{e.preventDefault();if(sending.current||saving||!safe||!changed)return;sending.current=true;
    try{await onSave(tags)}finally{sending.current=false}};
  return <div className="ob-rec-modal-backdrop"><div ref={dialog} className="ob-rec-draft ob-rec-remark-dialog ob-rec-tags-dialog" role="dialog" aria-modal="true" aria-labelledby="ob-tag-title" onKeyDown={e=>{
    if(e.key==='Escape'&&!saving&&!sending.current){e.preventDefault();onClose()}
    if(e.key==='Tab'){const cs=Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),textarea:not(:disabled)')??[]);if(!cs.length){e.preventDefault();return}
      if(e.shiftKey&&e.target===cs[0]){e.preventDefault();cs.at(-1)?.focus()}else if(!e.shiftKey&&e.target===cs.at(-1)){e.preventDefault();cs[0]?.focus()}}
  }}>
    <h2 id="ob-tag-title">{t.edit} · <bdi>{name}</bdi></h2><p className="ob-rec-draft-notice" id="ob-tag-scope">{t.scope}</p>
    <form noValidate onSubmit={e=>void submit(e)}><label htmlFor="ob-tag-text">{t.label}</label>
      <textarea ref={field} id="ob-tag-text" rows={5} maxLength={16*97} autoComplete="off" spellCheck={false} aria-describedby="ob-tag-scope" aria-invalid={!valid||undefined}
        disabled={saving} readOnly={!safe} value={text} onChange={e=>{if(safe&&!saving)setText(e.target.value)}}/>
      {!valid&&<p role="alert">{t.invalid}</p>}
      {!safe&&!saving&&!sending.current&&<p role="alert">{t.conflict}</p>}
      <div className="ob-rec-draft-actions"><button type="button" className="ob-rec-btn" disabled={saving} onClick={()=>{if(!sending.current)onClose()}}>{t.cancel}</button>
        <button type="submit" className="ob-rec-btn ob-rec-primary" disabled={!safe||saving||!changed}>{saving?t.saving:t.save}</button></div>
    </form></div></div>;
}
