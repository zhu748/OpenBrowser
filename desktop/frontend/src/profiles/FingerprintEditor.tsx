import {useEffect,useRef,useState,type FormEvent} from 'react';
import type {Profile,ProfileBinding} from './data';
import {classifyFingerprintError,configFromForm,formFromConfig,parseCapabilitiesView,parseFingerprintMutation,sameForm,supportsFingerprintEditor,type CapabilitiesView,type FingerprintForm} from './fingerprint';
import type {FingerprintLabels} from './fingerprintLabels';

// Identity editor for one profile. Every value shown comes from the stored
// record; "Random" and "Save" are the only actions that change it. Fields the
// kernel does not support natively are not rendered at all.
export function FingerprintEditor({binding,row,t,safe,busy,onClose,onReconcile}:{binding:ProfileBinding;row:Profile;t:FingerprintLabels;safe:boolean;busy:boolean;onClose:()=>void;onReconcile:()=>Promise<void>}){
  const [view,setView]=useState<CapabilitiesView|null>(null),[loadFailed,setLoadFailed]=useState(false);
  const initial=row.fingerprint;
  const [form,setForm]=useState<FingerprintForm|null>(null),[sending,setSending]=useState(false),[failure,setFailure]=useState<ReturnType<typeof classifyFingerprintError>|null>(null);
  const dialog=useRef<HTMLDivElement>(null),firstField=useRef<HTMLSelectElement>(null);
  const editable=safe&&!busy&&!sending;
  useEffect(()=>{
    let active=true;
    (async()=>{
      try{const v=parseCapabilitiesView(await binding.GetKernelFingerprintCapabilities!(row.family));if(active){setView(v);setForm(formFromConfig(initial,v));}}
      catch{if(active)setLoadFailed(true);}
    })();
    const root=firstField.current?.getRootNode(),previous=root instanceof ShadowRoot?root.activeElement:document.activeElement;
    firstField.current?.focus();
    return()=>{active=false;if(previous instanceof HTMLElement&&previous.isConnected&&!previous.hasAttribute('disabled'))previous.focus()};
  },[]);
  if(!view){return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-fingerprint-dialog" role="dialog" aria-modal="true" aria-labelledby="ob-rec-fp-title" ref={dialog} onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();onClose();}}}>
    <h2 id="ob-rec-fp-title">{t.title} · {row.name}</h2><p role={loadFailed?'alert':'status'}>{loadFailed?t.unavailable:'…'}</p>
    <div className="ob-rec-draft-actions"><button className="ob-rec-btn" type="button" onClick={onClose}>{t.cancel}</button></div></div></div>;}
  const caps=view.capabilities;
  const locale=view.options.locales.find(l=>l.language===form!.language);
  const start=formFromConfig(initial,view);
  const changed=form?!sameForm(form,start):false;
  const patch=(p:Partial<FingerprintForm>)=>setForm(f=>f?{...f,...p}:f);
  const submit=async(e:FormEvent)=>{
    e.preventDefault();if(!editable||!changed||!form)return;
    setSending(true);setFailure(null);
    try{
      await binding.SetPreviewProfileFingerprint!(row.id,row.revision,configFromForm(form,initial,view));
      await onReconcile();onClose();return;
    }catch(err){setFailure(classifyFingerprintError(err));}
    finally{setSending(false);}
  };
  const randomize=async()=>{
    if(!editable)return;
    setSending(true);setFailure(null);
    try{
      const result=parseFingerprintMutation(await binding.RandomizePreviewProfileFingerprint!(row.id,row.revision));
      setForm(formFromConfig(result.fingerprint??undefined,view));
      await onReconcile();onClose();return;
    }catch(err){setFailure(classifyFingerprintError(err));}
    finally{setSending(false);}
  };
  const reset=async()=>{
    if(!editable||!initial)return;
    setSending(true);setFailure(null);
    try{await binding.SetPreviewProfileFingerprint!(row.id,row.revision,null);await onReconcile();onClose();return;}
    catch(err){setFailure(classifyFingerprintError(err));}
    finally{setSending(false);}
  };
  const failureText=failure==='stale'?t.stale:failure==='unavailable'?t.unavailable:failure==='uncertain'?t.uncertain:failure?failure.outcome==='unsupported'?t.unsupported+t.field[failure.reason]:t.invalid+t.field[failure.reason]:null;
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-fingerprint-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="ob-rec-fp-title" onKeyDown={e=>{
    if(e.key==='Escape'&&!sending){e.preventDefault();onClose();return;}
    if(e.key==='Tab'){
      const controls=Array.from(dialog.current?.querySelectorAll<HTMLElement>('select:not(:disabled),input:not(:disabled),button:not(:disabled)')??[]);
      const first=controls[0],last=controls.at(-1);
      if(!first){e.preventDefault();return;}
      if(e.shiftKey&&e.target===first&&last){e.preventDefault();last.focus();}else if(!e.shiftKey&&e.target===last){e.preventDefault();first.focus();}
    }
  }}>
    <h2 id="ob-rec-fp-title">{t.title} · {row.name}</h2>
    <p className="ob-rec-draft-notice">{t.scope}</p>
    <form onSubmit={e=>void submit(e)} noValidate>
      <div className="ob-rec-fp-summary" role="table" aria-label={t.summary}>
        <div role="row"><span role="rowheader">{t.family}</span><span role="cell">{row.family==='chromium'?'Fingerprint Chromium':'Camoucat'} · {row.version}</span></div>
        <div role="row"><span role="rowheader">{t.seed}</span><span role="cell">{initial?String(initial.seed):t.native}</span></div>
        {caps.screen&&form&&<div role="row"><span role="rowheader">{t.screen}</span><span role="cell">{initial?.screen?`${initial.screen.width}×${initial.screen.height} @${initial.screen.devicePixelRatio}`:t.derived}</span></div>}
      </div>
      <label htmlFor="ob-rec-fp-platform">{t.platform}</label>
      <select id="ob-rec-fp-platform" ref={firstField} value={form!.platform} disabled={!editable} onChange={e=>patch({platform:e.target.value})}>
        {caps.platforms.map(p=><option key={p} value={p}>{p==='windows'?'Windows':p==='macos'?'macOS':'Linux'}{p===view.hostPlatform?' · '+t.hostTag:''}</option>)}
      </select>
      {!caps.crossOSRendering&&form!.platform!==view.hostPlatform&&<p className="ob-rec-draft-notice" role="note">{t.crossOS}</p>}
      <label htmlFor="ob-rec-fp-language">{t.language}</label>
      <select id="ob-rec-fp-language" value={form!.language} disabled={!editable} onChange={e=>{const l=view.options.locales.find(x=>x.language===e.target.value);patch({language:e.target.value,...(l?{timezone:l.timezone}:{})});}}>
        {view.options.locales.map(l=><option key={l.language} value={l.language}>{l.language}{l.region?' · '+l.region:''}</option>)}
      </select>
      {caps.timezone&&<><label htmlFor="ob-rec-fp-timezone">{t.timezone}</label><input id="ob-rec-fp-timezone" value={form!.timezone} disabled={!editable} placeholder={locale?.timezone??''} onChange={e=>patch({timezone:e.target.value})}/></>}
      {caps.hardwareConcurrency&&<><label htmlFor="ob-rec-fp-cores">{t.cores}</label><select id="ob-rec-fp-cores" value={form!.cores} disabled={!editable} onChange={e=>patch({cores:e.target.value})}>
        {!caps.screen&&<option value="">{t.coresAuto}</option>}{view.options.cores.map(c=><option key={c} value={String(c)}>{c}</option>)}
      </select></>}
      {caps.brand&&<><label htmlFor="ob-rec-fp-brand">{t.brand}</label><select id="ob-rec-fp-brand" value={form!.brand} disabled={!editable} onChange={e=>patch({brand:e.target.value,brandVersion:''})}>
        <option value="">Chromium</option>{view.options.brands.map(b=><option key={b} value={b}>{b}</option>)}
      </select></>}
      {caps.brandVersion&&form!.brand&&<><label htmlFor="ob-rec-fp-brand-version">{t.brandVersion}</label><input id="ob-rec-fp-brand-version" value={form!.brandVersion} disabled={!editable} placeholder={t.brandVersionAuto} onChange={e=>patch({brandVersion:e.target.value})}/></>}
      {caps.platformVersion&&<><label htmlFor="ob-rec-fp-platform-version">{t.platformVersion}</label><input id="ob-rec-fp-platform-version" value={form!.platformVersion} disabled={!editable} placeholder={t.platformVersionAuto} onChange={e=>patch({platformVersion:e.target.value})}/></>}
      {caps.webrtcPolicy&&<><label htmlFor="ob-rec-fp-webrtc">{t.webrtc}</label><select id="ob-rec-fp-webrtc" value={form!.webrtc} disabled={!editable} onChange={e=>patch({webrtc:e.target.value as 'proxy_only'|'default'})}>
        <option value="proxy_only">{t.webrtcProxy}</option><option value="default">{t.webrtcDefault}</option>
      </select></>}
      {(caps.disableSpoofing??[]).length>0&&<fieldset className="ob-rec-fp-spoof" disabled={!editable}><legend>{t.disableSpoofing}</legend>
        {(caps.disableSpoofing??[]).map(d=><label key={d}><input type="checkbox" checked={form!.disableSpoofing.includes(d)} onChange={e=>patch({disableSpoofing:e.target.checked?[...form!.disableSpoofing,d]:form!.disableSpoofing.filter(v=>v!==d)})}/>{t.spoof[d as keyof typeof t.spoof]??d}</label>)}
      </fieldset>}
      <p className="ob-rec-draft-notice">{t.applied}</p>
      {failureText&&<p role="alert">{failureText}</p>}
      {!safe&&!sending&&<p role="alert">{t.stale}</p>}
      <div className="ob-rec-draft-actions ob-rec-fp-actions">
        <button className="ob-rec-btn ob-rec-icon-btn" type="button" disabled={!editable} title={t.random} aria-label={t.random} onClick={()=>void randomize()}>⟳</button>
        {initial&&<button className="ob-rec-btn" type="button" disabled={!editable} title={t.resetTitle} onClick={()=>void reset()}>{t.reset}</button>}
        <button className="ob-rec-btn" type="button" disabled={sending} onClick={onClose}>{t.cancel}</button>
        <button className="ob-rec-btn ob-rec-primary" type="submit" disabled={!editable||!changed}>{sending?t.saving:t.save}</button>
      </div>
    </form>
  </div></div>;
}
export {supportsFingerprintEditor};
