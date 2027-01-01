import type {ProfileBinding,Profile} from './data';
import {parseProfile,isActiveProfile} from './data';
import {parseInventory,type InstalledKernel} from '../kernelInstall';
import type {Kernel} from '../catalog';
type Family=Profile['family'];
export type Channel='stable'|'prerelease'|'unknown';
export type VersionGeneration=InstalledKernel&{kernel:Kernel;tag:string;sha256:string;state:'verified';channel:Channel};
export type Backup={id:string;profileId:string;family:Family;version:string;kernelDigest:string;revision:number;bytes:number;createdAt:string};
export type VersionInventory={generations:VersionGeneration[];backups:Backup[];unrecognized:number};
export type Stage={id:string;backup:Backup;targetRevision:number;durabilityUncertain:boolean};
export type VersionReceipt={state:'published'|'published_unconfirmed';before:Profile;after:Profile;backup:Backup};
const record=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null;
const identifier=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{32}$/.test(x);
const digest=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const integer=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const versionLabel=(x:unknown):x is string=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,119}$/.test(x)&&!x.includes('..');
export const familyKernel=(family:Family):Kernel=>family==='chromium'?'fingerprint-chromium':'camoucat';
export function supportsVersionManagement(binding:ProfileBinding|undefined,profile:Profile){
  return isActiveProfile(binding,profile)&&digest(profile.kernelDigest)&&typeof binding?.ListInstalledKernels==='function'&&typeof binding.ListPreviewBackups==='function'
    &&typeof binding.UpdatePreviewProfileKernel==='function'&&typeof binding.StagePreviewProfileRollback==='function'&&typeof binding.ApplyPreviewProfileRollback==='function';
}
// Mirrors backend order.go: strict upstream version grammar, uint32 components,
// four base components, then alpha < beta < rc < stable, then stage number.
function parseVersion(family:Family,value:string):number[]|null {
  if(family==='chromium'?!/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(value):!/^v[0-9]+(?:\.[0-9]+){1,3}(?:-(?:alpha|beta|rc)\.[0-9]+)?$/.test(value))return null;
  const [core,suffix]=value.replace(/^v/,'').split('-');
  const parts=core!.split('.').map(Number);if(parts.some(n=>!Number.isInteger(n)||n<0||n>0xffffffff))return null;
  while(parts.length<4)parts.push(0);
  if(!suffix)return [...parts,4,0];
  const [stage,num]=suffix.split('.'),rank=stage==='alpha'?1:stage==='beta'?2:3,n=Number(num);
  if(!Number.isInteger(n)||n<0||n>0xffffffff)return null;
  return [...parts,rank,n];
}
export function compareVersions(family:Family,a:string,b:string):number|null{
  const first=parseVersion(family,a),second=parseVersion(family,b);if(!first||!second)return null;
  for(let i=0;i<6;i++){const x=first[i]!,y=second[i]!;if(x!==y)return x>y?1:-1;}
  return 0;
}
export function parseVersionGenerations(raw:unknown):VersionGeneration[]{
  const parsed=parseInventory(raw);
  if(!Array.isArray(raw))return [];
  return parsed.flatMap((row,index)=>{
    if(row.state!=='verified'||!row.kernel||!row.tag||!row.sha256)return [];
    const original=raw[index] as Record<string,unknown>;
    const channel:Channel=row.tag.includes('-')||original.prerelease===true?'prerelease':original.prereleaseKnown===true&&original.prerelease===false?'stable':'unknown';
    return [{...row,kernel:row.kernel,state:'verified',channel}];
  });
}
export function parseBackup(x:unknown,profile:Profile):Backup {
  if(!record(x)||!identifier(x.id)||x.profileId!==profile.id||x.family!==profile.family||!versionLabel(x.version)||!digest(x.kernelDigest)
    ||!integer(x.revision)||x.revision===0||!integer(x.bytes)||x.bytes>16*1024**3||typeof x.createdAt!=='string'||!Number.isFinite(Date.parse(x.createdAt)))throw new Error('Invalid backup receipt');
  return {id:x.id,profileId:profile.id,family:profile.family,version:x.version,kernelDigest:x.kernelDigest,revision:x.revision,bytes:x.bytes,createdAt:x.createdAt};
}
export function parseBackups(raw:unknown,profile:Profile):{backups:Backup[];unrecognized:number}{
  if(!record(raw)||!integer(raw.unrecognized)||!(raw.backups===null||Array.isArray(raw.backups)&&raw.backups.length<=100000))throw new Error('Invalid backup list');
  const backups=(raw.backups??[]).map((item:unknown)=>parseBackup(item,profile));
  if(new Set(backups.map(row=>row.id)).size!==backups.length)throw new Error('Duplicate backup');
  return {backups,unrecognized:raw.unrecognized};
}
export async function readVersionInventory(binding:ProfileBinding,profile:Profile):Promise<VersionInventory>{
  if(!supportsVersionManagement(binding,profile))throw new Error('Unavailable version management');
  const [installed,history]=await Promise.all([binding.ListInstalledKernels!(),binding.ListPreviewBackups!(profile.id)]);
  return {generations:parseVersionGenerations(installed),...parseBackups(history,profile)};
}
export function currentVerified(p:Profile,generations:VersionGeneration[]):boolean{
  return !!p.kernelDigest&&generations.some(g=>g.kernel===familyKernel(p.family)&&g.tag===p.version&&g.sha256===p.kernelDigest);
}
export function updateCandidates(p:Profile,generations:VersionGeneration[]):VersionGeneration[]{
  if(!currentVerified(p,generations))return [];
  return generations.filter(g=>g.kernel===familyKernel(p.family)&&g.sha256!==p.kernelDigest&&compareVersions(p.family,g.tag,p.version)===1)
    .sort((a,b)=>(compareVersions(p.family,b.tag,a.tag)??0)||a.sha256.localeCompare(b.sha256));
}
export function rollbackGeneration(p:Profile,backup:Backup,generations:VersionGeneration[]):VersionGeneration|undefined{
  if(!currentVerified(p,generations)||backup.profileId!==p.id||backup.family!==p.family||backup.revision>=p.revision||backup.kernelDigest===p.kernelDigest||compareVersions(p.family,backup.version,p.version)!==-1)return undefined;
  return generations.find(g=>g.kernel===familyKernel(p.family)&&g.tag===backup.version&&g.sha256===backup.kernelDigest);
}
const profileEqual=(a:Profile,b:Profile)=>a.id===b.id&&a.name===b.name&&a.groupId===b.groupId&&a.family===b.family&&a.version===b.version&&a.kernelDigest===b.kernelDigest&&a.revision===b.revision&&a.favorite===b.favorite&&a.remark===b.remark&&a.archived===b.archived&&a.openBlankPage===b.openBlankPage;
const backupEqual=(a:Backup,b:Backup)=>a.id===b.id&&a.profileId===b.profileId&&a.family===b.family&&a.version===b.version&&a.kernelDigest===b.kernelDigest&&a.revision===b.revision&&a.bytes===b.bytes&&a.createdAt===b.createdAt;
export function parseStage(raw:unknown,p:Profile,backup:Backup):Stage{
  if(!record(raw)||!identifier(raw.id)||raw.targetRevision!==p.revision||typeof raw.durabilityUncertain!=='boolean')throw new Error('Unconfirmed rollback stage');
  const actual=parseBackup(raw.backup,p);
  if(!backupEqual(actual,backup))throw new Error('Unexpected staged backup');
  return {id:raw.id,backup:actual,targetRevision:p.revision,durabilityUncertain:raw.durabilityUncertain};
}
export function parseVersionReceipt(raw:unknown,p:Profile,target:VersionGeneration):VersionReceipt{
  if(p.archived===true||!record(raw)||(raw.state!=='published'&&raw.state!=='published_unconfirmed'))throw new Error('Unconfirmed version receipt');
  const before=parseProfile(raw.before),after=parseProfile(raw.after),backup=parseBackup(raw.backup,p);
  if(!profileEqual(before,p)||!profileEqual(after,{...p,version:target.tag,kernelDigest:target.sha256,revision:p.revision+1})||
    backup.version!==p.version||backup.kernelDigest!==p.kernelDigest||backup.revision!==p.revision)throw new Error('Unexpected version receipt');
  return {state:raw.state,before,after,backup};
}
