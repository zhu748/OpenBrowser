import {evaluateBuiltEntry} from './evaluate-built-entry.mjs';
// Actual built entry, synthetic native transport: operation counts and DOM
// presence only. Not a wall-clock, native performance, or pixel measurement.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM,VirtualConsole} from 'jsdom';
const html=await fs.readFile('dist/index.html','utf8');
const doc=new JSDOM(html),asset=doc.window.document.querySelector('script[type=module]').getAttribute('src');doc.window.close();
const js=await fs.readFile(path.join('dist',asset),'utf8');
const id=n=>n.toString(16).padStart(32,'0');
const group={id:id(1),name:'Synthetic group',revision:1};
const profile=(n,extra={})=>({id:id(n+2),name:`Synthetic profile ${n}`,groupId:group.id,family:'chromium',version:'150.0.1.0',kernelDigest:'a'.repeat(64),revision:1,...extra});
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}}
async function until(fn){for(let i=0;i<200;i++){if(fn())return;await delay(10)}assert.fail('Expected startup/navigation state missing')}
function fixture(overrides={}){
  const calls=[],unexpected=()=>{throw Error('Unexpected synthetic native operation')};
  const defaults={ListKernelVersions:unexpected,ListInstalledKernels:async()=>[],BeginKernelInstall:unexpected,GetKernelInstallStatus:unexpected,CancelKernelInstall:unexpected,ListProfiles:async()=>[profile(1),profile(2)],ListGroups:async()=>[group],ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>[],StartPreviewProfile:unexpected,StopPreviewProfile:unexpected,CreatePreviewProfile:unexpected,RenamePreviewProfile:unexpected,CreatePreviewGroup:unexpected,RenamePreviewGroup:unexpected,GetPreviewSettings:async()=>({theme:'light',locale:'en',revision:1}),UpdatePreviewSettings:unexpected,GetPreviewLocalAPIStatus:async()=>({enabled:false,readOnly:true}),EnablePreviewLocalAPI:unexpected,DisablePreviewLocalAPI:unexpected};
  const binding=Object.fromEntries(Object.entries({...defaults,...overrides}).map(([name,fn])=>[name,(...args)=>{calls.push([name,...args]);return fn(...args)}]));
  return {binding,calls,count:name=>calls.filter(c=>c[0]===name).length};
}
async function open(t,binding){
  const errors=[],console=new VirtualConsole();console.on('jsdomError',e=>errors.push(e));
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid',virtualConsole:console}),w=dom.window;
  // Controlled monotonic clock proves expiry without CI timing assumptions.
  let now=100;Object.defineProperty(w.performance,'now',{value:()=>now});
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});w.go={main:{App:binding}};evaluateBuiltEntry(w,js);
  const host=w.document.getElementById('app'),root=host.shadowRoot,q=s=>root.querySelector(s);
  await until(()=>q('#kernel-title'));t.after(()=>{w.close();assert.deepEqual(errors,[])});
  async function nav(route){const button=q(`[data-shell-route="${route}"]`);assert(button&&!button.disabled,route);button.click();await until(()=>button.getAttribute('aria-current')==='page')}
  async function menu(route){const button=q('.ob-shell-menu-trigger');assert(!button.disabled);button.click();await until(()=>q(`[data-shell-route="${route}"]`));q(`[data-shell-route="${route}"]`).click();await until(()=>button.getAttribute('aria-current')==='page'&&!q('[role=menu]'))}
  return {w,host,root,q,nav,menu,advance:n=>now+=n,stat:name=>q(`[data-stat="${name}"] strong`)?.textContent,button:(scope,label)=>[...q(scope).querySelectorAll('button')].find(b=>b.textContent.trim()===label||b.getAttribute('aria-label')===label)};
}
test('Startup observes six native reads without hidden record/appearance/API views; immediate record route changes share the successful snapshot',async t=>{
  let rows=[profile(1),profile(2)],nextRead;const f=fixture({ListProfiles:async()=>nextRead?nextRead.promise:rows});const u=await open(t,f.binding);
  await until(()=>u.stat('profiles')==='2'&&u.stat('running')==='0');
  assert.equal(u.q('.ob-records'),null);assert.equal(u.q('.ob-appearance'),null);assert.equal(u.q('.ob-localapi'),null);
  assert.deepEqual(f.calls.map(c=>c[0]).sort(),['GetPreviewSettings','ListGroups','ListInstalledKernels','ListPreviewProcesses','ListPreviewRecoveries','ListProfiles'].sort());
  await u.nav('profiles');await until(()=>u.q('.ob-rec-table tbody')?.children.length===2);assert.equal(f.count('ListProfiles'),1);assert.equal(f.count('ListGroups'),1);
  await u.nav('groups');await until(()=>u.q('.ob-rec-group-header'));await u.nav('profiles');assert.equal(f.count('ListProfiles'),1);assert.equal(f.count('ListGroups'),1);
  // Explicit refresh cannot reuse even a very recent observation.
  u.q('.ob-records [aria-label="Refresh"]').click();await until(()=>f.count('ListProfiles')===2&&u.q('.ob-rec-table-scroll')?.getAttribute('aria-busy')==='false');assert.equal(f.count('ListGroups'),2);
  // The bounded window has expired. A real transition now reads again;
  // prior rows may be visible while loading but not current/editable/counts.
  nextRead=deferred();u.advance(2100);await u.nav('groups');await until(()=>f.count('ListProfiles')===3&&u.q('.ob-rec-table-scroll')?.getAttribute('aria-busy')==='true'&&u.stat('profiles')==='—');
  assert(u.button('.ob-records','Edit project name').disabled);assert.match(u.q('.ob-records [role=status]').textContent,/Loading/i);
  nextRead.reject(Error('/private/stale-snapshot'));await until(()=>u.q('.ob-records [role=alert]'));assert(u.button('.ob-records','Edit project name').disabled);assert.doesNotMatch(u.root.innerHTML,/private\/stale-snapshot/);assert.equal(u.stat('profiles'),'—');
  nextRead=undefined;rows=[profile(1)];u.q('.ob-records [aria-label="Refresh"]').click();await until(()=>u.stat('profiles')==='1'&&u.q('.ob-rec-table-scroll')?.getAttribute('aria-busy')==='false');assert.equal(f.count('ListProfiles'),4);assert.equal(f.count('ListGroups'),4);assert.equal(f.count('ListPreviewRecoveries'),1);assert.equal(f.count('ListPreviewProcesses'),1);
});
test('Navigating during a pending initial metadata read coalesces it and publishes only its actual result',async t=>{
  const first=deferred(),f=fixture({ListProfiles:()=>first.promise});const u=await open(t,f.binding);
  await until(()=>f.count('ListProfiles')===1);assert.equal(u.stat('profiles'),'—');assert.equal(u.q('.ob-records'),null);
  await u.nav('groups');await until(()=>u.q('.ob-rec-table-scroll')?.getAttribute('aria-busy')==='true');await u.nav('profiles');assert.equal(f.count('ListProfiles'),1);assert.equal(f.count('ListGroups'),1);assert(u.button('.ob-records','Quick Create').disabled);
  first.resolve([profile(7)]);await until(()=>u.stat('profiles')==='1'&&u.q('.ob-rec-table tbody')?.textContent.includes('Synthetic profile 7'));assert.equal(f.count('ListProfiles'),1);assert.equal(f.count('ListGroups'),1);assert(!u.button('.ob-records','Quick Create').disabled);
});
test('First-visit appearance draft stays unsaved across navigation; API view unmount never reveals a token on return',async t=>{
  let enabled=false;const token='A'.repeat(43),status=()=>enabled?{enabled:true,address:'127.0.0.1:49152',readOnly:true}:{enabled:false,readOnly:true};
  const f=fixture({GetPreviewLocalAPIStatus:async()=>({...status(),token}),EnablePreviewLocalAPI:async()=>{enabled=true;return {status:status(),token}},DisablePreviewLocalAPI:async()=>{enabled=false}}),u=await open(t,f.binding);
  await until(()=>f.count('GetPreviewSettings')===1);assert.equal(u.q('.ob-appearance'),null);assert.equal(u.q('.ob-localapi'),null);assert.equal(f.count('GetPreviewLocalAPIStatus'),0);
  await u.menu('appearance');await until(()=>u.q('#ob-ap-theme')?.value==='light');const select=u.q('#ob-ap-theme');select.value='dark';select.dispatchEvent(new u.w.Event('change',{bubbles:true}));await until(()=>!u.button('.ob-appearance','Save').disabled);assert.equal(u.host.dataset.theme,'light');assert.equal(f.count('UpdatePreviewSettings'),0);
  await u.nav('kernels');assert(u.q('.ob-appearance').closest('[hidden]'));await u.menu('appearance');assert.equal(u.q('#ob-ap-theme').value,'dark');assert.equal(f.count('UpdatePreviewSettings'),0);assert.equal(f.count('GetPreviewSettings'),1);
  await u.nav('localapi');await until(()=>u.button('.ob-localapi','Enable read-only API')&&!u.button('.ob-localapi','Enable read-only API').disabled);assert.equal(f.count('GetPreviewLocalAPIStatus'),1);assert(!u.root.textContent.includes(token));u.button('.ob-localapi','Enable read-only API').click();await until(()=>u.q('[data-localapi-token]')?.textContent===token&&!u.q('.ob-shell-menu-trigger').disabled);
  await u.nav('kernels');assert.equal(u.q('.ob-localapi'),null);assert(!u.root.textContent.includes(token));assert(!u.root.innerHTML.includes(token));await u.nav('localapi');await until(()=>u.q('.ob-la-no-token'));assert.equal(f.count('GetPreviewLocalAPIStatus'),2);assert.equal(f.count('EnablePreviewLocalAPI'),1);assert(!u.root.textContent.includes(token));
});

const atomicProfile=(n,extra={})=>profile(n,{archived:false,favorite:false,remark:'',...extra});
const atomic=(profiles=[atomicProfile(1),atomicProfile(2)],groups=[group])=>({profiles,groups,consistency:'atomic'});
test('Modern desktop uses five initial native reads instead of six, one active metadata snapshot and no legacy split or archive scan',async t=>{
 let response=atomic(),pending;
 const f=fixture({GetPreviewProfileSnapshot:async()=>pending?pending.promise:response,ListArchivedPreviewProfiles:async()=>[]});const u=await open(t,f.binding);
 await until(()=>u.stat('profiles')==='2'&&u.stat('running')==='0');
 assert.equal(u.q('.ob-records'),null);assert.equal(u.q('.ob-appearance'),null);assert.equal(u.q('.ob-localapi'),null);
 assert.deepEqual(f.calls.map(c=>c[0]).sort(),['GetPreviewSettings','GetPreviewProfileSnapshot','ListInstalledKernels','ListPreviewProcesses','ListPreviewRecoveries'].sort());
 assert.equal(f.count('ListProfiles'),0);assert.equal(f.count('ListGroups'),0);assert.equal(f.count('ListArchivedPreviewProfiles'),0);
 await u.nav('profiles');await until(()=>u.q('tbody')?.children.length===2);await u.nav('groups');await until(()=>u.q('.ob-rec-group-header'));await u.nav('profiles');
 assert.equal(f.count('GetPreviewProfileSnapshot'),1);assert.equal(f.count('ListArchivedPreviewProfiles'),0);
 u.q('.ob-records [aria-label="Refresh"]').click();await until(()=>f.count('GetPreviewProfileSnapshot')===2&&u.q('.ob-rec-table-scroll')?.getAttribute('aria-busy')==='false');
 pending=deferred();u.advance(2100);await u.nav('groups');await until(()=>f.count('GetPreviewProfileSnapshot')===3&&u.stat('profiles')==='—'&&u.q('.ob-rec-table-scroll')?.getAttribute('aria-busy')==='true');
 pending.resolve({...atomic(),groups:null});await until(()=>u.q('.ob-records [role=alert]'));assert.equal(u.stat('profiles'),'—');assert(u.button('.ob-records','Edit project name').disabled);assert.equal(f.count('ListProfiles'),0);assert.equal(f.count('ListGroups'),0);
 pending=undefined;response=atomic([atomicProfile(7)]);u.q('.ob-records [aria-label="Refresh"]').click();await until(()=>u.stat('profiles')==='1'&&u.q('.ob-rec-table-scroll')?.getAttribute('aria-busy')==='false');
 assert.equal(f.count('GetPreviewProfileSnapshot'),4);assert.equal(f.count('ListProfiles'),0);assert.equal(f.count('ListGroups'),0);assert.equal(f.count('ListArchivedPreviewProfiles'),0);assert.equal(f.count('ListPreviewProcesses'),1);assert.equal(f.count('ListPreviewRecoveries'),1);
});
test('Getter-only desktop coalesces pending startup across routes, no fallback on transport failure, recovers only after explicit read',async t=>{
 const first=deferred();let pending=first;
 const f=fixture({GetPreviewProfileSnapshot:async()=>pending?pending.promise:atomic([atomicProfile(9)])});
 delete f.binding.ListProfiles;delete f.binding.ListGroups;
 const u=await open(t,f.binding);await until(()=>f.count('GetPreviewProfileSnapshot')===1);assert.equal(u.stat('profiles'),'—');assert.equal(u.q('.ob-records'),null);
 await u.nav('groups');await until(()=>u.q('.ob-rec-table-scroll')?.getAttribute('aria-busy')==='true');await u.nav('profiles');assert.equal(f.count('GetPreviewProfileSnapshot'),1);assert(u.button('.ob-records','Quick Create').disabled);
 first.reject(Error('/private/atomic-rejected'));await until(()=>u.q('.ob-records [role=alert]'));assert.equal(u.stat('profiles'),'—');assert.doesNotMatch(u.root.innerHTML,/private\/atomic-rejected/);assert.equal(f.count('GetPreviewProfileSnapshot'),1);
 pending=undefined;u.q('.ob-records [aria-label="Refresh"]').click();await until(()=>u.stat('profiles')==='1'&&u.q('tbody')?.textContent.includes('Synthetic profile 9'));
 assert.equal(f.count('GetPreviewProfileSnapshot'),2);assert.equal(f.count('ListProfiles'),0);assert.equal(f.count('ListGroups'),0);
});
