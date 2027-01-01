import {useEffect,useRef} from 'react';
import type {Profile} from './data';
import type {ArchiveLabels} from './archiveLabels';
export function ArchiveConfirmation({row,target,t,preparing,safe,busy,onClose,onConfirm}:{row:Profile;target:boolean;t:ArchiveLabels;preparing:boolean;safe:boolean;busy:boolean;onClose:()=>void;onConfirm:()=>void}){
  const dialog=useRef<HTMLDivElement>(null),cancel=useRef<HTMLButtonElement>(null);
  useEffect(()=>{cancel.current?.focus()},[]);
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-archive-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="ob-archive-title" aria-describedby="ob-archive-scope"
    onKeyDown={e=>{if(e.key==='Escape'&&!busy){e.preventDefault();onClose();return}if(e.key==='Tab'){
      const items=Array.from(dialog.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[]);
      const first=items[0],last=items.at(-1);if(e.shiftKey&&e.target===first&&last){e.preventDefault();last.focus()}else if(!e.shiftKey&&e.target===last&&first){e.preventDefault();first.focus()}
    }}}>
    <h2 id="ob-archive-title">{target?t.archive:t.restore} · {row.name}</h2>
    <p id="ob-archive-scope" className="ob-rec-draft-notice">{target?t.archiveScope:t.restoreScope}</p>
    <div className="ob-archive-summary"><span>{row.family==='chromium'?'Chromium':'Firefox'} {row.version}</span><span>{t.revision} {row.revision}</span></div>
    {preparing&&<p role="status" className="ob-rec-notice">{t.checking}</p>}
    {!preparing&&!busy&&!safe&&<p role="alert" className="ob-rec-error">{t.unsafe}</p>}
    {busy&&<p role="status" className="ob-rec-notice">{t.saving}</p>}
    <div className="ob-rec-draft-actions"><button type="button" className="ob-rec-btn" ref={cancel} disabled={busy} onClick={onClose}>{t.cancel}</button>
      <button type="button" className="ob-rec-btn ob-rec-primary" disabled={busy||preparing||!safe} onClick={onConfirm}>{target?t.confirmArchive:t.confirmRestore}</button></div>
  </div></div>;
}
