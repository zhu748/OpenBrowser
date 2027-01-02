/** Production entry, synthetic Wails DTOs only; no browser or network. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM,VirtualConsole} from 'jsdom';
import {evaluateBuiltEntry} from '../../../tests/evaluate-built-entry.mjs';
const dist=process.env.OPENBROWSER_FIELD_SEARCH_DIST??'dist';
const html=await fs.readFile(path.join(dist,'index.html'),'utf8');
const parsed=new JSDOM(html);
const js=await fs.readFile(path.join(dist,parsed.window.document.querySelector('script[type=module]').getAttribute('src')),'utf8');parsed.window.close();
const id=c=>c.repeat(32);
const group={id:id('a'),name:'Project 北京 Team',revision:1},other={id:id('d'),name:'Other Team',revision:1};
const row=(c,name,groupId,remark,version,previewNumber)=>({id:id(c),name,groupId,remark,version,previewNumber,family:'chromium',kernelDigest:'f'.repeat(64),revision:1,favorite:false,archived:false,openBlankPage:false});
const a=row('b','Alpha 中文',group.id,'Local 备注 Work','158.0.1',12);
const b=row('c','Other local',other.id,'Alpha 中文','159.0.1',13);
const c=row('e','Ungrouped','', '', '160.0.1',14);
const catalogRow=(p,tags=[])=>({id:p.id,tags,tagRevision:tags.length?1:0,lastOpenedUTC:''});
async function until(fn,label){for(let i=0;i<200;i++){if(fn())return;await delay(10)}assert.fail(label??'Expected production field search result')}
async function open(t,bindings,expected){
  const calls=[],errors=[],console=new VirtualConsole();
  console.on('jsdomError',e=>errors.push(e));
  const dom=new JSDOM(html,{url:'https://fixture.invalid/',runScripts:'outside-only',pretendToBeVisual:true,virtualConsole:console}),w=dom.window;
  t.after(()=>{w.close();assert.deepEqual(errors,[])});
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
  Object.defineProperty(w.navigator,'language',{value:'en-US'});
  const native={ListKernelVersions:async()=>[],...bindings};
  w.go={main:{App:Object.fromEntries(Object.entries(native).map(([key,fn])=>[key,(...args)=>{calls.push([key,...args]);return fn(...args)}]))}};
  evaluateBuiltEntry(w,js);
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s);
  await until(()=>q('[data-shell-route=profiles]'));q('[data-shell-route=profiles]').click();
  const names=()=>[...root.querySelectorAll('.ob-rec-table tbody .ob-rec-name')].map(n=>n.textContent);
  await until(()=>names().length===expected&&q('.ob-rec-search input'));
  await delay(100);
  const initialCalls=calls.length;
  const search=value=>{
    const e=q('.ob-rec-search input');
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(e,value);
    e.dispatchEvent(new w.Event('input',{bubbles:true}));
  };
  const check=async(query,want,total='Total '+want.length)=>{
    search(query);
    await until(()=>names().join('|')===want.join('|')&&q('.ob-rec-footer').textContent.includes(total),query);
    assert.equal(q('.ob-rec-search input').value,query);
  };
  const groupFilter=async value=>{
    let e=q('select[aria-label="Filter by project"]');if(!e){q('.ob-rec-filter-toggle')?.click();await until(()=>q('select[aria-label="Filter by project"]'));e=q('select[aria-label="Filter by project"]');}e.value=value;e.dispatchEvent(new w.Event('change',{bubbles:true}));
  };
  return {root,q,calls,initialCalls,names,check,groupFilter};
}

test('One explicit field matches only confirmed local metadata, with full spaced values and no requests/writes',async t=>{
  const raw={consistency:'atomic',profiles:[a,b,c],groups:[group,other],catalog:{source:'workspace-sqlite',rows:[catalogRow(a,['Tag 中文']),catalogRow(b),catalogRow(c)]}};
  const unexpected=()=>{throw Error('Unexpected write')};
  const u=await open(t,{GetPreviewProfileSnapshot:async()=>raw,SetPreviewProfileRemark:unexpected,SetPreviewProfileTags:unexpected},3);
  const all=[a.name,b.name,c.name];
  for(const [query,want] of [
    [' NAME:: alpha 中文 ',[a.name]],['name::Alpha 中文',[a.name]],['name::  ',all],
    ['note:: alpha 中文',[b.name]],['NOTE:: local 备注 work',[a.name]],['note::  ',all],
    ['project:: project 北京',[a.name]],['project::OTHER TEAM',[b.name]],['project:: '+group.id,[]],['project::  ',[a.name,b.name]],
    ['kernel:: 158.0 ',[a.name]],['kernel:: Chromium',[]],['kernel:: ',all],
    ['name::Alpha 中文 note::Local',[]],['name::does not match',[]],
    ['id::#12',[a.name]],[' ID:: 12 ',[a.name]],['id:: ',all],
    ['tag:: TAG 中文 ',[a.name]],['tag:: ',[a.name]],['Tag 中文',[]],
    ['alpha 中文',[a.name,b.name]],['Local 备注 Work',[a.name]],[' ',all]
  ]) await u.check(query,want);
  await u.groupFilter(group.id);await until(()=>u.names().join()===a.name);
  await u.check('project::Other Team',[]);
  await u.check('name::Alpha',[a.name]);
  await delay(100);
  assert.deepEqual(u.calls.slice(u.initialCalls),[],'local search and project filter must not issue reads or writes');
});

test('Missing note or exact kernel pin is unconfirmed, not an invented empty match; group IDs never become names',async t=>{
  const unknown={...a,groupId:id('9')};delete unknown.remark;delete unknown.kernelDigest;
  const u=await open(t,{ListProfiles:async()=>[unknown,b,c],ListGroups:async()=>[other]},3);
  await u.check('note:: Alpha',[],'Total —');
  assert.match(u.root.textContent,/selected search field is unconfirmed/i);
  await u.check('kernel::158',[],'Total —');
  assert.match(u.root.textContent,/selected search field is unconfirmed/i);
  await u.check('project::'+unknown.groupId,[]);
  await u.check('project::Other Team',[b.name]);
  await u.check('project:: ',[b.name]);
  await u.check('name::Alpha',[a.name]);
  await u.check('Alpha 中文',[a.name]);
  await delay(100);
  assert.deepEqual(u.calls.slice(u.initialCalls),[]);
});
