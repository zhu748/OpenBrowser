import {useEffect,useRef,useState,type ChangeEvent,type FormEvent} from 'react';
import type {Profile,ProfileBinding} from './data';
import type {TabsLabels} from './tabsLabels';

export type PreviewTab={id:string;url:string;title:string};
export type TabsBinding={ExportPreviewProfileCookies?:(id:string)=>Promise<unknown>;ImportPreviewProfileCookies?:(id:string,cookies:unknown)=>Promise<unknown>;ListPreviewProfileTabs:(id:string)=>Promise<unknown>;OpenPreviewProfileTab:(id:string,url:string)=>Promise<unknown>;ClosePreviewProfileTab:(id:string,target:string)=>Promise<unknown>};
type TabsHost=ProfileBinding&TabsBinding;
export const tabsCapable=(b:ProfileBinding|undefined):b is TabsHost=>typeof b?.ListPreviewProfileTabs==='function'&&typeof b?.OpenPreviewProfileTab==='function'&&typeof b?.ClosePreviewProfileTab==='function';
type CookieRecord={name:string;value:string;domain:string;path:string;expires?:number;httpOnly?:boolean;secure?:boolean;session?:boolean;sameSite?:string};
const validSameSite=new Set(['Strict','Lax','None','strict','lax','none','no_restriction']);
const parseCookies=(raw:unknown):CookieRecord[]=>{
  if(!Array.isArray(raw))throw new Error('cookies');
  return raw.map(c=>{
    if(!rec(c)||typeof c.name!=='string'||!c.name||typeof c.value!=='string'||typeof c.domain!=='string'||!c.domain)throw new Error('cookies');
    const out:CookieRecord={name:c.name,value:c.value,domain:c.domain,path:typeof c.path==='string'&&c.path?c.path:'/'};
    if(c.expires!==undefined){if(typeof c.expires!=='number'||!Number.isFinite(c.expires)||c.expires<0)throw new Error('cookies');if(c.expires>0)out.expires=c.expires;}
    if(c.httpOnly!==undefined){if(typeof c.httpOnly!=='boolean')throw new Error('cookies');out.httpOnly=c.httpOnly;}
    if(c.secure!==undefined){if(typeof c.secure!=='boolean')throw new Error('cookies');out.secure=c.secure;}
    if(c.session!==undefined){if(typeof c.session!=='boolean')throw new Error('cookies');out.session=c.session;}
    if(c.sameSite!==undefined&&c.sameSite!==''){if(typeof c.sameSite!=='string'||!validSameSite.has(c.sameSite))throw new Error('cookies');out.sameSite=c.sameSite;}
    return out;
  });
};
const rec=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null;
const parseTabs=(raw:unknown):PreviewTab[]=>{
  if(!Array.isArray(raw))throw new Error('Invalid tab list');
  const out:PreviewTab[]=[];
  for(const x of raw){if(rec(x)&&typeof x.id==='string'&&typeof x.url==='string')out.push({id:x.id,url:x.url,title:typeof x.title==='string'?x.title:''});}
  return out;
};

// Tab manager for one running profile (Chromium DevTools or Camoucat BiDi). Every row is a page target
// reported by the kernel; opening and closing go through the backend.
export function TabsDialog({binding,row,t,safe,busy,onClose}:{binding:ProfileBinding&TabsBinding;row:Profile;t:TabsLabels;safe:boolean;busy:boolean;onClose:()=>void}){
  const [tabs,setTabs]=useState<PreviewTab[]|null>(null),[failed,setFailed]=useState(false),[url,setUrl]=useState(''),[pending,setPending]=useState(false),[error,setError]=useState(false),[lost,setLost]=useState(false);
  // Camoucat keeps one automation session per run; a lost one needs a profile restart.
  const sessionLost=(e:unknown)=>typeof e==='object'&&e!==null&&String((e as {message?:unknown}).message).includes('automation session lost');
  const dialog=useRef<HTMLDivElement>(null),input=useRef<HTMLInputElement>(null),alive=useRef(true);
  const refresh=async()=>{
    try{setTabs(parseTabs(await binding.ListPreviewProfileTabs(row.id)));setFailed(false);}
    catch(e){if(alive.current){if(sessionLost(e)){setLost(true);setFailed(false);}else setFailed(true);}}
  };
  useEffect(()=>{
    alive.current=true;void refresh();
    const root=input.current?.getRootNode(),previous=root instanceof ShadowRoot?root.activeElement:document.activeElement;
    input.current?.focus();
    const timer=setInterval(()=>void refresh(),3000);
    return()=>{alive.current=false;clearInterval(timer);if(previous instanceof HTMLElement&&previous.isConnected&&!previous.hasAttribute('disabled'))previous.focus()};
  },[]);
  const open=async(e:FormEvent)=>{
    e.preventDefault();
    if(pending||!safe||!url.trim())return;
    setPending(true);setError(false);
    try{await binding.OpenPreviewProfileTab(row.id,url.trim());setUrl('');await refresh();}
    catch(e){if(sessionLost(e))setLost(true);else setError(true);}
    finally{setPending(false);}
  };
  const close=async(id:string)=>{
    if(pending||!safe)return;
    setPending(true);
    try{await binding.ClosePreviewProfileTab(row.id,id);await refresh();}
    catch(e){if(sessionLost(e))setLost(true);else setError(true);}
    finally{setPending(false);}
  };
  const file=useRef<HTMLInputElement>(null);
  const [cookieNote,setCookieNote]=useState<string|null>(null);
  const exportCookies=async()=>{
    if(!binding.ExportPreviewProfileCookies||pending)return;
    setPending(true);setCookieNote(null);
    try{const list=parseCookies(await binding.ExportPreviewProfileCookies(row.id));const blob=new Blob([JSON.stringify(list,null,2)],{type:'application/json'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`openbrowser-cookies-${row.name.replace(/[^\w.-]+/g,'_')}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);setCookieNote(t.cookiesExported(list.length));}
    catch{setCookieNote(t.cookiesFailed);}
    finally{setPending(false);}
  };
  const importCookies=async(e:ChangeEvent<HTMLInputElement>)=>{
    const f=e.target.files?.[0];e.target.value='';if(!f||!binding.ImportPreviewProfileCookies||pending||f.size>16*1024*1024)return;
    setPending(true);setCookieNote(null);
    try{const list=parseCookies(JSON.parse(await f.text()));await binding.ImportPreviewProfileCookies(row.id,list);setCookieNote(t.cookiesImported(list.length));}
    catch{setCookieNote(t.cookiesInvalid);}
    finally{setPending(false);}
  };
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-tabs-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="ob-rec-tabs-title" onKeyDown={e=>{
    if(e.key==='Escape'&&!pending){e.preventDefault();onClose();return;}
    if(e.key==='Tab'){
      const controls=Array.from(dialog.current?.querySelectorAll<HTMLElement>('input:not(:disabled),button:not(:disabled)')??[]);
      const first=controls[0],last=controls.at(-1);
      if(!first){e.preventDefault();return;}
      if(e.shiftKey&&e.target===first&&last){e.preventDefault();last.focus();}else if(!e.shiftKey&&e.target===last){e.preventDefault();first.focus();}
    }
  }}>
    <h2 id="ob-rec-tabs-title">{t.title} · {row.name}</h2>
    <p className="ob-rec-draft-notice">{t.scope}</p>
    {lost&&<p role="alert">{t.sessionLost}</p>}
  {failed&&<p role="alert">{t.unavailable}</p>}
    {tabs&&tabs.length===0&&<p role="status">{t.empty}</p>}
    {tabs&&tabs.length>0&&<ul className="ob-rec-tabs-list">{tabs.map(tab=><li key={tab.id}><span className="ob-rec-tab-title">{tab.title||t.untitled}</span><span className="ob-rec-tab-url">{tab.url}</span><button type="button" className="ob-rec-btn" disabled={pending||!safe} aria-label={t.close+' · '+(tab.title||tab.url)} onClick={()=>void close(tab.id)}>{t.close}</button></li>)}</ul>}
    {(binding.ExportPreviewProfileCookies||binding.ImportPreviewProfileCookies)&&<div className="ob-rec-tabs-open"><label>{t.cookies}</label>
      <div className="ob-rec-draft-actions">{binding.ExportPreviewProfileCookies&&<button type="button" className="ob-rec-btn" disabled={pending||!safe} onClick={()=>void exportCookies()}>{t.exportCookies}</button>}{binding.ImportPreviewProfileCookies&&<><input ref={file} type="file" accept="application/json,.json" hidden onChange={e=>void importCookies(e)}/><button type="button" className="ob-rec-btn" disabled={pending||!safe} onClick={()=>file.current?.click()}>{t.importCookies}</button></>}</div>
      {cookieNote&&<p role="status">{cookieNote}</p>}</div>}
    <form onSubmit={e=>void open(e)} className="ob-rec-tabs-open">
      <label htmlFor="ob-rec-tab-url">{t.open}</label>
      <input id="ob-rec-tab-url" ref={input} value={url} placeholder="https://" onChange={e=>{setUrl(e.target.value);setError(false);}} disabled={pending||!safe} autoComplete="off" spellCheck={false}/>
      {error&&<p role="alert">{t.invalid}</p>}
      <div className="ob-rec-draft-actions">
        <button type="button" className="ob-rec-btn" onClick={onClose} disabled={pending}>{t.closeDialog}</button>
        <button type="submit" className="ob-rec-btn ob-rec-primary" disabled={pending||!safe||busy||!url.trim()}>{pending?t.working:t.openButton}</button>
      </div>
    </form>
  </div></div>;
}
