import {useMemo,useState,type FormEvent} from 'react';
import {hostKind,normalizeDraft,protocols,sameDraft,type Protocol,type ProxyDraft,type ProxyRecord} from './data';
import type {Labels} from './labels';

type Props={
  prior?:ProxyRecord;
  t:Labels;
  locale?:string;
  saving:boolean;
  onSave:(draft:ProxyDraft)=>void;
  onBatchSave?:(drafts:ProxyDraft[])=>void;
  onDetect?:()=>Promise<string>;
  onClose:()=>void;
};

function parseProxyLine(raw:string):{draft?:ProxyDraft;strippedCreds?:boolean}{
  const line=raw.trim();
  if(!line)return {};
  if(line.includes('|')){
    const parts=line.split('|').map(s=>s.trim());
    if(parts.length>=4){
      const d=normalizeDraft({name:parts[0]??'',protocol:parts[1]??'http',host:parts[2]??'',port:parts[3]??'',remark:parts[4]??''});
      return {draft:d};
    }
  }
  let strippedCreds=false;
  let rest=line;
  let protocol:Protocol='http';
  const schemeMatch=/^(https?|socks4|socks5):\/\/(.+)$/i.exec(rest);
  if(schemeMatch){
    protocol=schemeMatch[1]!.toLowerCase() as Protocol;
    rest=schemeMatch[2]!;
  }
  const at=rest.lastIndexOf('@');
  if(at>=0){
    strippedCreds=true;
    rest=rest.slice(at+1);
  }
  const slash=rest.indexOf('/');
  if(slash>=0)rest=rest.slice(0,slash);
  let host='',port='';
  if(rest.startsWith('[')){
    const close=rest.indexOf(']');
    if(close>1&&rest[close+1]===':'){host=rest.slice(0,close+1);port=rest.slice(close+2);}
  }else{
    const parts=rest.split(':');
    if(parts.length>=2){
      host=parts[0]!;
      port=parts[1]!;
      if(parts.length>=4)strippedCreds=true;
    }
  }
  const name=`${protocol.toUpperCase()} ${host}:${port}`;
  return {draft:normalizeDraft({name,protocol,host,port,remark:''}),strippedCreds};
}

export function ProxyEditor({prior,t,locale,saving,onSave,onBatchSave,onDetect,onClose}:Props){
  const isEn=locale==='en';
  const [tab,setTab]=useState<'single'|'batch'>('single');
  const [name,setName]=useState(prior?.name??''),[protocol,setProtocol]=useState<Protocol>(prior?.protocol??'http'),[host,setHost]=useState(prior?.host??''),[port,setPort]=useState(prior?String(prior.port):''),[remark,setRemark]=useState(prior?.remark??'');
  const [recognition,setRecognition]=useState(''),[recogNote,setRecogNote]=useState('');
  const [batchText,setBatchText]=useState(''),[batchError,setBatchError]=useState('');
  const [detectResult,setDetectResult]=useState(''),[detecting,setDetecting]=useState(false);
  const [noteOpen,setNoteOpen]=useState(!!prior?.remark),[invalid,setInvalid]=useState(false);
  const draft=useMemo(()=>normalizeDraft({name,protocol,host,port,remark}),[name,protocol,host,port,remark]);
  const kind=hostKind(host),endpointLocked=saving||prior?.authenticated===true;
  const submit=(e:FormEvent)=>{
    e.preventDefault();if(saving)return;
    if(tab==='batch'&&onBatchSave){
      const lines=batchText.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
      const parsed:ProxyDraft[]=[];
      for(const ln of lines){
        const r=parseProxyLine(ln);
        if(!r.draft){setBatchError(isEn?`Invalid line: ${ln}`:`无法解析行：${ln}`);return;}
        parsed.push(r.draft);
      }
      if(!parsed.length){setBatchError(t.invalid);return;}
      setBatchError('');
      onBatchSave(parsed);
      return;
    }
    if(!draft){setInvalid(true);return;}
    if(prior&&sameDraft(prior,draft))return;
    onSave(draft);
  };
  const applyRecognition=(raw:string)=>{
    setRecognition(raw);
    const r=parseProxyLine(raw);
    if(r.draft){
      setProtocol(r.draft.protocol);setHost(r.draft.host);setPort(String(r.draft.port));
      if(!name.trim())setName(r.draft.name);
      setInvalid(false);
      setRecogNote(r.strippedCreds?(isEn?'Parsed endpoint (credentials stripped — preview stores metadata only).':'已识别代理地址（预览模式仅保存元数据，凭据未写入）。'):(isEn?'Parsed endpoint.':'已自动填充代理协议与地址。'));
    }else if(raw.trim()){
      setRecogNote(isEn?'Unrecognized format. Use protocol://host:port or host:port.':'格式未识别，请使用 protocol://host:port 或 host:port。');
    }else setRecogNote('');
  };
  const runDetect=async()=>{
    if(!onDetect||detecting)return;
    setDetecting(true);setDetectResult('');
    try{setDetectResult(await onDetect());}
    catch{setDetectResult(t.checkFail(''));}
    finally{setDetecting(false);}
  };
  const markChanged=()=>setInvalid(false);
  return <section className="ob-proxy-editor" aria-labelledby="ob-proxy-edit-title">
    <header className="ob-proxy-editor-header"><button type="button" className="ob-proxy-back" aria-label={t.back} disabled={saving} onClick={onClose}>‹</button><h1 id="ob-proxy-edit-title">{prior?t.editTitle:t.addTitle}</h1></header>
    <div className="ob-proxy-tabs" role="tablist">
      <button type="button" role="tab" aria-selected={tab==='single'} onClick={()=>setTab('single')}>{t.single}</button>
      <button type="button" role="tab" aria-selected={tab==='batch'} disabled={!onBatchSave||!!prior} title={onBatchSave&&!prior?t.batch:t.unavailable} onClick={()=>setTab('batch')}>{t.batch}</button>
    </div>
    <form className="ob-proxy-edit-form" onSubmit={submit} noValidate>
      {tab==='batch'?(
        <div className="ob-proxy-edit-body">
          <p className="ob-proxy-scope" role="note">{isEn?'One proxy per line: protocol://host:port, host:port, or name|protocol|host|port|remark.':'每行一个代理，支持 protocol://host:port、host:port 或 name|protocol|host|port|remark。'}</p>
          <textarea aria-label={t.batch} rows={8} value={batchText} onChange={e=>{setBatchText(e.target.value);setBatchError('');}} placeholder={'socks5://127.0.0.1:1080\nHTTP Proxy|http|127.0.0.1|8080|local'}/>
          {batchError&&<p role="alert" className="ob-proxy-alert">{batchError}</p>}
        </div>
      ):(
        <div className="ob-proxy-edit-body">
          <p className="ob-proxy-scope" role="note">{t.scope}</p>
          <label htmlFor="ob-proxy-recognition">{t.recognition}</label>
          <textarea id="ob-proxy-recognition" disabled={endpointLocked} placeholder="socks5://127.0.0.1:1080" rows={2} value={recognition} onChange={e=>applyRecognition(e.target.value)}/>
          {recogNote&&<small className="ob-proxy-address" role="status">{recogNote}</small>}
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
          <label htmlFor="ob-proxy-detect">{t.detect}</label>
          <div className="ob-proxy-detect">
            <select id="ob-proxy-detect" disabled={!onDetect}><option>{onDetect?'gstatic.com/generate_204':t.unavailable}</option></select>
            <button className="ob-proxy-btn" type="button" disabled={!onDetect||detecting||saving} onClick={()=>void runDetect()}>{detecting?t.checking:t.test}</button>
          </div>
          {detectResult&&<small className="ob-proxy-address" role="status">{detectResult}</small>}
          {noteOpen&&<><label htmlFor="ob-proxy-remark">{t.notes}</label><textarea id="ob-proxy-remark" disabled={saving} rows={3} value={remark} maxLength={1000} onChange={e=>{setRemark(e.target.value);markChanged()}}/></>}
          {invalid&&<p role="alert" className="ob-proxy-alert">{t.invalid}</p>}
        </div>
      )}
      <footer className="ob-proxy-editor-footer">
        {tab==='single'&&<button className="ob-proxy-btn" type="button" aria-expanded={noteOpen} disabled={saving} onClick={()=>setNoteOpen(x=>!x)}>{t.notes}</button>}
        <button className="ob-proxy-btn ob-proxy-primary" type="submit" disabled={saving||(tab==='single'&&!!(draft&&prior&&sameDraft(prior,draft)))}>{saving?t.saving:t.save}</button>
      </footer>
    </form>
  </section>;
}
