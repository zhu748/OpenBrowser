import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM,VirtualConsole} from 'jsdom';
import {evaluateBuiltEntry} from '../../../tests/evaluate-built-entry.mjs';
import {metadataSQLiteLabels} from '../metadataSQLiteLabels.ts';
import {parseMetadataSQLiteCheck} from '../metadataSQLiteCheck.ts';
const html=await fs.readFile('dist/index.html','utf8');
const parsed=new JSDOM(html),asset=parsed.window.document.querySelector('script[type=module]')?.getAttribute('src');assert(asset);
const js=await fs.readFile(path.join('dist',asset),'utf8');parsed.window.close();
const verified={status:'verified',sourceSchema:2,targetSchema:1,counts:{activeProfiles:3,archivedProfiles:1,groups:2,retiredDirectories:4,groupImportBatches:1,groupImportRows:2,profileImports:1}};
async function until(f){for(let i=0;i<200;i++){if(f())return;await delay(10)}assert.fail('UI did not settle')}
async function open(t,method,locale='en-US'){
 const errors=[],console=new VirtualConsole();console.on('jsdomError',e=>errors.push(e));
 const dom=new JSDOM(html,{url:'https://fixture.invalid/',runScripts:'outside-only',pretendToBeVisual:true,virtualConsole:console}),w=dom.window;
 w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:locale});
 let calls=[];
 w.go={main:{App:{ListKernelVersions:async()=>[],SelectPreviewMigrationPlan:async()=>{throw Error('Unexpected picker')},...(method?{CheckPreviewMetadataSQLite:(...args)=>{calls.push(args);return method()}}:{})}}};
 evaluateBuiltEntry(w,js);const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s);
 t.after(()=>{w.close();assert.deepEqual(errors,[])});
 await until(()=>q('.ob-shell-menu-trigger'));q('.ob-shell-menu-trigger').click();await until(()=>q('[data-shell-route=migration]'));q('[data-shell-route=migration]').click();
 const panel=()=>q('[aria-labelledby=ob-mi-sqlite-title]'),button=()=>panel()?.querySelector('button');
 await until(button);
 return {q,panel,button,calls,w};
}
test('Exact anonymous DTO refuses surplus data, wrong schema, unsafe counts and false successes',()=>{
 assert.deepEqual(parseMetadataSQLiteCheck(verified),verified);
 for(const status of ['busy','changed','unavailable'])assert.deepEqual(parseMetadataSQLiteCheck({status}),{status});
 for(const invalid of [{...verified,name:'secret'},{...verified,sourceSchema:1},{...verified,counts:{...verified.counts,activeProfiles:10000}},{...verified,counts:{...verified.counts,groupImportRows:0}},{...verified,counts:{...verified.counts,groupImportRows:NaN}},{...verified,counts:{...verified.counts,privateID:'abc'}},{status:'busy',counts:verified.counts},{status:'verified'},{status:'unknown'}])assert.throws(()=>parseMetadataSQLiteCheck(invalid));
});
test('Built production entry checks only on explicit no-argument click, locks double click and clears prior result on failure',async t=>{
 let resolve,first=new Promise(r=>resolve=r),next=first;const u=await open(t,()=>next);
 const copy=metadataSQLiteLabels('en');assert.deepEqual(u.calls,[]);
 assert.match(u.panel().textContent,/No database or backup is written/);
 u.button().click();u.button().click();await until(()=>u.button().disabled);
 assert.deepEqual(u.calls,[[]]);assert(!u.q('.ob-shell-menu-trigger').disabled);assert(u.q('#ob-mi-confirm').disabled);
 resolve(verified);await until(()=>u.panel().textContent.includes(copy.verified));assert(!u.button().disabled);
 assert.match(u.panel().textContent,/Source \/ candidate schema: 2 \/ 1/);
 next=Promise.resolve({status:'changed'});u.button().click();await until(()=>u.panel().textContent.includes(copy.changed));assert(!u.panel().textContent.includes(copy.verified));assert.equal(u.panel().querySelectorAll('dd').length,0);
 assert.deepEqual(u.calls,[[],[]]);
 next=Promise.reject(Error('failure'));u.button().click();await until(()=>u.panel().textContent.includes(copy.failed));assert.equal(u.calls.length,3);
});
test('Unsupported host cannot request a check',async t=>{
 const u=await open(t,undefined);assert(u.button().disabled);u.button().click();assert.equal(u.calls.length,0);assert.match(u.panel().textContent,/does not support/);
});
for(const lang of ['zh-CN','ru-RU'])test('Built entry presents localized metadata-only scope: '+lang,async t=>{
 const copy=metadataSQLiteLabels(lang);const u=await open(t,async()=>({status:'busy'}),lang);
 assert.equal(u.button().textContent,copy.check);assert.ok(u.panel().textContent.includes(copy.scope));u.button().click();await until(()=>u.panel().textContent.includes(copy.busy));assert.deepEqual(u.calls,[[]]);
});

test('Navigation stays available during a read-only check; late prior receipt never survives a route remount',async t=>{
 let resolve;const first=new Promise(r=>resolve=r);let current=first;const u=await open(t,()=>current);
 const copy=metadataSQLiteLabels('en');u.button().click();await until(()=>u.button().disabled);
 assert(!u.q('.ob-shell-menu-trigger').disabled);
 u.q('.ob-shell-menu-trigger').click();await until(()=>u.q('[data-shell-route=kernels]'));u.q('[data-shell-route=kernels]').click();
 await until(()=>!u.panel());assert.equal(u.calls.length,1);
 u.q('.ob-shell-menu-trigger').click();await until(()=>u.q('[data-shell-route=migration]'));u.q('[data-shell-route=migration]').click();
 await until(()=>u.panel()&&!u.button().disabled);
 resolve(verified);await delay(50);assert(!u.panel().textContent.includes(copy.verified));
 current=Promise.resolve({status:'busy'});u.button().click();await until(()=>u.panel().textContent.includes(copy.busy));assert.deepEqual(u.calls,[[],[]]);
});
