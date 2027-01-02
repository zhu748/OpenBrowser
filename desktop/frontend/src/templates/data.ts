// Strict native DTO projection for inert local browser-configuration
// references. No arbitrary preference keys, URLs, paths or executable plans.
export type Family='chromium'|'firefox';
export type Preferences={schema:1;uiLanguage:'unchanged';uiTheme:'unchanged'};
export type GenerationRef={family:Family;version:string;kernelDigest:string};
export type TemplateDraft=GenerationRef&{name:string;remark:string};
export type TemplateRecord=TemplateDraft&{id:string;revision:number;createdAt:string;updatedAt:string;preferences:Preferences;generationStatus:'not-checked'};
export type Generation=GenerationRef&{key:string;channel:'stable'|'prerelease'|'unknown'};
export type TemplateDeletion={id:string;revision:number;name:string;deleted:boolean;conflict:boolean;durabilityUncertain:boolean};
export type TemplateMutation={template:TemplateRecord;conflict:boolean;durabilityUncertain:boolean};
export type TemplateBinding={
  ListPreviewTemplates?:()=>Promise<unknown>;
  GetPreviewTemplate?:(id:string)=>Promise<unknown>;
  ListInstalledKernels?:()=>Promise<unknown>;
  CreatePreviewTemplate?:(name:string,remark:string,family:string,version:string,digest:string)=>Promise<unknown>;
  UpdatePreviewTemplate?:(id:string,revision:number,name:string,remark:string,family:string,version:string,digest:string)=>Promise<unknown>;
  DeletePreviewTemplate?:(id:string,revision:number,name:string,confirmed:boolean)=>Promise<unknown>;
  ExportPreviewTemplateJSON?:(id:string)=>Promise<string>;
  ImportPreviewTemplateJSON?:(raw:string)=>Promise<unknown>;
};
export const canCreate=(b?:TemplateBinding)=>typeof b?.CreatePreviewTemplate==='function'&&typeof b.ListInstalledKernels==='function';
export const canDelete=(b?:TemplateBinding)=>typeof b?.ListPreviewTemplates==='function'&&typeof b.GetPreviewTemplate==='function'&&typeof b.DeletePreviewTemplate==='function';
export const canUpdate=(b?:TemplateBinding)=>typeof b?.GetPreviewTemplate==='function'&&typeof b.UpdatePreviewTemplate==='function';
const record=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null&&!Array.isArray(x);
const ID=/^[a-f0-9]{32}$/,DIGEST=/^[a-f0-9]{64}$/;
const digest=(x:unknown):x is string=>typeof x==='string'&&DIGEST.test(x);
const family=(x:unknown):x is Family=>x==='chromium'||x==='firefox';
export function validTag(x:unknown,f:Family):x is string{
  return typeof x==='string'&&x.length<=64&&(f==='chromium'?/^\d+\.\d+\.\d+\.\d+$/.test(x):/^v\d+(?:\.\d+){1,3}(?:-(?:alpha|beta|rc)\.\d+)?$/.test(x));
}
export const trimGo=(value:string)=>value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu,'');
const forbiddenFormatting=(value:string)=>/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(value);
export function validText(x:unknown,max:number,optional:boolean):x is string{
  if(typeof x!=='string'||x.length>max*4||(!optional&&!trimGo(x))||x.includes('://')||forbiddenFormatting(x))return false;
  let n=0;
  for(const c of x){
    const cp=c.codePointAt(0)!;
    if(++n>max||cp<32||(cp>=0x7f&&cp<=0x9f)||(cp>=0xd800&&cp<=0xdfff)||
      [0x61c,0x200e,0x200f].includes(cp)||(cp>=0x202a&&cp<=0x202e)||(cp>=0x2066&&cp<=0x2069))return false;
  }
  return true;
}
export function normalizeDraft(name:string,remark:string,ref:GenerationRef|null):TemplateDraft|null{
  if(!ref||!family(ref.family)||!validTag(ref.version,ref.family)||!digest(ref.kernelDigest))return null;
  if(forbiddenFormatting(name)||forbiddenFormatting(remark))return null;
  const n=trimGo(name),r=trimGo(remark);
  if(!validText(n,120,false)||!validText(r,500,true))return null;
  return {name:n,remark:r,family:ref.family,version:ref.version,kernelDigest:ref.kernelDigest};
}
function prefs(x:unknown):x is Preferences{
  return record(x)&&Object.keys(x).length===3&&Object.hasOwn(x,'schema')&&Object.hasOwn(x,'uiLanguage')&&Object.hasOwn(x,'uiTheme')&&x.schema===1&&x.uiLanguage==='unchanged'&&x.uiTheme==='unchanged';
}
function timeKey(x:unknown):string|null{
  if(typeof x!=='string')return null;
  const m=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(x);
  if(!m||x==='0001-01-01T00:00:00Z')return null;
  const date=Date.parse(x);if(!Number.isFinite(date)||new Date(date).toISOString().slice(0,19)!==m[1])return null;
  return m[1]+'.'+(m[2]??'').padEnd(9,'0')+'Z';
}
export function decodeTemplate(x:unknown):TemplateRecord|null{
  if(!record(x)||typeof x.id!=='string'||!ID.test(x.id)||!family(x.family)||!validTag(x.version,x.family)||!digest(x.kernelDigest)||
    !validText(x.name,120,false)||x.name!==trimGo(x.name)||!validText(x.remark,500,true)||x.remark!==trimGo(x.remark)||
    !prefs(x.preferences)||x.generationStatus!=='not-checked'||
    typeof x.revision!=='number'||!Number.isSafeInteger(x.revision)||x.revision<=0||typeof x.createdAt!=='string'||typeof x.updatedAt!=='string')return null;
  const created=timeKey(x.createdAt),updated=timeKey(x.updatedAt);
  if(!created||!updated||updated<created)return null;
  return {id:x.id,name:x.name,remark:x.remark,family:x.family,version:x.version,kernelDigest:x.kernelDigest,revision:x.revision,
    createdAt:x.createdAt,updatedAt:x.updatedAt,preferences:{schema:1,uiLanguage:'unchanged',uiTheme:'unchanged'},generationStatus:'not-checked'};
}
export function decodeTemplates(x:unknown):TemplateRecord[]|null{
  if(!Array.isArray(x)||x.length>1000)return null;
  const out:TemplateRecord[]=[],ids=new Set<string>();
  for(let i=0;i<x.length;i++){const row=decodeTemplate(x[i]);if(!row||ids.has(row.id))return null;ids.add(row.id);out.push(row);}
  return out;
}
export function decodeVerifiedGenerations(x:unknown):Generation[]|null{
  if(!Array.isArray(x)||x.length>10000)return null;
  const out:Generation[]=[],seen=new Set<string>();
  for(let i=0;i<x.length;i++){
    const row:unknown=x[i];if(!record(row)||typeof row.state!=='string')return null;
    if(row.state==='corrupt'||row.state==='unverified'||row.state==='unknown')continue;
    if(row.state!=='verified')return null;
    const f:Family|null=row.kernel==='fingerprint-chromium'?'chromium':row.kernel==='camoucat'?'firefox':null;
    if(!f||!validTag(row.tag,f)||!digest(row.sha256))return null;
    const identity=f+':'+row.sha256;
    if(seen.has(identity))return null;seen.add(identity);
    const channel=row.tag.includes('-')||row.prerelease===true?'prerelease':row.prereleaseKnown===true&&row.prerelease===false?'stable':'unknown';
    out.push({key:identity,family:f,version:row.tag,kernelDigest:row.sha256,channel});
  }
  return out;
}
export const sameRef=(a:GenerationRef,b:GenerationRef)=>a.family===b.family&&a.version===b.version&&a.kernelDigest===b.kernelDigest;
export const sameDraft=(a:TemplateDraft,b:TemplateDraft)=>sameRef(a,b)&&a.name===b.name&&a.remark===b.remark;
export function decodeMutation(x:unknown,draft:TemplateDraft,prior?:TemplateRecord):TemplateMutation|null{
  if(!record(x)||typeof x.conflict!=='boolean'||typeof x.durabilityUncertain!=='boolean'||(x.conflict&&x.durabilityUncertain))return null;
  const row=decodeTemplate(x.template);if(!row)return null;
  if(prior){
    if(row.id!==prior.id||row.family!==prior.family||row.createdAt!==prior.createdAt)return null;
    if(x.conflict){if(row.revision===prior.revision)return null;return {template:row,conflict:true,durabilityUncertain:false};}
    const updated=timeKey(row.updatedAt),before=timeKey(prior.updatedAt);
    if(row.revision!==prior.revision+1||!updated||!before||updated<before)return null;
  }else if(x.conflict||row.revision!==1||row.createdAt!==row.updatedAt)return null;
  if(!sameDraft(row,draft))return null;
  return {template:row,conflict:false,durabilityUncertain:x.durabilityUncertain};
}

export function sameTemplate(a:TemplateRecord,b:TemplateRecord):boolean {
  return a.id===b.id&&a.revision===b.revision&&a.createdAt===b.createdAt&&a.updatedAt===b.updatedAt&&sameDraft(a,b);
}
export function decodeDeletion(x:unknown,prior:TemplateRecord):TemplateDeletion|null{
  if(!record(x)||x.id!==prior.id||x.revision!==prior.revision||x.name!==prior.name||
     typeof x.deleted!=='boolean'||typeof x.conflict!=='boolean'||typeof x.durabilityUncertain!=='boolean'||
     x.deleted===x.conflict||x.conflict&&x.durabilityUncertain)return null;
  return {id:prior.id,revision:prior.revision,name:prior.name,deleted:x.deleted,conflict:x.conflict,durabilityUncertain:x.durabilityUncertain};
}
