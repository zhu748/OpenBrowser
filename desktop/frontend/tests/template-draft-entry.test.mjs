// Actual production entry + Wails wrappers with an authorized local-only
// synthetic native catalog. Opening a draft must not create or launch.
import {evaluateBuiltEntry} from './evaluate-built-entry.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM,VirtualConsole} from 'jsdom';

const html=await fs.readFile('dist/index.html','utf8');
const parsed=new JSDOM(html),asset=parsed.window.document.querySelector('script[type=module]').getAttribute('src');
parsed.window.close();
const js=await fs.readFile(path.join('dist',asset),'utf8');
const id='c'.repeat(32),projectID='b'.repeat(32),digest='a'.repeat(64),otherDigest='d'.repeat(64);
const time='2027-01-01T00:00:00Z',next='2027-01-01T00:01:00Z';
const template=(extra={})=>({id,name:'Template-only title',remark:'Template-only private remark',family:'chromium',version:'150.0.1.2',
  kernelDigest:digest,preferences:{schema:1,uiLanguage:'unchanged',uiTheme:'unchanged'},generationStatus:'not-checked',revision:1,createdAt:time,updatedAt:time,...extra});
const generation={kernel:'fingerprint-chromium',tag:'150.0.1.2',sha256:digest,state:'verified',prereleaseKnown:true,prerelease:false};
const other={...generation,tag:'150.0.1.3',sha256:otherDigest};
async function until(p,label='expected production state'){for(let i=0;i<200;i++){if(p())return;await delay(10)}assert.fail(label)}
function setup(t,overrides={}){
  const errors=[],vc=new VirtualConsole();vc.on('jsdomError',e=>errors.push(e));
  const d=new JSDOM(html,{url:'https://fixture.invalid',pretendToBeVisual:true,runScripts:'outside-only',virtualConsole:vc}),w=d.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
  Object.defineProperty(w.navigator,'language',{value:'en-US'});
  const calls=[],rows=[];
  let current=template(),inventory=[generation,other];
  const base={
    ListKernelVersions:async()=>[],ListGroups:async()=>[{id:projectID,name:'Project choice',revision:1}],ListProfiles:async()=>rows.slice(),
    ListInstalledKernels:async()=>inventory, ListPreviewTemplates:async()=>[current],GetPreviewTemplate:async()=>current,
    CreatePreviewProfile:async(name,groupId,family,version,kernelDigest)=>{
      const profile={id:'e'.repeat(32),name,groupId,family,version,kernelDigest,revision:1,remark:'',favorite:false,archived:false,openBlankPage:false};
      rows.push(profile);return {profile,durabilityUncertain:false};
    },
    StartPreviewProfile:()=>assert.fail('must not launch'),StopPreviewProfile:()=>assert.fail('must not stop')
  };
  const native=Object.fromEntries(Object.entries({...base,...overrides}).filter(([,fn])=>typeof fn==='function').map(([name,fn])=>[name,(...args)=>{calls.push([name,...args]);return fn(...args)}]));
  w.go={main:{App:native}};evaluateBuiltEntry(w,js);
  t.after(()=>{w.close();assert.deepEqual(errors,[])});
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s);
  const button=(scope,label)=>[...q(scope).querySelectorAll('button')].find(b=>b.textContent.trim()===label);
  const click=b=>{assert(b);assert(!b.disabled,b.textContent);b.click()};
  const setName=value=>{const x=q('#ob-draft-name');Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(x,value);x.dispatchEvent(new w.Event('input',{bubbles:true}));};
  const menu=async()=>{await until(()=>q('.ob-shell-menu-trigger')&&!q('.ob-shell-menu-trigger').disabled);
    click(q('.ob-shell-menu-trigger'));await until(()=>q('[data-shell-route=windowtemplates]'));
    click(q('[data-shell-route=windowtemplates]'));await until(()=>q('.ob-tpl-page li'));};
  const openDraft=async()=>{await menu();const b=button('.ob-tpl-page','Open New Window Draft');assert(b&&!b.disabled);b.click();b.click();
    await until(()=>q('#ob-draft-name')&&q('#ob-draft-generation')?.value);};
  const writes=()=>calls.filter(([n])=>/^(Create|Start|Stop|Update|Set)/.test(n));
  return {w,root,q,button,click,setName,menu,openDraft,calls,rows,writes,
    changeTemplate:x=>{current=x},changeInventory:x=>{inventory=x}};
}

test('Verified exact template opens the ordinary draft once, and only a later manual save creates a local profile',async t=>{
  const u=setup(t);
  await u.openDraft();
  assert.deepEqual(u.writes(),[]);
  assert.deepEqual(u.calls.filter(([n])=>n==='GetPreviewTemplate'),[['GetPreviewTemplate',id],['GetPreviewTemplate',id]]);
  assert.equal(u.q('#ob-draft-name').value,'');
  assert.equal(u.q('#ob-draft-group').value,'');
  const select=u.q('#ob-draft-generation');assert(select.disabled);
  assert.equal(select.options.length,2);assert.match(select.selectedOptions[0].textContent,/150\.0\.1\.2/);
  assert.doesNotMatch(u.q('[role=dialog]').textContent,/Template-only title|Template-only private remark|150\.0\.1\.3/);
  assert.match(u.q('[role=dialog]').textContent,/Template remarks, tags, browser settings and history are not copied/);
  u.setName('Manual window');const project=u.q('#ob-draft-group');project.value=projectID;project.dispatchEvent(new u.w.Event('change',{bubbles:true}));
  assert.deepEqual(u.writes(),[]);
  const save=u.button('[role=dialog]','Save');assert(!save.disabled);save.click();save.click();
  await until(()=>!u.q('[role=dialog]')&&u.rows.length===1);
  assert.deepEqual(u.writes(),[['CreatePreviewProfile','Manual window',projectID,'chromium','150.0.1.2',digest]]);
  assert.equal(u.calls.filter(([n])=>n==='GetPreviewTemplate').length,3);
  assert.equal(u.rows[0].remark,'');assert.equal(u.rows[0].openBlankPage,false);
});

test('Template revision racing the installed verification never opens a draft or creates anything',async t=>{
  let gets=0;
  const u=setup(t,{GetPreviewTemplate:async()=>++gets===1?template():template({revision:2,updatedAt:next})});
  await u.menu();u.click(u.button('.ob-tpl-page','Open New Window Draft'));
  await until(()=>u.q('.ob-tpl-alert')?.textContent.includes('template changed'));
  assert.equal(gets,2);assert.equal(u.q('#ob-draft-name'),null);assert.deepEqual(u.writes(),[]);
});

test('Corrupt, removed and ambiguous exact generation are refused without profile creation',async t=>{
  for(const installed of [[{...generation,state:'corrupt'}],[other],[generation,{...generation,state:'corrupt'}]]){
    const u=setup(t,{ListInstalledKernels:async()=>installed});
    await u.menu();u.click(u.button('.ob-tpl-page','Open New Window Draft'));
    await until(()=>u.q('.ob-tpl-alert')?.textContent.includes('exact installed kernel is unavailable'));
    assert.equal(u.q('#ob-draft-name'),null);assert.deepEqual(u.writes(),[]);
  }
});

test('Kernel disappearing between verified handoff and normal editor load blocks saving',async t=>{
  let gets=0;
  const u=setup(t,{GetPreviewTemplate:async()=>{gets++;return template();},ListInstalledKernels:async()=>gets>=2?[other]:[generation,other]});
  await u.menu();u.click(u.button('.ob-tpl-page','Open New Window Draft'));
  await until(()=>u.q('[role=dialog]')?.textContent.includes('exact kernel for this template is unavailable'));
  u.setName('Will not save');assert(u.button('[role=dialog]','Save').disabled);
  assert.equal(u.q('#ob-draft-generation').value,'');assert.deepEqual(u.writes(),[]);
  u.click(u.button('[role=dialog]','Cancel'));await until(()=>!u.q('[role=dialog]'));
  assert.deepEqual(u.writes(),[]);
});

test('Stale template at explicit save is rejected; cancel and revisiting old routes never replay',async t=>{
  const u=setup(t);await u.openDraft();
  u.changeTemplate(template({revision:2,updatedAt:next}));
  u.setName('Stale draft');u.click(u.button('[role=dialog]','Save'));
  await until(()=>u.q('[role=dialog]')?.textContent.includes('No profile was created'));
  assert(u.button('[role=dialog]','Save').disabled);assert.deepEqual(u.writes(),[]);
  u.click(u.button('[role=dialog]','Cancel'));await until(()=>!u.q('[role=dialog]'));
  await u.menu();u.click(u.q('[data-shell-route=profiles]'));
  await until(()=>u.q('[data-shell-route=profiles]').getAttribute('aria-current')==='page');
  assert.equal(u.q('[role=dialog]'),null);assert.deepEqual(u.writes(),[]);
});

test('Earlier partial native host preserves disabled template Apply action and no hidden work',async t=>{
  const u=setup(t,{CreatePreviewProfile:undefined});
  await u.menu();const b=u.button('.ob-tpl-page','Apply Template');
  assert(b?.disabled);b.click();await delay(30);
  assert.deepEqual(u.writes(),[]);assert.equal(u.calls.filter(([n])=>n==='GetPreviewTemplate').length,0);
});


test('Leaving profiles before a pending ordinary draft can open abandons the template handoff',async t=>{
  let release;const waiting=new Promise(r=>{release=r});
  const u=setup(t,{ListProfiles:()=>waiting});
  await u.menu();u.click(u.button('.ob-tpl-page','Open New Window Draft'));
  await until(()=>u.q('[data-shell-route=profiles]').getAttribute('aria-current')==='page');
  assert.equal(u.q('#ob-draft-name'),null);
  u.click(u.q('[data-shell-route=kernels]'));await until(()=>u.q('[data-shell-route=kernels]').getAttribute('aria-current')==='page');
  release([]);await delay(30);u.click(u.q('[data-shell-route=profiles]'));
  await until(()=>u.q('.ob-records')&&u.q('[data-shell-route=profiles]').getAttribute('aria-current')==='page');
  await delay(30);assert.equal(u.q('#ob-draft-name'),null);assert.deepEqual(u.writes(),[]);
  // A later deliberate template choice gets a new sequence and opens.
  await u.openDraft();assert.deepEqual(u.writes(),[]);
  u.click(u.button('[role=dialog]','Cancel'));
});
