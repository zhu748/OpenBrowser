import {decodeTemplate,decodeVerifiedGenerations,sameDraft,sameRef,type GenerationRef,type TemplateBinding,type TemplateRecord} from './data';

// An explicit, ephemeral draft seed. No metadata, preferences, browser path,
// user data, automation, or executable settings cross into profile creation.
export type TemplateWindowDraft=GenerationRef&{templateID:string;templateRevision:number};
export type TemplateWindowRequest={sequence:number;seed:TemplateWindowDraft};
export const canOpenTemplateDraft=(binding?:TemplateBinding)=>typeof binding?.GetPreviewTemplate==='function'&&typeof binding.ListInstalledKernels==='function';
const exactRecord=(a:TemplateRecord,b:TemplateRecord)=>a.id===b.id&&a.revision===b.revision&&a.createdAt===b.createdAt&&a.updatedAt===b.updatedAt&&sameDraft(a,b);
const expectedKernel=(ref:GenerationRef)=>ref.family==='chromium'?'fingerprint-chromium':'camoucat';
export const seedMatchesKernel=(seed:TemplateWindowDraft,k:{kernel:unknown;tag:unknown;sha256:unknown;state:unknown})=>k.state==='verified'&&k.kernel===expectedKernel(seed)&&k.tag===seed.version&&k.sha256===seed.kernelDigest;

export function exactVerifiedGeneration(raw:unknown,ref:GenerationRef):boolean{
  const decoded=decodeVerifiedGenerations(raw);
  if(!decoded||!Array.isArray(raw)||decoded.filter(x=>sameRef(x,ref)).length!==1)return false;
  // An ambiguous verified/corrupt or alternate-tag row for the same family
  // and immutable digest is not a trustworthy selection either.
  return raw.filter(x=>typeof x==='object'&&x!==null&&x.kernel===expectedKernel(ref)&&x.sha256===ref.kernelDigest).length===1;
}

export async function resolveTemplateWindowDraft(binding:TemplateBinding,row:TemplateRecord):Promise<TemplateWindowDraft|null>{
  if(!canOpenTemplateDraft(binding))return null;
  try {
    const current=decodeTemplate(await binding.GetPreviewTemplate!(row.id));
    if(!current||!exactRecord(current,row))return null;
    const raw=await binding.ListInstalledKernels!();
    if(!exactVerifiedGeneration(raw,current))return null;
    // Inventory verification can take time. Do not open a draft from a
    // template replaced during that read, or reuse a changed stale row.
    const after=decodeTemplate(await binding.GetPreviewTemplate!(row.id));
    if(!after||!exactRecord(after,current))return null;
    return {templateID:after.id,templateRevision:after.revision,family:after.family,version:after.version,kernelDigest:after.kernelDigest};
  }catch{return null;}
}

// Read-only explicit pre-submit stale check. The normal CreatePreviewProfile
// method independently verifies the exact installed generation on mutation;
// this is not a claim of an atomic template/profile-store transaction.
export async function templateSeedStillCurrent(binding:TemplateBinding|undefined,seed:TemplateWindowDraft):Promise<boolean>{
  if(typeof binding?.GetPreviewTemplate!=='function')return false;
  try{
    const current=decodeTemplate(await binding.GetPreviewTemplate(seed.templateID));
    return !!current&&current.id===seed.templateID&&current.revision===seed.templateRevision&&sameRef(current,seed);
  }catch{return false;}
}
