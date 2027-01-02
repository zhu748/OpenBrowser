import {kernelIDs,type Kernel,type CatalogBinding,type Version} from './catalog';
export type InstallBinding = {
  ListInstalledKernels():Promise<unknown>;
  BeginKernelInstall(kernel:Kernel,tag:string,sha256:string,acceptPrerelease:boolean):Promise<unknown>;
  GetKernelInstallStatus(id:string):Promise<unknown>;
  CancelKernelInstall(id:string):Promise<unknown>;
};
export type KernelBinding=CatalogBinding&Partial<InstallBinding>&{GetPreviewKernelCapabilities?(kernel:Kernel,digest:string):Promise<unknown>;GetKernelCacheStats?():Promise<unknown>;GetPreviewKernelReferences?(kernel:Kernel,tag:string,digest:string):Promise<unknown>;RemovePreviewKernel?(kernel:string,digest:string):Promise<unknown>;ClearPreviewKernelCache?():Promise<unknown>;CheckKernelUpdates?():Promise<unknown>;SelectLocalKernelExecutable?():Promise<unknown>};
export type InstallState='downloading'|'installing'|'cancelling'|'installed'|'cancelled'|'failed'|'published_unconfirmed'|'publication_unconfirmed';
export type InstallStatus={id:string;kernel:Kernel;tag:string;state:InstallState;received:number;total:number};
export type Integrity='verified'|'corrupt'|'unverified'|'unknown';
export type InstalledKernel={key:string;kernel:Kernel|null;tag:string;sha256:string;state:Integrity;payloadBytes?:number};
const isRecord=(x:unknown):x is Record<string,unknown> => typeof x==='object'&&x!==null;
const validKernel=(x:unknown):x is Kernel=>kernelIDs.some(k=>k===x);
const digest=(x:unknown):x is string=>typeof x==='string'&&x.length===64&&/^[0-9a-f]{64}$/.test(x);
const validTag=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=128&&/^[a-zA-Z0-9]/.test(x)&&!/[^a-zA-Z0-9._+-]/.test(x)&&!x.includes('..');
const statusID=(x:unknown):x is string=>typeof x==='string'&&x.length===32&&/^[0-9a-f]{32}$/.test(x);
const int=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const states:InstallState[]=['downloading','installing','cancelling','installed','cancelled','failed','published_unconfirmed','publication_unconfirmed'];
const isState=(x:unknown):x is InstallState=>states.some(s=>s===x);
function integrity(x:unknown):Integrity{return x==='verified'||x==='corrupt'||x==='unverified'?x:'unknown'}
export const isActive=(s:InstallStatus|undefined)=>!!s&&(s.state==='downloading'||s.state==='installing'||s.state==='cancelling');
export const isVerified=(rows:InstalledKernel[]|undefined,v:Version|undefined)=>!!v&&!!rows?.some(r=>r.kernel===v.kernel&&r.tag===v.tag&&r.sha256===v.asset.sha256&&r.state==='verified');
export const rowKey=(r:InstalledKernel)=>r.key;
export function parseInventory(raw:unknown):InstalledKernel[]{
  // ListInstalledKernels returns an actual [] even for an empty store.
  // Null or a sparse response is not evidence that no local kernels exist.
  if(!Array.isArray(raw)||raw.length>10000||Object.keys(raw).length!==raw.length)throw new Error('Invalid installed kernel list');
  const rows=Array.from(raw,(x:unknown,index):InstalledKernel=>{
    if(!isRecord(x))throw new Error('Invalid installed kernel list');
    const kernel=validKernel(x.kernel)?x.kernel:null,tag=validTag(x.tag)?x.tag:'',sha256=digest(x.sha256)?x.sha256:'';
    const complete=!!(kernel&&tag&&sha256);
    // Store diagnostics deliberately omit some metadata. Do not discard the
    // remaining verified inventory, or render unknown fields as success.
    const reported=integrity(x.state);
    const state=complete?reported:reported==='corrupt'||reported==='unverified'?reported:'unknown';
    return {key:complete?kernel+':'+tag+':'+sha256:'diagnostic:'+index,kernel,tag,sha256,state,...(state==='verified'&&int(x.payloadBytes)?{payloadBytes:x.payloadBytes}:{})};
  });
  if(new Set(rows.map(rowKey)).size!==rows.length)throw new Error('Duplicate installed kernel entries');
  return rows;
}
export function parseInstallStatus(raw:unknown,expected:{kernel:Kernel;tag:string;id?:string}):InstallStatus{
  if(!isRecord(raw)||!statusID(raw.id)||raw.kernel!==expected.kernel||raw.tag!==expected.tag||!isState(raw.state)
    ||!int(raw.received)||!int(raw.total)||raw.total===0||raw.received>raw.total||(expected.id!==undefined&&raw.id!==expected.id))
    throw new Error('Unconfirmed installation status');
  // No raw backend error/path is carried into the render state.
  return {id:raw.id,kernel:expected.kernel,tag:expected.tag,state:raw.state,received:raw.received,total:raw.total};
}
export function hasInstall(binding:KernelBinding|undefined):binding is KernelBinding&InstallBinding {
  return typeof binding?.ListInstalledKernels==='function' && typeof binding.BeginKernelInstall==='function'
    &&typeof binding.GetKernelInstallStatus==='function'&&typeof binding.CancelKernelInstall==='function';
}
