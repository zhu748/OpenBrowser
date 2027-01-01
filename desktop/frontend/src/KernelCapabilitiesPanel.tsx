import {useEffect,useRef,useState} from 'react';
import type {InstalledKernel,KernelBinding} from './kernelInstall';
import {capabilityStrings,parseKernelCapabilities,type KernelCapabilities} from './kernelCapabilities';
import type {Strings} from './strings';
type Result={key:string;rows:InstalledKernel[];report?:KernelCapabilities;failed?:boolean};
export function KernelCapabilitiesPanel({binding,rows,available,t}:{binding?:KernelBinding;rows:InstalledKernel[];available:boolean;t:Strings}){
  const l=capabilityStrings(t);
  const [selection,setSelection]=useState('');
  const [checking,setChecking]=useState(false);
  const [result,setResult]=useState<Result>();
  const request=useRef(false);
  const generation=useRef(0);
  const current=rows.find(r=>r.key===selection&&r.state==='verified'&&r.kernel);
  // A refresh, failed inventory, active installation or changed selection
  // invalidates an earlier observation. An in-flight call never auto-retries.
  useEffect(()=>{generation.current++;setResult(undefined)},[available,selection,rows]);
  const review=async()=>{
    if(!available||!current?.kernel||!binding?.GetPreviewKernelCapabilities||request.current)return;
    request.current=true;setChecking(true);setResult(undefined);const serial=++generation.current;
    try {
      const value=await binding.GetPreviewKernelCapabilities(current.kernel,current.sha256);
      const report=parseKernelCapabilities(value,current);
      if(serial===generation.current)setResult({key:current.key,rows,report});
    }catch{if(serial===generation.current)setResult({key:current.key,rows,failed:true})}
    finally{request.current=false;setChecking(false)}
  };
  const shown=available&&result?.rows===rows&&result.key===current?.key?result:undefined;
  if(!binding?.GetPreviewKernelCapabilities||!rows.some(r=>r.state==='verified'&&r.kernel))return null;
  return <div className="km-capability-panel">
    <div className="km-field-row"><div className="km-field km-field-version">
      <label className="km-field-label" htmlFor="km-capability-generation">{l.review}</label>
      <select className="km-select" id="km-capability-generation" value={current?.key??''} disabled={!available||checking} onChange={e=>setSelection(e.target.value)}>
        <option value="">{t.select}</option>{rows.filter(r=>r.state==='verified'&&r.kernel).map(r=><option key={r.key} value={r.key}>{r.kernel==='fingerprint-chromium'?'Chromium':'Camoucat'} {r.tag} · {r.sha256.slice(0,12)}</option>)}
      </select>
    </div><button className="km-btn km-btn-secondary km-btn-sm" disabled={!available||!current||checking} onClick={()=>void review()}>{l.review}</button></div>
    {checking&&<p role="status">{l.checking}</p>}{shown?.failed&&<p className="km-inline-alert" role="alert">{l.failed}</p>}
    {shown?.report&&<div role="status"><strong>{shown.report.reviewed?l.reviewed:l.notReviewed}</strong><p>{shown.report.platform} · SHA-256: {shown.report.treeSHA256.slice(0,12)}…</p>
      <ul>{([['managedProfileDirectory',l.profile],['uiLanguage',l.language],['uiTheme',l.theme]] as const).map(([key,name])=><li key={key}>{name}: {shown.report![key]==='native-profile-lifecycle'?l.observed:l.disabled} ({l[shown.report![key]]})</li>)}</ul><p>{l.note}</p></div>}
  </div>
}
