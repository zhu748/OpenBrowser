import type {Kernel, Version} from './catalog';
import type {InstalledKernel} from './kernelInstall';

// Compare only official, unambiguous numeric production-tag forms. Do not
// assume a numeric locally installed tag was originally published as stable.
function parts(family:Kernel, tag:string):number[]|null {
  const pattern=family==='fingerprint-chromium'
    ? /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){3}$/
    : /^v(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){1,3}$/;
  if(!pattern.test(tag))return null;
  return tag.replace(/^v/,'').split('.').map(Number);
}
function compare(a:number[],b:number[]) {
  for(let i=0;i<4;i++){const d=(a[i]??0)-(b[i]??0);if(d)return d;}
  return 0;
}
export type UpdateCheck={kind:'available'|'installed'|'notNewer'|'conflict'|'noStable'|'indeterminate';tag:string};
export function checkKernelUpdate(family:Kernel, catalog:Version[], inventory:InstalledKernel[]):UpdateCheck|null {
  const local=inventory.filter(r=>r.kernel===family);
  if(!local.length)return null; // new installation, not an update
  if(local.some(r=>r.state!=='verified')||inventory.some(r=>r.kernel===null))return {kind:'indeterminate',tag:''};
  const eligible=catalog.filter(v=>v.kernel===family&&!v.prerelease);
  if(!eligible.length)return {kind:'noStable',tag:''};
  const versions=eligible.map(v=>({v,n:parts(family,v.tag)}));
  if(versions.some(x=>!x.n))return {kind:'indeterminate',tag:''};
  // Published time orders the dropdown; version numbers order update
  // recommendations so a recently published maintenance backport is not an upgrade.
  versions.sort((a,b)=>compare(b.n!,a.n!));
  const {v:target,n}=versions[0]!;
  if(versions.slice(1).some(x=>compare(x.n!,n!)===0))return {kind:'indeterminate',tag:''};
  const tag=target.tag, matching=local.filter(r=>r.tag===tag);
  if(matching.some(r=>r.sha256!==target.asset.sha256))return {kind:'conflict',tag};
  if(matching.length)return {kind:'installed',tag}; // this exact stable generation is present (not necessarily active)
  const numbers=local.map(r=>parts(family,r.tag));
  if(numbers.some(x=>!x))return {kind:'indeterminate',tag:''}; // including incomparable prerelease tracks
  return {kind:numbers.every(x=>compare(n!,x!)>0)?'available':'notNewer',tag};
}
