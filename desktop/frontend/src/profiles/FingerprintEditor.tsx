import {useEffect,useRef,useState,type FormEvent} from 'react';
import type {Profile,ProfileBinding} from './data';
import {SCREEN_PRESETS,classifyFingerprintError,configFromForm,formFromConfig,parseCapabilitiesView,parseFingerprintMutation,sameForm,screenKeyOf,supportsFingerprintEditor,type CapabilitiesView,type FingerprintForm} from './fingerprint';
import type {FingerprintLabels} from './fingerprintLabels';

// Identity editor for one profile. Every value shown comes from the stored
// record; "Random" and "Save" are the only actions that change it. Fields the
// kernel does not support natively are not rendered at all.
export function FingerprintEditor({binding,row,t,safe,busy,onClose,onReconcile,onRowUpdated}:{binding:ProfileBinding;row:Profile;t:FingerprintLabels;safe:boolean;busy:boolean;onClose:()=>void;onReconcile:()=>Promise<void>;onRowUpdated?:(next:Partial<Profile>)=>void}){
  const [view,setView]=useState<CapabilitiesView|null>(null),[loadFailed,setLoadFailed]=useState(false),[proxies,setProxies]=useState<{id:string;name:string}[]>([]),[proxyId,setProxyId]=useState(row.proxyId??'');
  const [revision,setRevision]=useState(row.revision);
  useEffect(()=>{setRevision(row.revision);},[row.revision]);
  useEffect(()=>{setProxyId(row.proxyId??'');},[row.proxyId]);
  const initial=row.fingerprint;
  const [form,setForm]=useState<FingerprintForm|null>(null),[sending,setSending]=useState(false),[failure,setFailure]=useState<ReturnType<typeof classifyFingerprintError>|null>(null);
  const [dupOpen,setDupOpen]=useState(false),[dupName,setDupName]=useState(`${row.name} ${t.duplicateSuffix}`),[keepIdentity,setKeepIdentity]=useState(true),[extraError,setExtraError]=useState<string|null>(null);
  const dialog=useRef<HTMLDivElement>(null),firstField=useRef<HTMLSelectElement>(null);
  const editable=safe&&!busy&&!sending;
  useEffect(()=>{
    let active=true;
    (async()=>{
      try{const [v,list]=await Promise.all([binding.GetKernelFingerprintCapabilities!(row.family),binding.ListPreviewProxies?binding.ListPreviewProxies():Promise.resolve([])]);
      if(active){const parsed=parseCapabilitiesView(v);setView(parsed);setForm(formFromConfig(initial,parsed));setProxies(Array.isArray(list)?list.flatMap(p=>p&&typeof p==='object'&&typeof (p as {id?:unknown}).id==='string'&&typeof (p as {name?:unknown}).name==='string'?[{id:(p as {id:string}).id,name:(p as {name:string}).name}]:[]):[]);}}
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
  const finishMutation=async(response:unknown)=>{
    const result=parseFingerprintMutation(response);
    await onReconcile();
    if(result.durabilityUncertain){
      setFailure('uncertain');
      return;
    }
    onClose();
  };
  const submit=async(e:FormEvent)=>{
    e.preventDefault();if(!editable||!changed||!form)return;
    setSending(true);setFailure(null);
    try{
      await finishMutation(await binding.SetPreviewProfileFingerprint!(row.id,revision,configFromForm(form,initial,view)));
    }catch(err){setFailure(classifyFingerprintError(err));}
    finally{setSending(false);}
  };
  const randomize=async()=>{
    if(!editable)return;
    setSending(true);setFailure(null);
    try{
      await finishMutation(await binding.RandomizePreviewProfileFingerprint!(row.id,revision));
    }catch(err){setFailure(classifyFingerprintError(err));}
    finally{setSending(false);}
  };
  const reset=async()=>{
    if(!editable||!initial)return;
    setSending(true);setFailure(null);
    try{await finishMutation(await binding.SetPreviewProfileFingerprint!(row.id,revision,null));}
    catch(err){setFailure(classifyFingerprintError(err));}
    finally{setSending(false);}
  };
  const changeProxy=async(next:string)=>{
    if(!editable)return;
    setSending(true);setFailure(null);
    try{
      const res=await binding.SetPreviewProfileProxy!(row.id,revision,next);
      const updated=res&&typeof res==='object'?(res as {profile?:{revision?:unknown;proxyId?:unknown}}).profile:undefined;
      if(updated&&typeof updated.revision==='number'&&Number.isSafeInteger(updated.revision)&&updated.revision>=revision){
        setRevision(updated.revision);
        onRowUpdated?.({revision:updated.revision,proxyId:typeof updated.proxyId==='string'?updated.proxyId:next});
      }
      setProxyId(next);
      await onReconcile();
    }catch(err){setFailure(classifyFingerprintError(err));}
    finally{setSending(false);}
  };
  const duplicate=async()=>{
    if(!editable||!binding.DuplicatePreviewProfile||!dupName.trim())return;
    setSending(true);setFailure(null);setExtraError(null);
    try{
      const res=await binding.DuplicatePreviewProfile(row.id,revision,dupName.trim(),keepIdentity) as {durabilityUncertain?:boolean}|undefined;
      await onReconcile();
      if(res?.durabilityUncertain){
        setFailure('uncertain');
        return;
      }
      onClose();return;
    }catch{setExtraError(t.duplicateFailed);}
    finally{setSending(false);}
  };
  const exportConfig=async()=>{
    if(!binding.ExportPreviewProfileConfig||sending)return;
    setSending(true);setExtraError(null);
    try{
      const json=await binding.ExportPreviewProfileConfig(row.id);
      const blob=new Blob([json],{type:'application/json'});
      const url=URL.createObjectURL(blob);
      const a=document.createElement('a');
      a.href=url;a.download=`${row.name.replace(/[^A-Za-z0-9._-]+/g,'_')||'profile'}.openbrowser-profile.json`;
      a.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch{setExtraError(t.exportFailed);}
    finally{setSending(false);}
  };
  const failureText=failure==='stale'?t.stale:failure==='unavailable'?t.unavailable:failure==='uncertain'?t.uncertain:failure?failure.outcome==='unsupported'?t.unsupported+t.field[failure.reason]:t.invalid+t.field[failure.reason]:null;
  const currentScreenKey=screenKeyOf(initial?.screen);
  const customLang=form&&!view.options.locales.some(l=>l.language===form.language)?form.language:null;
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
        {caps.screen&&form&&<div role="row"><span role="rowheader">{t.screen}</span><span role="cell">{form.screenKey||t.derived}</span></div>}
      </div>
      <label htmlFor="ob-rec-fp-platform">{t.platform}</label>
      <select id="ob-rec-fp-platform" ref={firstField} value={form!.platform} disabled={!editable} onChange={e=>patch({platform:e.target.value})}>
        {caps.platforms.map(p=><option key={p} value={p}>{p==='windows'?'Windows':p==='macos'?'macOS':'Linux'}{p===view.hostPlatform?' · '+t.hostTag:''}</option>)}
      </select>
      {!caps.crossOSRendering&&form!.platform!==view.hostPlatform&&<p className="ob-rec-draft-notice" role="note">{t.crossOS}</p>}
      <label htmlFor="ob-rec-fp-language">{t.language}</label>
      <select id="ob-rec-fp-language" value={form!.language} disabled={!editable} onChange={e=>{const l=view.options.locales.find(x=>x.language===e.target.value);patch({language:e.target.value,...(l?{timezone:l.timezone}:{})});}}>
        {customLang&&<option value={customLang}>{customLang}</option>}
        {view.options.locales.map(l=><option key={l.language} value={l.language}>{l.language}{l.region?' · '+l.region:''}</option>)}
      </select>
      {caps.timezone&&<><label htmlFor="ob-rec-fp-timezone">{t.timezone}</label><input id="ob-rec-fp-timezone" value={form!.timezone} disabled={!editable} placeholder={locale?.timezone??''} onChange={e=>patch({timezone:e.target.value})}/></>}
      {caps.hardwareConcurrency&&<><label htmlFor="ob-rec-fp-cores">{t.cores}</label><select id="ob-rec-fp-cores" value={form!.cores} disabled={!editable} onChange={e=>patch({cores:e.target.value})}>
        {!caps.screen&&<option value="">{t.coresAuto}</option>}{view.options.cores.map(c=><option key={c} value={String(c)}>{c}</option>)}
      </select></>}
      {caps.screen&&form&&<><label htmlFor="ob-rec-fp-screen">{t.screen}</label><select id="ob-rec-fp-screen" value={form.screenKey} disabled={!editable} onChange={e=>patch({screenKey:e.target.value})}>
        {currentScreenKey&&!SCREEN_PRESETS.some(s=>screenKeyOf(s)===currentScreenKey)&&<option value={currentScreenKey}>{currentScreenKey}</option>}
        {!initial?.screen&&<option value="">{t.derived}</option>}
        {SCREEN_PRESETS.map(s=>{const k=screenKeyOf(s);return <option key={k} value={k}>{s.width}×{s.height} @{s.devicePixelRatio}</option>;})}
      </select></>}
      {caps.brand&&<><label htmlFor="ob-rec-fp-brand">{t.brand}</label><select id="ob-rec-fp-brand" value={form!.brand} disabled={!editable} onChange={e=>patch({brand:e.target.value,brandVersion:''})}>
        <option value="">Chromium</option>{view.options.brands.map(b=><option key={b} value={b}>{b}</option>)}
      </select></>}
      {caps.brandVersion&&form!.brand&&<><label htmlFor="ob-rec-fp-brand-version">{t.brandVersion}</label><input id="ob-rec-fp-brand-version" value={form!.brandVersion} disabled={!editable} placeholder={t.brandVersionAuto} onChange={e=>patch({brandVersion:e.target.value})}/></>}
      {caps.arbitraryUserAgent&&<>
        <label htmlFor="ob-rec-fp-user-agent">{t.userAgent}</label>
        <input id="ob-rec-fp-user-agent" value={form!.userAgent} disabled={!editable} maxLength={512}
          placeholder={t.userAgentAuto} onChange={e=>patch({userAgent:e.target.value})}/>
      </>}
      {caps.platformVersion&&<><label htmlFor="ob-rec-fp-platform-version">{t.platformVersion}</label><input id="ob-rec-fp-platform-version" value={form!.platformVersion} disabled={!editable} placeholder={t.platformVersionAuto} onChange={e=>patch({platformVersion:e.target.value})}/></>}
      {caps.webrtcPolicy&&<><label htmlFor="ob-rec-fp-webrtc">{t.webrtc}</label><select id="ob-rec-fp-webrtc" value={form!.webrtc} disabled={!editable} onChange={e=>patch({webrtc:e.target.value as 'proxy_only'|'default'})}>
        <option value="proxy_only">{t.webrtcProxy}</option><option value="default">{t.webrtcDefault}</option>
      </select></>}
      {(caps.disableSpoofing??[]).length>0&&<fieldset className="ob-rec-fp-spoof" disabled={!editable}><legend>{t.disableSpoofing}</legend>
        {(caps.disableSpoofing??[]).map(d=><label key={d}><input type="checkbox" checked={form!.disableSpoofing.includes(d)} onChange={e=>patch({disableSpoofing:e.target.checked?[...form!.disableSpoofing,d]:form!.disableSpoofing.filter(v=>v!==d)})}/>{t.spoof[d as keyof typeof t.spoof]??d}</label>)}
      </fieldset>}
      {binding.SetPreviewProfileProxy&&<><label htmlFor="ob-rec-fp-proxy">{t.proxy}</label><select id="ob-rec-fp-proxy" value={proxyId} disabled={!editable||sending} onChange={e=>{void changeProxy(e.target.value);}}>
        <option value="">{t.proxyDirect}</option>{proxyId&&!proxies.some(p=>p.id===proxyId)&&<option value={proxyId} disabled>{t.proxyMissing}</option>}{proxies.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
      </select></>}
      {dupOpen&&binding.DuplicatePreviewProfile&&<fieldset className="ob-rec-fp-spoof" disabled={!editable}><legend>{t.duplicate}</legend>
        <label>{t.duplicateName}<input value={dupName} onChange={e=>setDupName(e.target.value)} maxLength={100}/></label>
        <label className="ob-rec-extension-row"><input type="checkbox" checked={keepIdentity} onChange={e=>setKeepIdentity(e.target.checked)}/><span>{t.keepIdentity}</span></label>
        <button className="ob-rec-btn" type="button" disabled={!editable||!dupName.trim()} onClick={()=>void duplicate()}>{t.duplicateConfirm}</button>
      </fieldset>}
      <p className="ob-rec-draft-notice">{t.applied}</p>
      {failureText&&<p role="alert">{failureText}</p>}
      {extraError&&<p role="alert">{extraError}</p>}
      {!safe&&!sending&&<p role="alert">{t.stale}</p>}
      <div className="ob-rec-draft-actions ob-rec-fp-actions">
        <button className="ob-rec-btn ob-rec-icon-btn" type="button" disabled={!editable} title={t.random} aria-label={t.random} onClick={()=>void randomize()}>⟳</button>
        {binding.DuplicatePreviewProfile&&<button className="ob-rec-btn" type="button" disabled={!editable} onClick={()=>{setDupOpen(x=>!x);setExtraError(null);}}>{t.duplicate}</button>}
        {binding.ExportPreviewProfileConfig&&<button className="ob-rec-btn" type="button" disabled={sending} onClick={()=>void exportConfig()}>{t.exportConfig}</button>}
        {initial&&<button className="ob-rec-btn" type="button" disabled={!editable} title={t.resetTitle} onClick={()=>void reset()}>{t.reset}</button>}
        <button className="ob-rec-btn" type="button" disabled={sending} onClick={onClose}>{t.cancel}</button>
        <button className="ob-rec-btn ob-rec-primary" type="submit" disabled={!editable||!changed}>{sending?t.saving:t.save}</button>
      </div>
    </form>
  </div></div>;
}
export {supportsFingerprintEditor};
