import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {Kernel,Version} from '../src/catalog.ts';
import type {InstalledKernel} from '../src/kernelInstall.ts';
import {checkKernelUpdate} from '../src/kernelUpdates.ts';
const family:Kernel='fingerprint-chromium',sha='a'.repeat(64);
const version=(tag:string,override:Partial<Version>={}):Version=>({kernel:family,tag,prerelease:false,publishedAt:'2027-01-01T00:00:00Z',asset:{id:1,name:'file',url:'https://example.invalid',size:1,sha256:sha,format:'zip'},...override});
const row=(tag:string,override:Partial<InstalledKernel>={}):InstalledKernel=>({kernel:family,tag,sha256:sha,key:'fixture',state:'verified',...override});
test('newer stable candidate uses numeric order, not lexicographic order, a backport date, or a numeric prerelease',()=>{
  const catalog=[version('99.0.1.0'),version('102.0.0.0',{prerelease:true}),version('101.0.0.0')];
  assert.deepEqual(checkKernelUpdate(family,catalog,[row('100.0.0.0')]),{kind:'available',tag:'101.0.0.0'});
  assert.deepEqual(checkKernelUpdate(family,catalog,[row('103.0.0.0')]),{kind:'notNewer',tag:'101.0.0.0'});
  assert.equal(catalog[0]?.tag,'99.0.1.0');
});
test('do not silently recommend same-tag reissues; separate install from profile activation',()=>{
  const vr=version('100.0.0.0');
  assert.equal(checkKernelUpdate(family,[vr],[row(vr.tag)])?.kind,'installed');
  assert.equal(checkKernelUpdate(family,[vr],[row(vr.tag,{sha256:'b'.repeat(64)}),row(vr.tag)])?.kind,'conflict');
  assert.equal(checkKernelUpdate(family,[vr],[row(vr.tag,{state:'unverified'})])?.kind,'indeterminate');
  assert.equal(checkKernelUpdate(family,[vr],[row(vr.tag),row('',{kernel:null,state:'unknown'})])?.kind,'indeterminate');
  assert.equal(checkKernelUpdate(family,[vr],[]),null);
});
test('Camoucat beta-only, unknown/mixed tracks and equal version aliases cannot become stable upgrade suggestions',()=>{
  const kernel:Kernel='camoucat';
  const ver=(tag:string,pre=false)=>version(tag,{kernel,prerelease:pre});
  const loc=(tag:string)=>row(tag,{kernel});
  assert.equal(checkKernelUpdate(kernel,[ver('v159.0-beta.54',true)],[loc('v158.0')])?.kind,'noStable');
  assert.equal(checkKernelUpdate(kernel,[ver('v159.0')],[loc('v160.0-beta.2')])?.kind,'indeterminate');
  assert.equal(checkKernelUpdate(kernel,[ver('v159.0.0'),ver('v159.0')],[loc('v158.0')])?.kind,'indeterminate');
  assert.equal(checkKernelUpdate(kernel,[ver('v159.0')],[loc('v158.0'),row('999.0.0.0')])?.kind,'available');
  assert.equal(checkKernelUpdate(kernel,[ver('v999999999999.0')],[loc('v158.0')])?.kind,'indeterminate');
});

test('installed footprint sums verified logical bytes exactly and preserves missing/corrupt/unattributed rows under family filters',async()=>{
  const {kernelFootprint,formatMiB}=await import('../src/kernelFootprint.ts');
  const a=row('1',{payloadBytes:Number.MAX_SAFE_INTEGER}),b=row('2',{payloadBytes:Number.MAX_SAFE_INTEGER}),c=row('3',{kernel:'camoucat',payloadBytes:1048576}),d=row('4',{state:'corrupt',payloadBytes:1000});
  const unknown=row('',{kernel:null,state:'unknown'}),old=row('5');
  assert.deepEqual(kernelFootprint([a,b,c,d,unknown,old],family),{bytes:2n*BigInt(Number.MAX_SAFE_INTEGER),measured:2,unknown:3});
  assert.deepEqual(kernelFootprint([a,b,c,d,unknown,old],'camoucat'),{bytes:1048576n,measured:1,unknown:1});
  assert.deepEqual(kernelFootprint([d,unknown],'all'),{bytes:0n,measured:0,unknown:2});
  assert.equal(formatMiB(1572864n),'1.5 MiB');
});
