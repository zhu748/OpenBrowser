import {errorMessage,parseGroup,parseProfile,isActiveProfile,archiveAware,validName,type Group,type Profile,type ProfileBinding} from './data';
import {parseInventory,type InstalledKernel} from '../kernelInstall';
import {exactVerifiedGeneration,seedMatchesKernel,type TemplateWindowDraft} from '../templates/handoff';
export type DraftKind={kind:'group';row?:Group}|{kind:'profile';row?:Profile;initialGroup?:string;templateSeed?:TemplateWindowDraft};
export type Generation=InstalledKernel&{kernel:'fingerprint-chromium'|'camoucat';tag:string;sha256:string;state:'verified'};
export type MutationDraft={name:string;groupId:string;generation?:Generation};
export type Outcome='saved'|'uncertain'|'stale'|'failed';
export function supportsMutation(binding:ProfileBinding|undefined,kind:DraftKind):boolean{
  if(!binding)return false;
  if(kind.kind==='group')return typeof (kind.row?binding.RenamePreviewGroup:binding.CreatePreviewGroup)==='function';
  if(kind.row)return !kind.templateSeed&&isActiveProfile(binding,kind.row)&&typeof binding.RenamePreviewProfile==='function';
  return typeof binding.CreatePreviewProfile==='function'&&typeof binding.ListInstalledKernels==='function';
}
export async function listVerifiedGenerations(binding:ProfileBinding|undefined):Promise<Generation[]>{
  if(!binding?.ListInstalledKernels)throw new Error('Installed kernel service unavailable');
  return parseInventory(await binding.ListInstalledKernels()).filter((r):r is Generation=>r.state==='verified'&&r.kernel!==null&&!!r.tag&&!!r.sha256);
}
export async function listVerifiedTemplateGeneration(binding:ProfileBinding|undefined,seed:TemplateWindowDraft):Promise<Generation[]>{
  if(!binding?.ListInstalledKernels)throw new Error('Installed kernel service unavailable');
  const raw=await binding.ListInstalledKernels();
  if(!exactVerifiedGeneration(raw,seed))return [];
  return parseInventory(raw).filter((r):r is Generation=>seedMatchesKernel(seed,r));
}
function result(raw:unknown,kind:DraftKind,draft:MutationDraft,binding:ProfileBinding):Outcome{
  if(typeof raw!=='object'||raw===null)throw new Error('Cannot confirm mutation result');
  const r=raw as Record<string,unknown>;
  if(typeof r.durabilityUncertain!=='boolean')throw new Error('Cannot confirm durability');
  const expected=draft.name.trim();
  if(kind.kind==='group'){
    const row=parseGroup(r.group);
    if(row.name!==expected||(kind.row&&(row.id!==kind.row.id||row.revision<=kind.row.revision)))throw new Error('Cannot confirm group mutation');
  } else {
    const row=parseProfile(r.profile);
    if(row.name!==expected||row.groupId!==draft.groupId||(kind.row&&(
      row.id!==kind.row.id||row.previewNumber!==kind.row.previewNumber||row.revision<=kind.row.revision||row.version!==kind.row.version||row.family!==kind.row.family||row.favorite!==kind.row.favorite||row.remark!==kind.row.remark||row.archived!==kind.row.archived||row.openBlankPage!==kind.row.openBlankPage||(kind.row.kernelDigest!==undefined&&row.kernelDigest!==kind.row.kernelDigest)
    )))throw new Error('Cannot confirm profile mutation');
    if(!kind.row&&draft.generation&&(row.archived===true||(archiveAware(binding)&&row.archived!==false)||row.favorite===true||row.openBlankPage===true||(typeof binding.SetPreviewProfileOpenBlankPage==='function'&&row.openBlankPage!==false)||((typeof binding.SetPreviewProfileFavorite==='function'||typeof binding.GetPreviewProfileSnapshot==='function')&&row.favorite!==false)||(row.remark!==undefined&&row.remark!=='')||((typeof binding.SetPreviewProfileRemark==='function'||typeof binding.GetPreviewProfileSnapshot==='function')&&row.remark!=='')||((row.kernelDigest!==undefined||typeof binding.GetPreviewProfileSnapshot==='function')&&row.kernelDigest!==draft.generation.sha256)||row.version!==draft.generation.tag||row.family!==(draft.generation.kernel==='fingerprint-chromium'?'chromium':'firefox')))throw new Error('Cannot confirm profile generation');
  }
  return r.durabilityUncertain?'uncertain':'saved';
}
export async function saveDraft(binding:ProfileBinding|undefined,kind:DraftKind,draft:MutationDraft):Promise<Outcome>{
  if(!binding||!supportsMutation(binding,kind)||!validName(draft.name.trim()))return 'failed';
  const name=draft.name.trim();
  try {
    let raw:unknown;
    if(kind.kind==='group'){
      raw=kind.row?await binding.RenamePreviewGroup!(kind.row.id,kind.row.revision,name):await binding.CreatePreviewGroup!(name);
    } else if(kind.row){
      raw=await binding.RenamePreviewProfile!(kind.row.id,kind.row.revision,name,draft.groupId);
    } else {
      const g=draft.generation;
      if(!g||g.state!=='verified'||!g.tag||!/^[a-f0-9]{64}$/.test(g.sha256)||(kind.templateSeed&&!seedMatchesKernel(kind.templateSeed,g)))return 'failed';
      raw=await binding.CreatePreviewProfile!(name,draft.groupId,g.kernel==='fingerprint-chromium'?'chromium':'firefox',g.tag,g.sha256);
    }
    return result(raw,kind,draft,binding);
  } catch(e){
    // Wails may reject with a string or Error. Match only a known public error,
    // not arbitrary backend diagnostic text (which may contain private paths).
    const message=errorMessage(e);
    return message==='preview record revision is stale'?'stale':'failed';
  }
}
