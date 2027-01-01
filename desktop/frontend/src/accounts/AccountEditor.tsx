import {useState,type FormEvent} from 'react';
import {safeDraft,sameDraft,type AccountDraft,type AccountRecord} from './data';
import type {Labels} from './labels';
type Props={prior?:AccountRecord;t:Labels;saving:boolean;notice?:string;onSave:(draft:AccountDraft,addMore:boolean)=>void;onClose:()=>void};
function DisabledField({label,text,tall=false}:{label:string;text:string;tall?:boolean}){return <div className="ob-ac-disabled-group"><span className="ob-ac-field-label">{label}</span><div className={'ob-ac-disabled-field'+(tall?' ob-ac-disabled-tall':'')} aria-disabled="true">{text}</div></div>}
export function AccountEditor({prior,t,saving,notice,onSave,onClose}:Props){
  const [label,setLabel]=useState(prior?.label??''),[platform,setPlatform]=useState(prior?.platform??''),[remark,setRemark]=useState(prior?.remark??''),[invalid,setInvalid]=useState(false);
  const draft=safeDraft({label,platform,remark}),unchanged=!!(draft&&prior&&sameDraft(prior,draft));
  const submitDraft=(addMore:boolean)=>{if(saving||unchanged)return;if(!draft){setInvalid(true);return}onSave(draft,!prior&&addMore)};
  const submit=(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();submitDraft(false)};
  return <section className="ob-account-editor" aria-labelledby="ob-ac-editor-title">
    <header className="ob-ac-editor-header"><button type="button" className="ob-ac-back" aria-label={t.back} disabled={saving} onClick={onClose}>‹</button><h1 id="ob-ac-editor-title">{prior?t.editTitle:t.addTitle}</h1><span>{t.preview}</span></header>
    {!prior&&<div className="ob-ac-tabs" role="tablist" aria-label={t.addTitle}><button type="button" role="tab" aria-selected="true">{t.single}</button><button type="button" role="tab" aria-selected="false" disabled title={t.unavailable}>{t.batch}</button><button type="button" role="tab" aria-selected="false" disabled title={t.unavailable}>{t.import}</button></div>}
    <form className="ob-ac-form" onSubmit={submit} noValidate>
      <div className="ob-ac-fields">
        <p className="ob-ac-scope" role="note">{t.scope}</p>{notice&&<p className="ob-ac-form-notice" role="status">{notice}</p>}
        <DisabledField label={t.recognize} text={t.unavailableField} tall/><hr/>
        <label htmlFor="ob-ac-platform">{t.platform} <span aria-hidden="true">*</span></label><input id="ob-ac-platform" aria-required="true" required maxLength={200} autoComplete="off" spellCheck={false} placeholder={t.platformPlaceholder} disabled={saving} value={platform} onChange={e=>{setPlatform(e.target.value);setInvalid(false)}}/>
        <label htmlFor="ob-ac-label">{t.label} <span aria-hidden="true">*</span></label><input id="ob-ac-label" aria-required="true" required maxLength={200} autoComplete="off" spellCheck={false} placeholder={t.labelPlaceholder} disabled={saving} value={label} onChange={e=>{setLabel(e.target.value);setInvalid(false)}}/>
        <DisabledField label={t.login} text={t.unavailableField}/><DisabledField label={t.password} text={t.unavailableField}/><DisabledField label={t.twoFactor} text={t.unavailableField}/>
        <label htmlFor="ob-ac-remark">{t.remark}</label><textarea id="ob-ac-remark" rows={4} maxLength={4000} autoComplete="off" disabled={saving} value={remark} onChange={e=>{setRemark(e.target.value);setInvalid(false)}}/>
        {invalid&&<p className="ob-ac-form-alert" role="alert">{t.invalid}</p>}
      </div>
      <footer className="ob-ac-editor-footer">{!prior&&<button className="ob-ac-btn" type="button" data-save-more="true" disabled={saving} onClick={()=>submitDraft(true)}>{t.saveMore}</button>}<button className="ob-ac-btn ob-ac-primary" type="submit" disabled={saving||unchanged}>{saving?t.saving:t.save}</button></footer>
    </form>
  </section>;
}
