import { test } from 'node:test'; import assert from 'node:assert/strict';
import { initial, parseCatalog, readCatalog, reducer, type Kernel } from '../src/catalog.ts';
const family:Kernel='camoucat';
const row = (tag:string,prerelease:boolean) => ({kernel:family,tag,publishedAt:'2027-01-01T00:00:00Z',prerelease,asset:{id:12,name:'example.zip',url:'https://example.invalid/test',size:4,format:'zip',sha256:'0'.repeat(64)}});
test('bindings are used and results retain original ordering',async()=>{
 const rows=[row('beta',true),row('stable',false)]; let arg='';
 assert.deepEqual(await readCatalog(family,{async ListKernelVersions(id){arg=id;return rows}}),rows);assert.equal(arg,family);
 await assert.rejects(readCatalog(family,undefined),/host/);
 await assert.rejects(readCatalog(family,{async ListKernelVersions(){throw Error('offline')}}),/offline/);
});
test('reject malformed, wrong-kernel, duplicate and oversized results',()=>{
 for(const x of [{},[row('',false)],[{...row('a',false),kernel:'fingerprint-chromium'}],Array(11).fill(row('v2',false)),[row('a',false),row('a',true)]])assert.throws(()=>parseCatalog(x,family));
 assert.deepEqual(parseCatalog(null,family),[]);
});
test('stale successful and failed requests cannot overwrite a new engine',()=>{
 const first=reducer(initial,{type:'begin',serial:1});
 const second=reducer(first,{type:'family',family,serial:2});
 assert.equal(reducer(second,{type:'ok',serial:1,rows:[]}),second);
 assert.equal(reducer(second,{type:'error',serial:1,error:'stale'}),second);
});
test('select stable by default, require explicit opt-in for prereleases',()=>{
 const model=reducer(initial,{type:'family',family,serial:1});
 const a=row('beta',true),b=row('stable',false);
 const stable=reducer(model,{type:'ok',serial:1,rows:[a,b]});
 assert.equal(stable.selected,'stable');const beta=reducer(model,{type:'ok',serial:1,rows:[a]});
 assert.equal(beta.selected,'');assert.equal(reducer(beta,{type:'select',tag:'beta'}).selected,'beta');
});
