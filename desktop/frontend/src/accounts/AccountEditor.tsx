import {useState,type FormEvent} from 'react';
import {safeDraft,sameDraft,type AccountDraft,type AccountRecord} from './data';
import type {Labels} from './labels';
type Props={
  prior?:AccountRecord;
  t:Labels;
  locale?:string;
  saving:boolean;
  notice?:string;
  onSave:(draft:AccountDraft,addMore:boolean)=>void;
  onBatchSave?:(drafts:AccountDraft[])=>void;
  onClose:()=>void;
};
function DisabledField({label,text,tall=false}:{label:string;text:string;tall?:boolean}){return <div className="ob-ac-disabled-group"><span className="ob-ac-field-label">{label}</span><div className={'ob-ac-disabled-field'+(tall?' ob-ac-disabled-tall':'')} aria-disabled="true">{text}</div></div>}
function parseAccountBatch(raw:string,mode:'batch'|'import'):{drafts:AccountDraft[];error?:string}{
  const trimmed=raw.trim();
  if(!trimmed)return {drafts:[],error:'empty'};
  if(mode==='import'&&trimmed.startsWith('[')){
    try{
      const arr=JSON.parse(trimmed);
      if(!Array.isArray(arr))return {drafts:[],error:'invalid JSON'};
      const out:AccountDraft[]=[];
      for(const item of arr){
        const d=safeDraft({platform:String(item?.platform??''),label:String(item?.label??''),remark:String(item?.remark??'')});
        if(!d)return {drafts:[],error:'invalid entry'};
        out.push(d);
      }
      return {drafts:out};
    }catch{return {drafts:[],error:'invalid JSON'};}
  }
  const lines=trimmed.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  const out:AccountDraft[]=[];
  for(const ln of lines){
    if(mode==='import'&&/^platform\s*,\s*label/i.test(ln))continue;
    const sep=ln.includes('|')?'|':',';
    const parts=ln.split(sep).map(s=>s.trim().replace(/^"|"$/g,''));
    if(parts.length<2)return {drafts:[],error:ln};
    const d=safeDraft({platform:parts[0]??'',label:parts[1]??'',remark:parts.slice(2).join(sep)});
    if(!d)return {drafts:[],error:ln};
    out.push(d);
  }
  return {drafts:out};
}
export function AccountEditor({prior,t,locale,saving,notice,onSave,onBatchSave,onClose}:Props){
  const isEn=locale==='en';
  const [tab,setTab]=useState<'single'|'batch'|'import'>('single');
  const [label,setLabel]=useState(prior?.label??''),[platform,setPlatform]=useState(prior?.platform??''),[remark,setRemark]=useState(prior?.remark??''),[invalid,setInvalid]=useState(false);
  const [bulkText,setBulkText]=useState(''),[bulkError,setBulkError]=useState('');
  const draft=safeDraft({label,platform,remark}),unchanged=!!(draft&&prior&&sameDraft(prior,draft));
  const submitDraft=(addMore:boolean)=>{
    if(saving)return;
    if(tab!=='single'&&onBatchSave){
      const parsed=parseAccountBatch(bulkText,tab);
      if(parsed.error||!parsed.drafts.length){setBulkError(t.invalid);return;}
      setBulkError('');
      onBatchSave(parsed.drafts);
      return;
    }
    if(unchanged)return;
    if(!draft){setInvalid(true);return}
    onSave(draft,!prior&&addMore);
  };
  const submit=(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();submitDraft(false)};
  return <section className="ob-account-editor" aria-labelledby="ob-ac-editor-title">
    <header className="ob-ac-editor-header"><button type="button" className="ob-ac-back" aria-label={t.back} disabled={saving} onClick={onClose}>‹</button><h1 id="ob-ac-editor-title">{prior?t.editTitle:t.addTitle}</h1><span>{t.preview}</span></header>
    {!prior&&<div className="ob-ac-tabs" role="tablist" aria-label={t.addTitle}>
      <button type="button" role="tab" aria-selected={tab==='single'} onClick={()=>setTab('single')}>{t.single}</button>
      <button type="button" role="tab" aria-selected={tab==='batch'} disabled={!onBatchSave} title={onBatchSave?t.batch:t.unavailable} onClick={()=>setTab('batch')}>{t.batch}</button>
      <button type="button" role="tab" aria-selected={tab==='import'} disabled={!onBatchSave} title={onBatchSave?t.import:t.unavailable} onClick={()=>setTab('import')}>{t.import}</button>
    </div>}
    <form className="ob-ac-form" onSubmit={submit} noValidate>
      {tab==='single'?(
        <div className="ob-ac-fields">
          <p className="ob-ac-scope" role="note">{t.scope}</p>{notice&&<p className="ob-ac-form-notice" role="status">{notice}</p>}
          <DisabledField label={t.recognize} text={t.unavailableField} tall/><hr/>
          <label htmlFor="ob-ac-platform">{t.platform} <span aria-hidden="true">*</span></label><input id="ob-ac-platform" aria-required="true" required maxLength={200} autoComplete="off" spellCheck={false} placeholder={t.platformPlaceholder} disabled={saving} value={platform} onChange={e=>{setPlatform(e.target.value);setInvalid(false)}}/>
          <label htmlFor="ob-ac-label">{t.label} <span aria-hidden="true">*</span></label><input id="ob-ac-label" aria-required="true" required maxLength={200} autoComplete="off" spellCheck={false} placeholder={t.labelPlaceholder} disabled={saving} value={label} onChange={e=>{setLabel(e.target.value);setInvalid(false)}}/>
          <DisabledField label={t.login} text={t.unavailableField}/><DisabledField label={t.password} text={t.unavailableField}/><DisabledField label={t.twoFactor} text={t.unavailableField}/>
          <label htmlFor="ob-ac-remark">{t.remark}</label><textarea id="ob-ac-remark" rows={4} maxLength={4000} autoComplete="off" disabled={saving} value={remark} onChange={e=>{setRemark(e.target.value);setInvalid(false)}}/>
          {invalid&&<p className="ob-ac-form-alert" role="alert">{t.invalid}</p>}
        </div>
      ):(
        <div className="ob-ac-fields">
          <p className="ob-ac-scope" role="note">{tab==='batch'?(isEn?'One entry per line: platform|label|remark (display metadata only, no passwords or emails).':'每行一条：平台|标签|备注（仅本地元数据，请勿填入密码或邮箱）。'):(isEn?'Paste JSON array [{platform,label,remark}] or CSV lines.':'粘贴 JSON 数组 [{platform,label,remark}] 或 CSV 文本。')}</p>
          <textarea aria-label={tab==='batch'?t.batch:t.import} rows={10} value={bulkText} onChange={e=>{setBulkText(e.target.value);setBulkError('');}} placeholder={tab==='batch'?'ShopA|Store-01|Primary label':'[{"platform":"ShopA","label":"Store-01","remark":""}]'}/>
          {bulkError&&<p className="ob-ac-form-alert" role="alert">{bulkError}</p>}
        </div>
      )}
      <footer className="ob-ac-editor-footer">{!prior&&tab==='single'&&<button className="ob-ac-btn" type="button" data-save-more="true" disabled={saving} onClick={()=>submitDraft(true)}>{t.saveMore}</button>}<button className="ob-ac-btn ob-ac-primary" type="submit" disabled={saving||(tab==='single'&&unchanged)}>{saving?t.saving:t.save}</button></footer>
    </form>
  </section>;
}
