import {useEffect,useMemo,useState,type ChangeEvent,type FormEvent} from 'react';
import {parseInventory,type InstalledKernel} from '../kernelInstall';
import type {Group,ProfileBinding} from './data';
import type {FingerprintLabels} from './fingerprintLabels';

type ImportResultView={
  durabilityUncertain?:boolean;
  warnings?:string[];
  unsupportedFields?:string[];
};

const kernelFamily=(k:InstalledKernel):'chromium'|'firefox'|null=>k.kernel==='fingerprint-chromium'?'chromium':k.kernel==='camoucat'?'firefox':null;

function detectFamily(raw:string):'chromium'|'firefox'|null{
  try{
    const doc=JSON.parse(raw) as {profile?:{family?:unknown}};
    return doc?.profile?.family==='chromium'||doc?.profile?.family==='firefox'?doc.profile.family:null;
  }catch{return null;}
}

export function ProfileConfigImportDialog({binding,groups,initialGroupId,t,safe,busy,onClose,onDone}:{binding:ProfileBinding;groups:Group[];initialGroupId:string;t:FingerprintLabels;safe:boolean;busy:boolean;onClose:()=>void;onDone:()=>Promise<void>}){
  const [rawJSON,setRawJSON]=useState('');
  const [name,setName]=useState('');
  const [groupId,setGroupId]=useState(initialGroupId);
  const [installed,setInstalled]=useState<InstalledKernel[]|null>(null);
  const [digest,setDigest]=useState('');
  const [sending,setSending]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const [result,setResult]=useState<ImportResultView|null>(null);

  useEffect(()=>{
    let active=true;
    (async()=>{
      try{
        const rows=parseInventory(await binding.ListInstalledKernels!()).filter(r=>r.state==='verified'&&r.sha256&&r.tag&&r.kernel);
        if(active)setInstalled(rows);
      }catch{if(active)setInstalled([]);}
    })();
    return()=>{active=false;};
  },[binding]);

  const wantedFamily=useMemo(()=>detectFamily(rawJSON),[rawJSON]);
  const candidates=useMemo(()=>(installed??[]).filter(r=>!wantedFamily||kernelFamily(r)===wantedFamily),[installed,wantedFamily]);

  useEffect(()=>{
    if(digest&&candidates.some(c=>c.sha256===digest))return;
    setDigest(candidates[0]?.sha256??'');
  },[candidates,digest]);

  const onFile=(e:ChangeEvent<HTMLInputElement>)=>{
    const file=e.target.files?.[0];
    if(!file)return;
    if(file.size>256*1024){setError(t.importInvalid);return;}
    const reader=new FileReader();
    reader.onload=()=>{setRawJSON(typeof reader.result==='string'?reader.result:'');setError(null);setResult(null);};
    reader.onerror=()=>setError(t.importInvalid);
    reader.readAsText(file);
  };

  const submit=async(e:FormEvent)=>{
    e.preventDefault();
    if(!safe||busy||sending||!binding.ImportPreviewProfileConfig||!rawJSON.trim()||!digest)return;
    setSending(true);setError(null);setResult(null);
    try{
      const r=await binding.ImportPreviewProfileConfig(rawJSON,name.trim(),groupId,digest) as ImportResultView;
      await onDone();
      if(r?.durabilityUncertain||(r?.warnings?.length??0)>0||(r?.unsupportedFields?.length??0)>0){
        setResult(r);
      }else{
        onClose();
      }
    }catch{setError(t.importInvalid);}
    finally{setSending(false);}
  };

  const editable=safe&&!busy&&!sending;
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-fingerprint-dialog" role="dialog" aria-modal="true" aria-labelledby="ob-rec-import-title" onKeyDown={e=>{if(e.key==='Escape'&&!sending){e.preventDefault();onClose();}}}>
    <h2 id="ob-rec-import-title">{t.importConfig}</h2>
    <p className="ob-rec-draft-notice">{t.importScope}</p>
    <form onSubmit={e=>void submit(e)} noValidate>
      <label htmlFor="ob-rec-import-file">{t.importFile}</label>
      <input id="ob-rec-import-file" type="file" accept=".json,application/json" disabled={!editable} onChange={onFile}/>
      <label htmlFor="ob-rec-import-json">{t.importJson}</label>
      <textarea id="ob-rec-import-json" rows={6} value={rawJSON} disabled={!editable} onChange={e=>{setRawJSON(e.target.value);setError(null);setResult(null);}}/>
      <label htmlFor="ob-rec-import-name">{t.importName}</label>
      <input id="ob-rec-import-name" value={name} maxLength={100} disabled={!editable} onChange={e=>setName(e.target.value)}/>
      <label htmlFor="ob-rec-import-group">{t.importGroup}</label>
      <select id="ob-rec-import-group" value={groupId} disabled={!editable} onChange={e=>setGroupId(e.target.value)}>
        <option value="">—</option>
        {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select>
      <label htmlFor="ob-rec-import-kernel">{t.importKernel}</label>
      <select id="ob-rec-import-kernel" value={digest} disabled={!editable||!candidates.length} onChange={e=>setDigest(e.target.value)}>
        {candidates.map(c=><option key={c.sha256} value={c.sha256!}>{c.kernel==='fingerprint-chromium'?'Fingerprint Chromium':'Camoucat'} {c.tag}</option>)}
      </select>
      {error&&<p role="alert">{error}</p>}
      {result&&<div role="status">
        <p>{result.durabilityUncertain?t.uncertain:t.importDone}</p>
        {!!result.unsupportedFields?.length&&<p>{t.importUnsupported} {result.unsupportedFields.join(', ')}</p>}
        {!!result.warnings?.length&&<p>{t.importWarnings} {result.warnings.map(w=>(t.importWarningMap as Record<string,string>)[w]??w).join(', ')}</p>}
      </div>}
      <div className="ob-rec-draft-actions">
        <button className="ob-rec-btn" type="button" disabled={sending} onClick={onClose}>{t.cancel}</button>
        {!result&&<button className="ob-rec-btn ob-rec-primary" type="submit" disabled={!editable||!rawJSON.trim()||!digest}>{sending?t.saving:t.importSubmit}</button>}
      </div>
    </form>
  </div></div>;
}
