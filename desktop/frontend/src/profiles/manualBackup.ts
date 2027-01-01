import {errorMessage,isActiveProfile,type Profile,type ProfileBinding,type Snapshot} from './data';
import {sameObservedProfile} from './favorite';
import {parseBackup,parseBackups,type Backup} from './versionData';
export type BackupHistory={backups:Backup[];unrecognized:number};
export type ManualBackupReceipt={backup:Backup;durabilityUncertain:boolean};
export type ManualBackupOutcome='created'|'verified'|'durability'|'uncertain'|'stale'|'integrity';
const digest=(x:unknown)=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
// Native emits UTC RFC3339Nano. Date.parse alone permits arbitrary unrelated
// strings, which are not safe or exact display metadata.
function timestamp(x:string):boolean{
  const match=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(x);
  const time=Date.parse(x);if(!match||!Number.isFinite(time))return false;
  return new Date(time).toISOString()===match[1]+'.'+(match[2]??'').padEnd(3,'0').slice(0,3)+'Z';
}
export const supportsBackupHistory=(binding:ProfileBinding|undefined,p:Profile)=>digest(p.kernelDigest)&&typeof binding?.ListPreviewBackups==='function';
export const supportsManualBackup=(binding:ProfileBinding|undefined,p:Profile)=>supportsBackupHistory(binding,p)&&(isActiveProfile(binding,p)&&typeof binding?.CreatePreviewProfileBackup==='function'||typeof binding?.VerifyPreviewProfileBackup==='function');
export const sameBackup=(a:Backup,b:Backup)=>a.id===b.id&&a.profileId===b.profileId&&a.family===b.family&&a.version===b.version&&a.kernelDigest===b.kernelDigest&&a.revision===b.revision&&a.bytes===b.bytes&&a.createdAt===b.createdAt;
export function readBackupHistory(binding:ProfileBinding,p:Profile):Promise<BackupHistory>{
  if(!supportsBackupHistory(binding,p))return Promise.reject(Error('Backup history unavailable'));
  return Promise.resolve().then(()=>binding.ListPreviewBackups!(p.id)).then(raw=>parseManualHistory(raw,p));
}
export function parseManualHistory(raw:unknown,p:Profile):BackupHistory{
  const history=parseBackups(raw,p);
  if(history.backups.some(b=>!timestamp(b.createdAt)))throw Error('Invalid backup timestamp');
  // The native list always emits a non-null array. An empty array is valid;
  // an absent/invalid collection must not advertise that there are no copies.
  if(!raw||typeof raw!=='object'||!Array.isArray((raw as Record<string,unknown>).backups))throw Error('Invalid backup list');
  return history;
}
export function parseManualBackupReceipt(raw:unknown,p:Profile,prior:BackupHistory):ManualBackupReceipt{
  if(p.archived===true||!raw||typeof raw!=='object')throw Error('Unconfirmed backup result');
  const receipt=raw as Record<string,unknown>;
  if(typeof receipt.durabilityUncertain!=='boolean')throw Error('Unconfirmed backup durability');
  const backup=parseBackup(receipt.backup,p);
  // Manual snapshot does not advance the revision or switch any generation.
  // It must be a distinct publication, not a receipt for an existing copy.
  if(!timestamp(backup.createdAt)||backup.revision!==p.revision||backup.version!==p.version||backup.kernelDigest!==p.kernelDigest||prior.backups.some(b=>b.id===backup.id))throw Error('Unexpected backup receipt');
  return {backup,durabilityUncertain:receipt.durabilityUncertain};
}
export function canVerifyBackup(p:Profile,b:Backup):boolean{
  return b.profileId===p.id&&b.family===p.family&&b.revision<=p.revision;
}
export function parseManualVerification(raw:unknown,p:Profile,selected:Backup):Backup{
  const actual=parseBackup(raw,p);
  if(!timestamp(actual.createdAt)||!canVerifyBackup(p,selected)||!sameBackup(actual,selected))throw Error('Unconfirmed backup verification');
  return actual;
}
export function confirmedBackupObservation(p:Profile,b:Backup,history:BackupHistory|undefined,snapshot:Snapshot|undefined){
  const current=snapshot?.profiles.find(row=>row.id===p.id);
  return !!current&&sameObservedProfile(current,p)&&!!history?.backups.some(row=>sameBackup(row,b));
}
export function manualBackupError(e:unknown,operation:'create'|'verify'):ManualBackupOutcome{
  const message=errorMessage(e);
  return message==='preview record revision is stale'?'stale':operation==='verify'&&message==='preview backup integrity verification failed'?'integrity':'uncertain';
}
