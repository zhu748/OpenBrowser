import {useId,useLayoutEffect,useState,type FormEvent} from 'react';
import type {Labels} from './labels';

// The original ProjectsWorkbench uses BrowserDataTable's JumpToPageInput.
// This is a local view coordinate only. It cannot supply an ID, write or
// request a partial backend snapshot. Invalid inputs never silently clamp;
// only the authoritative list's shrinkage clamps the existing current page.
export function validGroupPage(value:string,pages:number):number|undefined{
  if(!Number.isSafeInteger(pages)||pages<1||value.length===0||value.length>16||/[^0-9]/.test(value))return undefined;
  const n=Number(value);
  return Number.isSafeInteger(n)&&n>=1&&n<=pages?n:undefined;
}

export function GroupPageJump({page,pages,ready,locked,scope,t,onJump}:{page:number;pages:number;ready:boolean;locked:boolean;scope:string;t:Labels;onJump:(next:number)=>void}){
  const enabled=ready&&!locked;
  const [draft,setDraft]=useState(()=>ready?String(page):''),[invalid,setInvalid]=useState(false);
  const id=useId(),errorId=id+'-error';
  // A changed view/filter/size or fresh observation invalidates unsubmitted
  // text. The parent owns the current page and clamps only after list shrink.
  useLayoutEffect(()=>{setDraft(ready?String(page):'');setInvalid(false)},[page,pages,ready,locked,scope]);
  function submit(event:FormEvent){
    event.preventDefault();
    if(!enabled)return;
    const next=validGroupPage(draft,pages);
    if(next===undefined){setInvalid(true);return}
    setInvalid(false);setDraft(String(next));onJump(next);
  }
  return <form className="ob-rec-group-jump" onSubmit={submit} noValidate>
    <label htmlFor={id}>{t.jumpToPage}</label>
    <input id={id} type="text" aria-label={t.jumpToPage} inputMode="numeric" autoComplete="off" maxLength={16}
      value={ready?draft:''} placeholder={ready?undefined:t.notKnown} disabled={!enabled}
      aria-invalid={invalid||undefined} aria-describedby={invalid?errorId:undefined}
      onChange={e=>{setDraft(e.target.value);setInvalid(false)}}/>
    <button type="submit" className="ob-rec-btn" disabled={!enabled}>{t.jumpPageGo}</button>
    {invalid&&<span id={errorId} className="ob-rec-group-jump-error" role="status">{t.jumpPageInvalid} (1–{pages})</span>}
  </form>;
}
