import {errorMessage,parseProfile,rows,uniquePreviewNumbers,type Profile,type ProfileBinding,type Snapshot} from './data';
import {sameObservedProfile} from './favorite';
export type ArchiveOutcome='archived'|'restored'|'stale'|'durability'|'uncertain';
export type ArchiveReceipt={profile:Profile;outcome:'archived'|'restored'|'durability'};
export type ArchiveObservation={active?:Snapshot;archived?:Profile[]};
export function supportsArchiveList(binding:ProfileBinding|undefined):binding is ProfileBinding{
  return typeof binding?.ListArchivedPreviewProfiles==='function';
}
export function supportsArchiveAction(binding:ProfileBinding|undefined,p:Profile,archived:boolean):boolean{
  return supportsArchiveList(binding)&&typeof p.archived==='boolean'&&p.archived!==archived&&typeof (archived?binding.ArchivePreviewProfile:binding.RestoreArchivedPreviewProfile)==='function'
    &&typeof p.favorite==='boolean'&&typeof p.remark==='string'&&typeof p.kernelDigest==='string'&&/^[0-9a-f]{64}$/.test(p.kernelDigest)&&Number.isSafeInteger(p.revision)&&p.revision>0&&p.revision<Number.MAX_SAFE_INTEGER;
}
export function parseArchivedProfiles(raw:unknown):Profile[]{
  if(!Array.isArray(raw))throw Error('Invalid archive list');
  const records=rows(raw,parseProfile);
  if(!uniquePreviewNumbers(records)||records.some(row=>row.archived!==true))throw Error('Invalid archive partition');
  return records;
}
export async function readArchivedProfiles(binding:ProfileBinding|undefined):Promise<Profile[]>{
  if(!supportsArchiveList(binding))throw Error('Archive list unavailable');
  return parseArchivedProfiles(await binding.ListArchivedPreviewProfiles!());
}
export function coherentArchive(active:Snapshot|undefined,archived:Profile[]|undefined):boolean{
  if(!active||!archived||active.profiles.some(p=>p.archived!==false)||archived.some(p=>p.archived!==true))return false;
  const ids=new Set(active.profiles.map(p=>p.id));
  return uniquePreviewNumbers([...active.profiles,...archived])&&ids.size===active.profiles.length&&new Set(archived.map(p=>p.id)).size===archived.length&&archived.every(p=>!ids.has(p.id));
}
export function exactArchiveSource(source:Profile,active:Snapshot|undefined,archived:Profile[]|undefined):boolean{
  if(!coherentArchive(active,archived)||typeof source.archived!=='boolean')return false;
  const list=source.archived?archived!:active!.profiles;
  return list.some(p=>sameObservedProfile(p,source));
}
export function parseArchiveReceipt(raw:unknown,prior:Profile,target:boolean):ArchiveReceipt{
  if(typeof prior.archived!=='boolean'||prior.archived===target||typeof prior.kernelDigest!=='string'||typeof prior.favorite!=='boolean'||typeof prior.remark!=='string'||!raw||typeof raw!=='object')throw Error('Unconfirmed archive receipt');
  const wire=raw as Record<string,unknown>;
  if(typeof wire.durabilityUncertain!=='boolean')throw Error('Unconfirmed archive durability');
  const profile=parseProfile(wire.profile);
  if(!sameObservedProfile(profile,{...prior,archived:target,revision:prior.revision+1}))throw Error('Unconfirmed archive transition');
  return {profile,outcome:wire.durabilityUncertain?'durability':target?'archived':'restored'};
}
export function confirmedArchiveObservation(receipt:ArchiveReceipt,observation:ArchiveObservation):boolean{
  return exactArchiveSource(receipt.profile,observation.active,observation.archived);
}
export function archiveError(e:unknown):ArchiveOutcome{return errorMessage(e)==='preview record revision is stale'?'stale':'uncertain'}
