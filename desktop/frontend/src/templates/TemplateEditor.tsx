import {useEffect,useId,useMemo,useRef,useState,type FormEvent,type KeyboardEvent,type ReactNode} from 'react';
import {decodeVerifiedGenerations,normalizeDraft,sameDraft,type Generation,type TemplateDraft,type TemplateRecord} from './data';
import type {Labels} from './labels';
import type {Editor} from './useTemplateCatalog';

export function TemplateModal({title,busy,onClose,children,t}:{title:string;busy:boolean;onClose:()=>void;children:ReactNode;t:Labels}){
  const titleID=useId(),panel=useRef<HTMLDivElement>(null),heading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    const root=panel.current?.getRootNode();
    const active=root&&'activeElement' in root?(root.activeElement as HTMLElement|null):document.activeElement as HTMLElement|null;
    heading.current?.focus();
    return()=>{if(active?.isConnected)active.focus();};
  },[]);
  function keys(e:KeyboardEvent<HTMLDivElement>){
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();if(!busy)onClose();return;}
    if(e.key!=='Tab')return;
    const items=Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled)')??[]);
    const first=items[0],last=items.at(-1);
    const root=panel.current?.getRootNode(),active=root&&'activeElement' in root?root.activeElement:document.activeElement;
    if(!first||!last){e.preventDefault();heading.current?.focus();return;}
    if(e.shiftKey&&(active===heading.current||active===first)){e.preventDefault();last.focus();}
    else if(!e.shiftKey&&active===last){e.preventDefault();first.focus();}
  }
  return <div className="ob-tpl-backdrop"><div className="ob-tpl-dialog" role="dialog" aria-modal="true" aria-labelledby={titleID} aria-busy={busy} ref={panel} onKeyDown={keys}>
    <header className="ob-tpl-dialog-head"><h2 tabIndex={-1} ref={heading} id={titleID}>{title}</h2><button type="button" aria-label={t.close} title={t.close} className="ob-tpl-dialog-close" disabled={busy} onClick={onClose}>×</button></header>{children}
  </div></div>;
}

function RefSummary({row,t,verified=false}:{row:Pick<TemplateRecord,'family'|'version'|'kernelDigest'>;t:Labels;verified?:boolean}){
  return <dl className="ob-tpl-ref-summary">
    <dt>{t.family}</dt><dd>{t[row.family]}</dd><dt>{t.generation}</dt><dd>{row.version}</dd>
    <dt>{t.digest}</dt><dd className="ob-tpl-digest">{row.kernelDigest}</dd><dt>{t.details}</dt><dd>{verified?t.verified:t.stored}</dd>
  </dl>;
}

export function TemplateEditor({editor,t,saving,onSave,onClose}:{editor:Editor;t:Labels;saving:boolean;onSave:(draft:TemplateDraft,verifiedSelection?:Generation)=>void;onClose:()=>void}){
  const prior=editor.kind==='edit'?editor.prior:undefined;
  const [name,setName]=useState(prior?.name??''),[remark,setRemark]=useState(prior?.remark??'');
  const [mode,setMode]=useState<'retain'|'choose'>(prior?'retain':'choose'),[selectedKey,setSelectedKey]=useState('');
  const [phase,setPhase]=useState<'idle'|'loading'|'error'|'ready'>('idle'),[generations,setGenerations]=useState<Generation[]>([]);
  const mounted=useRef(false),seq=useRef(0),loadingRef=useRef(false);
  const nameID=useId(),remarkID=useId(),generationID=useId();
  const canCheck=typeof editor.owner.ListInstalledKernels==='function';
  async function loadGenerations(){
    if(!canCheck||loadingRef.current||saving)return;
    loadingRef.current=true;
    const request=++seq.current;
    setPhase('loading');setSelectedKey('');setGenerations([]);
    try{
      const x=decodeVerifiedGenerations(await editor.owner.ListInstalledKernels!());
      if(!mounted.current||seq.current!==request)return;
      if(!x){setPhase('error');return;}
      setGenerations(x);setPhase('ready');
    }catch{if(mounted.current&&seq.current===request)setPhase('error');}
    finally{if(seq.current===request)loadingRef.current=false;}
  }
  useEffect(()=>{
    mounted.current=true;
    if(!prior)void loadGenerations();
    return ()=>{mounted.current=false;++seq.current;loadingRef.current=false;};
    // editor is a one-time immutable UI session; don't auto-refresh when
    // labels or input fields change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);
  const matches=useMemo(()=>prior?generations.filter(row=>row.family===prior.family):generations,[generations,prior]);
  const selected=phase==='ready'?matches.find(row=>row.key===selectedKey):undefined;
  const ref=mode==='retain'&&prior?prior:selected??null;
  const draft=normalizeDraft(name,remark,ref);
  const noChanges=!!(prior&&draft&&sameDraft(prior,draft));
  const allowed=!!draft&&!noChanges&&!saving;
  function submit(e:FormEvent){e.preventDefault();if(allowed&&draft)onSave(draft,mode==='choose'?selected:undefined);}
  function chooseNew(){if(!canCheck||saving)return;setMode('choose');if(phase!=='ready')void loadGenerations();}
  function retain(){if(prior&&!saving){setSelectedKey('');setMode('retain');}}

  return <TemplateModal title={prior?t.editTitle:t.createTitle} busy={saving} onClose={onClose} t={t}>
    <p role="note" className="ob-tpl-subtle">{t.onlyLocal}</p>
    <form className="ob-tpl-form" onSubmit={submit}>
      <label htmlFor={nameID}>{t.name}</label><input id={nameID} value={name} onChange={e=>setName(e.target.value)} disabled={saving} maxLength={480} autoComplete="off"/>
      <p className="ob-tpl-hint">{t.nameHint}</p>
      <label htmlFor={remarkID}>{t.remark}</label><textarea id={remarkID} value={remark} onChange={e=>setRemark(e.target.value)} disabled={saving} maxLength={2000} rows={3}/>
      <p className="ob-tpl-hint">{t.remarkHint}</p>
      {prior&&<p className="ob-tpl-hint">{t.familyNotice}</p>}
      {prior&&mode==='retain'&&<section className="ob-tpl-config"><h3>{t.currentReference}</h3><RefSummary row={prior} t={t}/><p className="ob-tpl-subtle">{t.retainNotice}</p>
        <button type="button" className="ob-tpl-btn" disabled={!canCheck||saving} title={!canCheck?t.unsupported:t.changeReference} onClick={chooseNew}>{t.changeReference}</button></section>}
      {mode==='choose'&&<section className="ob-tpl-config">
        <div className="ob-tpl-select-heading"><label htmlFor={generationID}>{t.chooseGeneration}</label>
          <button type="button" className="ob-tpl-btn ob-tpl-quiet" disabled={!canCheck||phase==='loading'||saving} onClick={()=>void loadGenerations()}>{t.verifyAgain}</button></div>
        <select id={generationID} value={selectedKey} disabled={phase!=='ready'||matches.length===0||saving} onChange={e=>setSelectedKey(e.target.value)}>
          <option value="">{t.choosePlaceholder}</option>{matches.map(g=><option key={g.key} value={g.key}>{t[g.family]} {g.version} · {g.kernelDigest.slice(0,16)}… · {g.channel==='unknown'?t.unknownChannel:t[g.channel]}</option>)}
        </select>
        {phase==='loading'&&<p className="ob-tpl-subtle" role="status">{t.inventoryLoading}</p>}
        {phase==='error'&&<p className="ob-tpl-alert" role="alert">{t.inventoryError}</p>}
        {phase==='ready'&&matches.length===0&&<p className="ob-tpl-subtle" role="status">{t.noVerified}</p>}
        {selected&&<RefSummary row={selected} verified t={t}/>}
        <p className="ob-tpl-subtle">{t.selectNotice}</p>
        {prior&&<button type="button" className="ob-tpl-btn" disabled={saving} onClick={retain}>{t.backToCurrent}</button>}
      </section>}
      <section className="ob-tpl-config"><h3>{t.preferences}</h3><dl className="ob-tpl-ref-summary"><dt>{t.language}</dt><dd>{t.unchanged}</dd><dt>{t.theme}</dt><dd>{t.unchanged}</dd></dl><p className="ob-tpl-subtle">{t.prefNotice}</p></section>
      <footer className="ob-tpl-dialog-actions">{noChanges&&<span className="ob-tpl-hint">{t.noChanges}</span>}<button type="button" className="ob-tpl-btn" disabled={saving} onClick={onClose}>{t.cancel}</button><button type="submit" className="ob-tpl-btn ob-tpl-primary" disabled={!allowed}>{saving?t.saving:t.save}</button></footer>
    </form>
  </TemplateModal>;
}
