import {decodeExtensionIDs} from './extensionAssign';
import {parseFingerprint,type Fingerprint} from './fingerprint';
import {readCatalog,tagQuery,type WorkspaceCatalog} from './workspaceCatalog';
import {validRemarkText} from './remarkText';
export type ProfileBinding = {
  GetPreviewProfileSnapshot?():Promise<unknown>;
  ListProfiles?(): Promise<unknown>;
  ListGroups?(): Promise<unknown>;
  ListArchivedPreviewProfiles?():Promise<unknown>;
  ArchivePreviewProfile?(id:string,expectedRevision:number):Promise<unknown>;
  RestoreArchivedPreviewProfile?(id:string,expectedRevision:number):Promise<unknown>;
  ListInstalledKernels?():Promise<unknown>;
  CreatePreviewGroup?(name:string):Promise<unknown>;
  RenamePreviewGroup?(id:string,revision:number,name:string):Promise<unknown>;
  DeleteEmptyPreviewGroup?(id:string,expectedRevision:number):Promise<unknown>;
  CreatePreviewProfile?(name:string,groupID:string,family:string,version:string,digest:string):Promise<unknown>;
  RenamePreviewProfile?(id:string,revision:number,name:string,groupID:string):Promise<unknown>;
  SetPreviewProfileFavorite?(id:string,expectedRevision:number,favorite:boolean):Promise<unknown>;
  SetPreviewProfileTags?(id:string,expectedTagRevision:number,tags:string[]):Promise<unknown>;
  SetPreviewProfileRemark?(id:string,expectedRevision:number,remark:string):Promise<unknown>;
  SetPreviewProfileOpenBlankPage?(id:string,expectedRevision:number,openBlankPage:boolean):Promise<unknown>;
  StartPreviewProfile?(id:string,revision:number):Promise<unknown>;
  StopPreviewProfile?(id:string):Promise<unknown>;
  ListPreviewProcesses?():Promise<unknown>;
  ListPreviewRecoveries?():Promise<unknown>;
  ListPreviewBackups?(profileID:string):Promise<unknown>;
  CreatePreviewProfileBackup?(profileID:string,expectedRevision:number):Promise<unknown>;
  VerifyPreviewProfileBackup?(profileID:string,backupID:string):Promise<unknown>;
  UpdatePreviewProfileKernel?(id:string,revision:number,kernel:string,digest:string,acceptPrerelease:boolean):Promise<unknown>;
  StagePreviewProfileRollback?(id:string,revision:number,backupID:string,kernel:string,digest:string,acceptPrerelease:boolean):Promise<unknown>;
  ApplyPreviewProfileRollback?(id:string,revision:number,backupID:string,stageID:string,kernel:string,digest:string,acceptPrerelease:boolean):Promise<unknown>;
  GetKernelFingerprintCapabilities?(family:string):Promise<unknown>;
  RandomizePreviewProfileFingerprint?(id:string,expectedRevision:number):Promise<unknown>;
  SetPreviewProfileFingerprint?(id:string,expectedRevision:number,cfg:unknown):Promise<unknown>;
  SetPreviewProfileProxy?(id:string,expectedRevision:number,proxyID:string):Promise<unknown>;
  SetPreviewProfileExtensions?(id:string,expectedRevision:number,extensionIDs:string[]):Promise<unknown>;
  PurgeArchivedPreviewProfile?(id:string,expectedRevision:number,confirmedName:string):Promise<unknown>;
  ExportPreviewProfileCookies?(id:string):Promise<unknown>;
  ImportPreviewProfileCookies?(id:string,cookies:unknown):Promise<unknown>;
  ListPreviewProfileTabs?(id:string):Promise<unknown>;
  OpenPreviewProfileTab?(id:string,url:string):Promise<unknown>;
  ClosePreviewProfileTab?(id:string,target:string):Promise<unknown>;
  ListPreviewProxies?():Promise<unknown>;
  ListPreviewExtensions?():Promise<unknown>;
  CreatePreviewProfilesBatch?(req:unknown):Promise<unknown>;
  DuplicatePreviewProfile?(id:string,expectedRevision:number,name:string,keepFingerprint:boolean):Promise<unknown>;
  ExportPreviewProfileConfig?(id:string):Promise<string>;
  ImportPreviewProfileConfig?(rawJSON:string,nameOverride:string,groupID:string,kernelDigest:string):Promise<unknown>;
  CheckPreviewProxy?(id:string,targetURL:string):Promise<unknown>;
  ClearPreviewProfileCache?(id:string,expectedRevision:number):Promise<{profileId:string;removedBytes:number;removedDirs:number}>;
};
export type Group = {id:string; name:string; revision:number};
export type Profile = {id:string; name:string; groupId:string; family:'chromium'|'firefox'; version:string; kernelDigest?:string; revision:number; favorite?:boolean; remark?:string; archived?:boolean; openBlankPage?:boolean; previewNumber?:number; fingerprint?:Fingerprint; proxyId?:string; extensionIds?:string[]};
export type Snapshot = {profiles:Profile[]; groups:Group[]; consistency?:'atomic'|'legacy-split';catalog?:WorkspaceCatalog};
export const maxRows = 10000;
const idPattern = /^[0-9a-f]{32}$/;
const versionPattern = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,119}$/;
const rec = (x:unknown):x is Record<string,unknown> => typeof x==='object' && x!==null;
const validID=(x:unknown):x is string => typeof x==='string' && idPattern.test(x);
export const validName=(x:unknown):x is string => typeof x==='string' && x.trim().length>0 && Array.from(x).length<=100 && !/\p{Cc}/u.test(x);
const validRevision=(x:unknown):x is number => typeof x==='number' && Number.isSafeInteger(x) && x>0;
export function parseGroup(x:unknown):Group {
  if (!rec(x)||!validID(x.id)||!validName(x.name)||!validRevision(x.revision)) throw new Error('Invalid group list');
  return {id:x.id,name:x.name,revision:x.revision};
}
export function parseProfile(x:unknown):Profile {
  if (!rec(x)||!validID(x.id)||!validName(x.name)||!validRevision(x.revision)
      ||!(x.groupId===''||validID(x.groupId))||(x.previewNumber!==undefined&&!validRevision(x.previewNumber))||(x.family!=='chromium'&&x.family!=='firefox')
      ||typeof x.version!=='string'||!versionPattern.test(x.version)||!/[0-9]/.test(x.version)||x.version.includes('..')||(x.openBlankPage!==undefined&&typeof x.openBlankPage!=='boolean')||(x.archived!==undefined&&typeof x.archived!=='boolean')||(x.favorite!==undefined&&typeof x.favorite!=='boolean')||(x.remark!==undefined&&!validRemarkText(x.remark))||(x.kernelDigest!==undefined&&(typeof x.kernelDigest!=='string'||!(/^[0-9a-f]{64}$/).test(x.kernelDigest)))) throw new Error('Invalid profile list');
  const fingerprint=x.fingerprint===undefined?undefined:parseFingerprint(x.fingerprint);
  if (x.proxyId!==undefined&&(typeof x.proxyId!=='string'||(x.proxyId!==''&&!idPattern.test(x.proxyId)))) throw new Error('Invalid profile list');
  const extensionIds=decodeExtensionIDs(x.extensionIds);
  if (x.extensionIds!==undefined&&!extensionIds) throw new Error('Invalid profile list');
  // Deliberately project the DTO: never retain dataDirId, path or any other backend-only metadata.
  return {id:x.id,name:x.name,revision:x.revision,...(fingerprint?{fingerprint}:{}),...(typeof x.proxyId==='string'&&x.proxyId!==''?{proxyId:x.proxyId}:{}),...(extensionIds&&extensionIds.length?{extensionIds}:{}),...(typeof x.previewNumber==='number'?{previewNumber:x.previewNumber}:{}),groupId:x.groupId,family:x.family,version:x.version,...(typeof x.kernelDigest==='string'?{kernelDigest:x.kernelDigest}:{}),...(typeof x.favorite==='boolean'?{favorite:x.favorite}:{}),...(typeof x.remark==='string'?{remark:x.remark}:{}),...(typeof x.archived==='boolean'?{archived:x.archived}:{}),...(typeof x.openBlankPage==='boolean'?{openBlankPage:x.openBlankPage}:{})};
}
export function rows<T extends {id:string}>(raw:unknown,parse:(x:unknown)=>T):T[] {
  if (raw===null) return [];
  if (!Array.isArray(raw)||raw.length>maxRows) throw new Error('Invalid desktop list');
  const result = Array.from({length:raw.length},(_,i)=>parse(raw[i]));
  if (new Set(result.map(row=>row.id)).size!==result.length) throw new Error('Duplicate desktop list entries');
  return result;
}
export function uniquePreviewNumbers(profiles:readonly Profile[]):boolean{
  const seen=new Set<number>();
  for(const {previewNumber:n} of profiles){if(n===undefined)continue;if(seen.has(n))return false;seen.add(n)}
  return true;
}
export function hasProfileBinding(binding:ProfileBinding|undefined):binding is ProfileBinding {
  return typeof binding?.GetPreviewProfileSnapshot==='function'||typeof binding?.ListProfiles==='function'&&typeof binding?.ListGroups==='function';
}
// A modern atomic or archive-capable host identifies the partition explicitly.
export const archiveAware=(binding:ProfileBinding|undefined)=>typeof binding?.GetPreviewProfileSnapshot==='function'||typeof binding?.ListArchivedPreviewProfiles==='function'||typeof binding?.ArchivePreviewProfile==='function'||typeof binding?.RestoreArchivedPreviewProfile==='function';
export const isActiveProfile=(binding:ProfileBinding|undefined,p:Profile)=>p.archived!==true&&(!archiveAware(binding)||p.archived===false);
export function parseAtomicSnapshot(raw:unknown):Snapshot {
  if(!rec(raw)||Array.isArray(raw)||raw.consistency!=='atomic'||!Array.isArray(raw.profiles)||!Array.isArray(raw.groups))throw Error('Invalid atomic profile snapshot');
  // The modern native method promises one coherent, non-null active view.
  // Never infer an omitted field, accept an orphaned group reference, or
  // publish any part of an invalid observation.
  const profiles=rows(raw.profiles,parseProfile),groups=rows(raw.groups,parseGroup);
  const groupIDs=new Set(groups.map(group=>group.id));
  if(!uniquePreviewNumbers(profiles)||profiles.some(row=>row.archived!==false||typeof row.favorite!=='boolean'||typeof row.remark!=='string'||typeof row.kernelDigest!=='string'||row.groupId!==''&&!groupIDs.has(row.groupId)))throw Error('Invalid atomic profile snapshot');
  let catalog:WorkspaceCatalog|undefined;
  if(raw.catalog!==undefined){try{catalog=readCatalog(raw.catalog,profiles.map(p=>p.id))}catch{/* independently unavailable; do not use malformed rows */}}
  return {profiles,groups,consistency:'atomic',...(catalog?{catalog}:{})};
}
export async function readSnapshot(binding:ProfileBinding|undefined):Promise<Snapshot> {
  if(!hasProfileBinding(binding)) throw new Error('Missing desktop list binding');
  // Advertised atomic service is authoritative. A malformed result or
  // rejected call never downgrades to two separately observed lists.
  if(binding.GetPreviewProfileSnapshot!==undefined){
    if(typeof binding.GetPreviewProfileSnapshot!=='function')throw Error('Invalid atomic profile binding');
    const snapshot=parseAtomicSnapshot(await binding.GetPreviewProfileSnapshot());
    if(typeof binding.SetPreviewProfileOpenBlankPage==='function'&&snapshot.profiles.some(p=>typeof p.openBlankPage!=='boolean'))throw Error('Invalid startup preference snapshot');
    return snapshot;
  }
  if(typeof binding.ListProfiles!=='function'||typeof binding.ListGroups!=='function')throw Error('Missing desktop list binding');
  const [p,g] = await Promise.all([binding.ListProfiles(),binding.ListGroups()]);
  // The modern favorite-capable service guarantees non-nil arrays. Keep
  // old-host compatibility without treating a malformed modern null list
  // as proof of an empty favorite inventory.
  if((typeof binding.SetPreviewProfileFavorite==='function'||typeof binding.SetPreviewProfileRemark==='function'||typeof binding.SetPreviewProfileOpenBlankPage==='function'||archiveAware(binding))&&(p===null||g===null))throw Error('Invalid desktop list');
  // A failed or malformed response must not publish a misleading partial inventory.
  const profiles=rows(p,parseProfile);
  if(!uniquePreviewNumbers(profiles)||profiles.some(row=>!isActiveProfile(binding,row)||typeof binding.SetPreviewProfileOpenBlankPage==='function'&&typeof row.openBlankPage!=='boolean'))throw Error('Invalid active profile partition');
  return {profiles,groups:rows(g,parseGroup),consistency:'legacy-split'};
}
// The original Vue AdvancedSearch chooses one field and passes the whole
// remainder as its value. The separate old workbench token/AND parser uses
// different field names; do not silently implement that competing grammar.
type ProfileField='name'|'note'|'project'|'kernel';
export function profileFieldQuery(query:string):{field:ProfileField;needle:string}|undefined {
  const trimmed=query.trim(),match=/^(name|note|project|kernel)::/i.exec(trimmed);
  return match?.[1]?{field:match[1].toLowerCase() as ProfileField,needle:trimmed.slice(match[0].length).trim().toLocaleLowerCase()}:undefined;
}
// Old list hosts may provide a version label without a pinned generation
// digest, or omit remark state. Those are unknown, not zero matches.
export function profileFieldSearchUnavailable(snapshot:Snapshot,query:string,remarksKnown:boolean):boolean {
  const field=profileFieldQuery(query)?.field;
  return field==='note'&&!remarksKnown||field==='kernel'&&snapshot.profiles.some(row=>!row.kernelDigest||!(/^[0-9a-f]{64}$/.test(row.kernelDigest)));
}

export function searchProfiles(snapshot:Snapshot, query:string, groupId:string|null,includeRemarks=false):Profile[] {
  const tag=tagQuery(query),term=query.trim().toLocaleLowerCase();
  // Restore the original id:: field (known native ID or displayed number).
  // A leading # selects only one exact, actually assigned preview number.
  // Never derive a number from row position, UUID or legacy metadata.
  if(term.startsWith('id::')){
    const needle=term.slice(4).trim();
    return snapshot.profiles.filter(p=>(groupId===null||p.groupId===groupId)&&(needle.startsWith('#')
      ?p.previewNumber!==undefined&&'#'+p.previewNumber===needle
      :p.id.includes(needle)||(p.previewNumber!==undefined&&String(p.previewNumber).includes(needle))));
  }
  if(tag!==null)return snapshot.profiles.filter(p=>(groupId===null||p.groupId===groupId)&&!!snapshot.catalog?.rows.get(p.id)?.tags.some(s=>s.toLocaleLowerCase().includes(tag)));
  const field=profileFieldQuery(query);
  if(field){
    if(profileFieldSearchUnavailable(snapshot,query,includeRemarks))return [];
    const groupNames=field.field==='project'?new Map(snapshot.groups.map(g=>[g.id,g.name])):undefined;
    return snapshot.profiles.filter(row=>{
      if(groupId!==null&&row.groupId!==groupId)return false;
      const value=field.field==='name'?row.name:field.field==='note'?row.remark:
        field.field==='kernel'?row.version:groupNames?.get(row.groupId);
      // Unknown/unassigned group IDs and absent values are not names.
      return typeof value==='string'&&value.toLocaleLowerCase().includes(field.needle);
    });
  }
  return snapshot.profiles.filter(row=>(groupId===null||row.groupId===groupId) &&
    (!term||row.name.toLocaleLowerCase().includes(term)||includeRemarks&&row.remark?.toLocaleLowerCase().includes(term)));
}
export function searchGroups(snapshot:Snapshot,query:string):Group[] {
  const term=query.trim().toLocaleLowerCase();
  return snapshot.groups.filter(row=>!term||row.name.toLocaleLowerCase().includes(term));
}
export function countByGroup(profiles:Profile[]):Map<string,number> {
  const counts=new Map<string,number>();
  for(const row of profiles)counts.set(row.groupId,(counts.get(row.groupId)??0)+1);
  return counts;
}

// Error instances may cross the native/WebView realm; only a known message
// may be matched by callers. Never render this unfiltered diagnostic.
export function errorMessage(value:unknown):string{
  return typeof value==='object'&&value!==null&&'message' in value&&typeof value.message==='string'?value.message:String(value);
}
