import {useEffect,useRef,useState} from 'react';
import type {Group} from './data';
import type {RemovalEligibility} from './groupRemoval';
import type {GroupRemovalLabels} from './groupRemovalLabels';
export function GroupRemovalReview({group,t,eligibility,checking,busy,onClose,onConfirm}:{group:Group;t:GroupRemovalLabels;eligibility:RemovalEligibility;checking:boolean;busy:boolean;onClose:()=>void;onConfirm:(name:string)=>void}){
  const [name,setName]=useState(''),dialog=useRef<HTMLDivElement>(null),cancel=useRef<HTMLButtonElement>(null);
  const eligible=eligibility.state==='eligible'&&!checking&&!busy,confirmed=eligible&&name===group.name;
  useEffect(()=>{cancel.current?.focus()},[]);
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-group-removal-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="ob-group-removal-title" aria-describedby="ob-group-removal-scope"
    onKeyDown={e=>{if(e.key==='Escape'&&!busy){e.preventDefault();onClose();return}if(e.key==='Tab'){
      const items=Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled)')??[]);
      const first=items[0],last=items.at(-1);if(e.shiftKey&&e.target===first&&last){e.preventDefault();last.focus()}else if(!e.shiftKey&&e.target===last&&first){e.preventDefault();first.focus()}
    }}}>
    <h2 id="ob-group-removal-title">{t.title} · <bdi>{group.name}</bdi></h2><p id="ob-group-removal-scope" className="ob-rec-draft-notice">{t.scope}</p>
    <div className="ob-archive-summary">{t.revision} {group.revision}</div>
    {busy?<p role="status" className="ob-rec-notice">{t.saving}</p>:checking?<p role="status" className="ob-rec-notice">{t.checking}</p>:<>
      {('activeCount' in eligibility)&&<dl className="ob-backup-details"><dt>{t.activeCount}</dt><dd>{eligibility.activeCount}</dd><dt>{t.archivedCount}</dt><dd>{eligibility.archivedCount}</dd></dl>}
      <p role={eligible?'status':'alert'} className={eligible?'ob-rec-notice':'ob-rec-error'}>{t[eligibility.state]}</p>
    </>}
    <label className="ob-group-removal-name" htmlFor="ob-group-removal-name">{t.nameConfirm}</label><input autoComplete="off" id="ob-group-removal-name" type="text" value={name} disabled={!eligible} onChange={e=>setName(e.target.value)}/>
    <div className="ob-rec-draft-actions"><button type="button" className="ob-rec-btn" ref={cancel} disabled={busy} onClick={onClose}>{t.cancel}</button>
      <button type="button" className="ob-rec-btn ob-rec-group-remove-confirm" disabled={!confirmed} onClick={()=>onConfirm(name)}>{t.confirm}</button></div>
  </div></div>;
}
