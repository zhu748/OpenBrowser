import {useLayoutEffect,useRef,useState} from 'react';
import type {InstalledKernel,KernelBinding} from './kernelInstall';
import {capabilityStrings,parseKernelCapabilities,type KernelCapabilities} from './kernelCapabilities';
import {referenceStrings,parseKernelReferences,type ReferenceReport} from './kernelReferences';
import type {Strings} from './strings';
type Result={key:string;rows:InstalledKernel[];binding:KernelBinding;report?:KernelCapabilities;references?:ReferenceReport;failed?:boolean;waiting?:'capability'|'references'};
export function KernelCapabilitiesPanel({binding,rows,available,t}:{binding?:KernelBinding;rows:InstalledKernel[];available:boolean;t:Strings}){
  const l=capabilityStrings(t), refs=referenceStrings(t);
  const [selection,setSelection]=useState('');
  const [result,setResult]=useState<Result>();
  const request=useRef(false);
  const generation=useRef(0);
  const current=rows.find(r=>r.key===selection&&r.state==='verified'&&r.kernel);
  // Invalidate stale observations during commit, before the next enabled
  // click. No delayed passive reset can erase that click's pending state.
  useLayoutEffect(()=>{
    ++generation.current;request.current=false;setResult(undefined);
    return()=>{++generation.current;request.current=false};
  },[available,selection,rows,binding]);
  const review=async(kind:'capability'|'references')=>{
    if(!available||!current?.kernel||!binding||request.current)return;
    if(kind==='capability'&&!binding.GetPreviewKernelCapabilities||kind==='references'&&!binding.GetPreviewKernelReferences)return;
    request.current=true;const serial=++generation.current;
    const identity={key:current.key,rows,binding};
    setResult({...identity,waiting:kind});
    try {
      if(kind==='capability'&&binding.GetPreviewKernelCapabilities){
        const report=parseKernelCapabilities(await binding.GetPreviewKernelCapabilities(current.kernel,current.sha256),current);
        if(serial===generation.current)setResult({...identity,report});
      }else if(kind==='references'&&binding.GetPreviewKernelReferences){
        const references=parseKernelReferences(await binding.GetPreviewKernelReferences(current.kernel,current.tag,current.sha256),current);
        if(serial===generation.current)setResult({...identity,references});
      }
    }catch{if(serial===generation.current)setResult(kind==='references'?{...identity,references:{status:'unavailable'}}:{...identity,failed:true})}
    finally{if(serial===generation.current)request.current=false}
  };
  const shown=available&&result?.rows===rows&&result.key===current?.key&&result.binding===binding?result:undefined;
  const checking=!!shown?.waiting;
  if((!binding?.GetPreviewKernelCapabilities&&!binding?.GetPreviewKernelReferences)||!rows.some(r=>r.state==='verified'&&r.kernel))return null;
  return <div className="km-capability-panel">
    <div className="km-field-row"><div className="km-field km-field-version">
      <label className="km-field-label" htmlFor="km-capability-generation">{binding.GetPreviewKernelCapabilities?l.review:refs.button}</label>
      <select className="km-select" id="km-capability-generation" value={current?.key??''} disabled={!available||checking} onChange={e=>setSelection(e.target.value)}>
        <option value="">{t.select}</option>{rows.filter(r=>r.state==='verified'&&r.kernel).map(r=><option key={r.key} value={r.key}>{r.kernel==='fingerprint-chromium'?'Chromium':'Camoucat'} {r.tag} · {r.sha256.slice(0,12)}</option>)}
      </select>
    </div>{binding.GetPreviewKernelCapabilities&&<button className="km-btn km-btn-secondary km-btn-sm" disabled={!available||!current||checking} onClick={()=>void review('capability')}>{l.review}</button>}</div>
    {binding.GetPreviewKernelReferences&&<button type="button" className="km-btn km-btn-secondary km-btn-sm" disabled={!available||!current||checking} onClick={()=>void review('references')}>{refs.button}</button>}
    {checking&&<p role="status">{shown?.waiting==='references'?refs.checking:l.checking}</p>}{shown?.failed&&<p className="km-inline-alert" role="alert">{l.failed}</p>}
    {shown?.references&&<div className="km-reference-report km-card-desc" role="status">{shown.references.status==='ready'?<>
      <p>{refs.active}: {shown.references.active} · {refs.archived}: {shown.references.archived}</p><p>{refs.scope}</p>
    </>:<p>{refs[shown.references.status]}</p>}</div>}
    {shown?.report&&<div role="status"><strong>{shown.report.reviewed?l.reviewed:l.notReviewed}</strong><p>{shown.report.platform} · SHA-256: {shown.report.treeSHA256.slice(0,12)}…</p>
      <ul>{([['managedProfileDirectory',l.profile],['uiLanguage',l.language],['uiTheme',l.theme]] as const).map(([key,name])=><li key={key}>{name}: {shown.report![key]==='native-profile-lifecycle'?l.observed:l.disabled} ({l[shown.report![key]]})</li>)}</ul>{shown.report.managedProfileDirectory==='native-restart-integrity-rejected'&&<p className="km-inline-alert" data-kernel-restart-risk="historical">{l.restartRisk}</p>}<p>{l.note}</p></div>}
  </div>
}
