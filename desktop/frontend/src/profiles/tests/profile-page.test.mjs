/** Builds the actual isolated component and exercises interactions in a DOM runtime.
 * No test data are referenced by desktop startup, and no Wails/native verification is implied. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';
const fixture = fileURLToPath(new URL('./fixture.tsx',import.meta.url));
const result=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry:fixture,formats:['iife'],name:'ProfileFixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(result)?result[0]:result).output.find(x=>x.type==='chunk').code;
const id=n=>n.toString(16).padStart(32,'0');
const group={id:id(501),name:'Example Project',revision:1};
const makeProfile=(n,extra={})=>({id:id(n),name:'Example window '+n,groupId:group.id,family:'chromium',version:'150.0.1',revision:1,dataDirId:'/private/user/data',path:'SECRET_PATH',...extra});
async function until(fn){
  for(let i=0;i<150;i++){if(fn())return;await delay(10);}
  assert.fail('View failed to reach expected state');
}
function setup(t,props){
  const d=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w=d.window;w.eval(bundle);
  const root=w.document.querySelector('#app').shadowRoot;
  const open=(next)=>w.renderProfileFixture(next);
  t.after(()=>{w.unmountProfileFixture();w.close()});
  open(props);
  return {root,open,query:(q)=>root.querySelector(q),buttons:()=>Array.from(root.querySelectorAll('button'))};
}
test('No runtime list service, no fabricated records or counts',async t=>{
  const ui=setup(t,{section:'profiles',locale:'en'});
  await until(()=>ui.query('[role=status]'));
  assert.match(ui.query('[role=status]').textContent,/unavailable/);
  assert.match(ui.query('.ob-rec-footer').textContent,/Total —/);
  assert.equal(ui.query('.ob-rec-table tbody').children.length,0);
  assert(ui.query('[aria-label=Refresh]').disabled);
});
test('Profile list search, pagination, group filter, privacy projection and unavailable controls',async t=>{
  const u=setup(t,{section:'profiles',locale:'en',binding:{ListProfiles:async()=>Array.from({length:12},(_,i)=>makeProfile(i+1)),ListGroups:async()=>[group]}});
  await until(()=>u.query('.ob-rec-table tbody')?.children.length===10);
  assert.equal(u.root.querySelector('tbody tr th').textContent,'Example window 1Chromium 150.0.1');
  assert.doesNotMatch(u.root.innerHTML,/SECRET_PATH|private\/user\/data/);
  assert(u.buttons().find(b=>b.textContent==='Open Profile').disabled);
  assert(u.buttons().find(b=>b.textContent==='Quick Create').disabled);
  u.buttons().find(b=>b.textContent==='Next').click();await until(()=>u.query('tbody').children.length===2);
  const filter=u.query('[aria-label="Filter by project"]');filter.value='';filter.dispatchEvent(new filter.ownerDocument.defaultView.Event('change',{bubbles:true}));
  await until(()=>u.query('.ob-rec-empty')?.textContent==='No matching results');
  filter.value='*';filter.dispatchEvent(new filter.ownerDocument.defaultView.Event('change',{bubbles:true}));
  await until(()=>u.query('tbody').children.length===10);
  const input=u.query('input');
  // Dispatch a real input update; use the prototype setter to bypass React's value tracker.
  Object.getOwnPropertyDescriptor(input.ownerDocument.defaultView.HTMLInputElement.prototype,'value').set.call(input,'window 12');
  input.dispatchEvent(new input.ownerDocument.defaultView.Event('input',{bubbles:true}));
  await until(()=>u.query('tbody').children.length===1);
  assert.match(u.query('tbody').textContent,/Example window 12/);
});
test('Project counts and read-only group detail, stale errors, unknown group and refresh recovery',async t=>{
  let fail=false, groups=[group]; const binding={ListProfiles:async()=>[makeProfile(1),makeProfile(2,{groupId:''})],ListGroups:async()=>{if(fail)throw Error('/private/credentials');return groups}};
  const u=setup(t,{section:'groups',locale:'en',binding});
  await until(()=>u.query('tbody tr'));
  assert.equal(u.query('tbody tr td:nth-child(3)').textContent,'1');
  u.buttons().find(b=>b.textContent==='View details').click();
  await until(()=>u.query('[aria-label="Profile Management"]'));
  assert.equal(u.query('tbody').children.length,1);
  fail=true;u.query('[aria-label=Refresh]').click();await until(()=>u.query('[role=alert]'));
  assert.match(u.query('[role=alert]').textContent,/last successfully/);
  assert.equal(u.query('tbody').children.length,1);
  assert.doesNotMatch(u.root.innerHTML,/private\/credentials/);
  fail=false;groups=[];
  u.query('[aria-label=Refresh]').click();await until(()=>u.query('[role=status]')?.textContent==='Project unavailable');
  assert.match(u.query('tbody').textContent,/Project unavailable/);
  u.buttons().find(b=>b.textContent==='Back to projects').click();
  await until(()=>u.query('.ob-rec-empty')?.textContent==='No projects');
});
test('Binding swap and late old response, invalid duplicate DTO and recovery',async t=>{
  let resolveOld; const old={ListProfiles:()=>new Promise(r=>{resolveOld=r}),ListGroups:async()=>[group]};
  const u=setup(t,{section:'profiles',locale:'en',binding:old});
  await until(()=>resolveOld);
  const valid=makeProfile(99);let bad=true;
  const next={ListProfiles:async()=>bad?[valid,valid]:[valid],ListGroups:async()=>[group]};
  u.open({section:'profiles',locale:'en',binding:next});
  await until(()=>u.query('[role=alert]'));
  resolveOld([makeProfile(1)]);await delay(20);
  assert.equal(u.query('tbody').children.length,0);
  assert.match(u.query('[role=alert]').textContent,/Could not read/);
  bad=false;u.query('[aria-label=Refresh]').click();
  await until(()=>u.query('tbody').children.length===1);
  assert.match(u.query('tbody').textContent,/Example window 99/);
});
