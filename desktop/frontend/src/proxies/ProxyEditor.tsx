import {useMemo,useState,type FormEvent} from 'react';
import {hostKind,normalizeDraft,protocols,sameDraft,type ProxyDraft,type ProxyRecord} from './data';
import type {Labels} from './labels';
type Props={prior?:ProxyRecord;t:Labels;saving:boolean;onSave:(draft:ProxyDraft)=>void;onClose:()=>void};
export function ProxyEditor({prior,t,saving,onSave,onClose}:Props){
  const [name,setName]=useState(prior?.name??''),[protocol,setProtocol]=useState(prior?.protocol??'http'),[host,setHost]=useState(prior?.host??''),[port,setPort]=useState(prior?String(prior.port):''),[remark,setRemark]=useState(prior?.remark??'');
  const [noteOpen,setNoteOpen]=useState(!!prior?.remark),[invalid,setInvalid]=useState(false);
  const draft=useMemo(()=>normalizeDraft({name,protocol,host,port,remark}),[name,protocol,host,port,remark]);
  const kind=hostKind(host),endpointLocked=saving||prior?.authenticated===true;
  const submit=(e:FormEvent)=>{
    e.preventDefault();if(saving)return;
    if(!draft){setInvalid(true);return;}
    if(prior&&sameDraft(prior,draft))return;
    onSave(draft);
  };
  const markChanged=()=>setInvalid(false);
  return <section className="ob-proxy-editor" aria-labelledby="ob-proxy-edit-title">
    <header className="ob-proxy-editor-header"><button type="button" className="ob-proxy-back" aria-label={t.back} disabled={saving} onClick={onClose}>‹</button><h1 id="ob-proxy-edit-title">{prior?t.editTitle:t.addTitle}</h1></header>
    <div className="ob-proxy-tabs" role="tablist"><button type="button" role="tab" aria-selected="true">{t.single}</button><button type="button" role="tab" aria-selected="false" disabled title={t.unavailable}>{t.batch}</button></div>
    <form className="ob-proxy-edit-form" onSubmit={submit} noValidate>
      <div className="ob-proxy-edit-body">
        <p className="ob-proxy-scope" role="note">{t.scope}</p>
        <label htmlFor="ob-proxy-recognition">{t.recognition}</label><textarea id="ob-proxy-recognition" disabled placeholder={t.unavailable} rows={3}/>
        <hr/>
        <label>{t.type}</label><div className="ob-proxy-types"><span className={kind==='ipv4'?'selected':''}>◯ IPv4</span><span className={kind==='ipv6'?'selected':''}>◯ IPv6</span><span className={kind==='host'?'selected':''}>◯ {t.hostname}</span></div>
        <label htmlFor="ob-proxy-name">{t.name}</label><input id="ob-proxy-name" value={name} onChange={e=>{setName(e.target.value);markChanged()}} disabled={saving} required maxLength={240} autoComplete="off"/>
        <label>{t.info}</label>
        <div className="ob-proxy-endpoint">
          <select aria-label={t.protocol} value={protocol} onChange={e=>{setProtocol(e.target.value as typeof protocol);markChanged()}} disabled={endpointLocked}>{protocols.map(p=><option key={p} value={p}>{p.toUpperCase()}</option>)}</select>
          <input id="ob-proxy-host" aria-label={t.host} value={host} placeholder={t.host} disabled={endpointLocked} spellCheck={false} autoComplete="off" maxLength={255} onChange={e=>{setHost(e.target.value);markChanged()}} required/>
          <span aria-hidden="true">:</span><input id="ob-proxy-port" aria-label={t.port} value={port} placeholder={t.port} inputMode="numeric" maxLength={5} disabled={endpointLocked} autoComplete="off" onChange={e=>{setPort(e.target.value);markChanged()}} required/>
        </div>
        {prior?.authenticated&&<p className="ob-proxy-scope" role="note">{t.authNotice}</p>}
        <label htmlFor="ob-proxy-user">{t.username}</label><input id="ob-proxy-user" disabled placeholder={t.unavailable} autoComplete="off"/>
        <label htmlFor="ob-proxy-pass">{t.password}</label><input id="ob-proxy-pass" disabled type="password" placeholder={t.unavailable} autoComplete="off"/>
        <label htmlFor="ob-proxy-url">{t.refreshURL}</label><input id="ob-proxy-url" disabled placeholder={t.unavailable}/>
        <hr/>
        <label htmlFor="ob-proxy-detect">{t.detect}</label><div className="ob-proxy-detect"><select id="ob-proxy-detect" disabled><option>{t.unavailable}</option></select><button className="ob-proxy-btn" type="button" disabled>{t.test}</button></div>
        {noteOpen&&<><label htmlFor="ob-proxy-remark">{t.notes}</label><textarea id="ob-proxy-remark" disabled={saving} rows={3} value={remark} maxLength={1000} onChange={e=>{setRemark(e.target.value);markChanged()}}/></>}
        {invalid&&<p role="alert" className="ob-proxy-alert">{t.invalid}</p>}
      </div>
      <footer className="ob-proxy-editor-footer"><button className="ob-proxy-btn" type="button" aria-expanded={noteOpen} disabled={saving} onClick={()=>setNoteOpen(x=>!x)}>{t.notes}</button><button className="ob-proxy-btn ob-proxy-primary" type="submit" disabled={saving||!!(draft&&prior&&sameDraft(prior,draft))}>{saving?t.saving:t.save}</button></footer>
    </form>
  </section>;
}
