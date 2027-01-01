// Actual production entry and generated Wails bridge with synthetic local
// metadata. No installed browsers, external data or native store are changed.
import {evaluateBuiltEntry} from './evaluate-built-entry.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM,VirtualConsole} from 'jsdom';
const html=await fs.readFile('dist/index.html','utf8'),parsed=new JSDOM(html),asset=parsed.window.document.querySelector('script[type=module]')?.getAttribute('src');
assert(asset);const js=await fs.readFile(path.join('dist',asset),'utf8');parsed.window.close();
const time='2027-01-01T00:00:00Z',digest='a'.repeat(64),id='b'.repeat(32);
const template=(extra={})=>({id,name:'<b>Reviewed template</b>',remark:'Inert reference',family:'chromium',version:'158.0.1.2',kernelDigest:digest,
  revision:4,createdAt:time,updatedAt:time,preferences:{schema:1,uiLanguage:'unchanged',uiTheme:'unchanged'},generationStatus:'not-checked',...extra});
const selected=template(),other=template({id:'c'.repeat(32),name:'Other safe template',revision:1});
const windowRow={id:'d'.repeat(32),name:'Existing window from this reference',groupId:'',family:'chromium',version:'158.0.1.2',kernelDigest:digest,revision:1,remark:'Existing window note',favorite:false,archived:false,openBlankPage:false};
const receipt=(extra={})=>({id:selected.id,revision:selected.revision,name:selected.name,deleted:true,conflict:false,durabilityUncertain:false,...extra});
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}}
async function until(fn,label='Expected template deletion user state'){for(let i=0;i<200;i++){if(fn())return;await delay(10)}assert.fail(label)}
function fixture(overrides={},remove=[]){
  const calls=[],unexpected=()=>{throw Error('Unexpected mutation')};
  const defaults={ListKernelVersions:async()=>[],ListInstalledKernels:async()=>[],GetPreviewProfileSnapshot:async()=>({consistency:'atomic',profiles:[windowRow],groups:[]}),
    ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>[],ListPreviewTemplates:async()=>[selected,other],GetPreviewTemplate:async x=>x===id?selected:other,
    DeletePreviewTemplate:unexpected,CreatePreviewTemplate:unexpected,UpdatePreviewTemplate:unexpected,CreatePreviewProfile:unexpected,StartPreviewProfile:unexpected,StopPreviewProfile:unexpected,ArchivePreviewProfile:unexpected,BeginKernelInstall:unexpected};
  const binding=Object.fromEntries(Object.entries({...defaults,...overrides}).filter(([key])=>!remove.includes(key)).map(([key,fn])=>[key,(...args)=>{calls.push([key,...JSON.parse(JSON.stringify(args))]);return fn(...args)}]));
  return {binding,only:name=>calls.filter(c=>c[0]===name).map(c=>c.slice(1)),noOtherWrites(){for(const key of ['CreatePreviewTemplate','UpdatePreviewTemplate','CreatePreviewProfile','StartPreviewProfile','StopPreviewProfile','ArchivePreviewProfile','BeginKernelInstall'])assert.equal(calls.filter(c=>c[0]===key).length,0)}};
}
async function open(t,binding){
  const errors=[],vc=new VirtualConsole();vc.on('jsdomError',e=>errors.push(e));
  const dom=new JSDOM(html,{url:'https://fixture.invalid/',pretendToBeVisual:true,runScripts:'outside-only',virtualConsole:vc}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  w.go={main:{App:binding}};evaluateBuiltEntry(w,js);
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),page=()=>q('.ob-tpl-page'),modal=()=>q('.ob-tpl-dialog');
  t.after(()=>{w.close();assert.deepEqual(errors,[],'Unexpected production-entry DOM error')});
  const button=(label,scope=page())=>scope&&[...scope.querySelectorAll('button')].find(b=>b.textContent.trim()===label||b.getAttribute('aria-label')===label);
  const row=name=>[...page().querySelectorAll('li')].find(li=>li.querySelector('.ob-tpl-row-name').textContent===name);
  const remove=name=>button('Delete',row(name));
  const check=()=>modal()?.querySelector('input[type=checkbox]')??null;
  const lock=async()=>{await until(()=>q('.ob-shell-menu-trigger')?.disabled);
    for(const selector of ['.ob-shell-menu-trigger','[data-shell-route=kernels]','[data-shell-route=profiles]','[data-shell-route=groups]','[data-stat=profiles]']){assert(q(selector)?.disabled,selector);q(selector).click()}
    for(const label of ['Create Template','Refresh List','Edit Reference','Open New Window Draft']){const e=button(label);if(e){assert(e.disabled,label);e.click()}}
    for(const e of [...page().querySelectorAll('li button')])assert(e.disabled);
    assert(page());
  };
  const unlock=()=>until(()=>!q('.ob-shell-menu-trigger').disabled);
  const route=async()=>{await until(()=>q('.ob-shell-menu-trigger')&&!q('.ob-shell-menu-trigger').disabled);q('.ob-shell-menu-trigger').click();await until(()=>q('[data-shell-route=windowtemplates]'));q('[data-shell-route=windowtemplates]').click();await until(()=>page()?.querySelector('li'));};
  const selectDelete=async()=>{await until(()=>remove(selected.name)&&!remove(selected.name).disabled);remove(selected.name).click();await until(()=>check()!==null);assert(!check().checked);assert(button('Delete This Template',modal()).disabled)};
  const consent=async()=>{button('Delete This Template',modal()).click();check().click();await until(()=>!button('Delete This Template',modal()).disabled)};
  await until(()=>q('#kernel-title'));await route();
  return {w,root,q,page,modal,button,row,remove,check,lock,unlock,route,selectDelete,consent};
}
test('Original Delete button requires fresh exact Get, explicit confirmation, one CAS call and independent list absence; other template and window remain',async t=>{
  let rows=[selected,other],holdRead=false,detail=deferred(),commit=deferred(),readback=deferred();
  const f=fixture({GetPreviewTemplate:()=>detail.promise,DeletePreviewTemplate:()=>{holdRead=true;return commit.promise},ListPreviewTemplates:()=>holdRead?readback.promise:Promise.resolve(rows)});
  const u=await open(t,f.binding);const initialInventory=f.only('ListInstalledKernels').length,reads=f.only('ListPreviewTemplates').length;
  const del=u.remove(selected.name);assert(del&&!del.disabled);del.click();del.click();await u.lock();
  assert.deepEqual(f.only('GetPreviewTemplate'),[[id]]);assert.equal(f.only('DeletePreviewTemplate').length,0);
  detail.resolve({...selected,privatePath:'/private/template'});await until(()=>u.check());await u.lock();
  assert.match(u.modal().textContent,/Existing windows, browser data and installed kernels are not changed/);
  assert.match(u.modal().textContent,/<b>Reviewed template<\/b>/);assert(!u.modal().querySelector('b'));assert(u.modal().textContent.includes(id));assert.doesNotMatch(u.modal().innerHTML,/private\/template/);
  await u.consent();assert.equal(f.only('DeletePreviewTemplate').length,0);const submit=u.button('Delete This Template',u.modal());submit.click();submit.click();await u.lock();
  assert.deepEqual(f.only('DeletePreviewTemplate'),[[id,selected.revision,selected.name,true]]);
  assert(u.check().disabled);assert(u.button('Cancel',u.modal()).disabled);assert(u.button('Close',u.modal()).disabled);
  assert(u.row(selected.name));assert(!u.page().textContent.includes('Template deletion verified'));
  commit.resolve(receipt());await until(()=>f.only('ListPreviewTemplates').length>reads);await u.lock();
  assert(!u.page().textContent.includes('Template deletion verified'));rows=[other];holdRead=false;readback.resolve(rows);
  await until(()=>!u.modal()&&u.page().textContent.includes('Template deletion verified'));await u.unlock();
  assert(!u.row(selected.name));assert(u.row(other.name));assert.equal(f.only('DeletePreviewTemplate').length,1);
  assert.equal(f.only('ListInstalledKernels').length,initialInventory);f.noOtherWrites();
  u.q('[data-shell-route=profiles]').click();await until(()=>u.q('.ob-rec-table')?.textContent.includes(windowRow.name));
  assert(u.q('.ob-rec-table').textContent.includes(windowRow.remark));f.noOtherWrites();
});
test('Cancel or Escape discards the exact confirmation without mutation; fresh preflight is required on another click',async t=>{
  const f=fixture(),u=await open(t,f.binding);await u.selectDelete();await u.consent();u.button('Cancel',u.modal()).click();await until(()=>!u.modal());await u.unlock();
  assert.equal(f.only('DeletePreviewTemplate').length,0);await u.selectDelete();assert(!u.check().checked);
  u.modal().dispatchEvent(new u.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await until(()=>!u.modal());await u.unlock();
  assert.deepEqual(f.only('GetPreviewTemplate'),[[id],[id]]);assert.equal(f.only('DeletePreviewTemplate').length,0);f.noOtherWrites();
});
test('Stale or malformed preflight is never silently retargeted to a changed name or revision',async t=>{
  for(const mode of ['stale','malformed','transport'])await t.test(mode,async st=>{
    const changed=template({name:'Renamed elsewhere',revision:5,updatedAt:'2027-01-02T00:00:00Z'});let rows=[selected,other];
    const f=fixture({ListPreviewTemplates:async()=>rows,GetPreviewTemplate:async()=>{rows=[changed,other];if(mode==='transport')throw Error('/private/detail');return mode==='malformed'?{...changed,id:'wrong'}:changed}});
    const u=await open(st,f.binding);u.remove(selected.name).click();await until(()=>!u.modal()&&u.page().textContent.includes('No deletion was requested'));await u.unlock();
    assert(u.row(changed.name));assert(!u.button('Delete This Template'));assert.equal(f.only('DeletePreviewTemplate').length,0);assert.doesNotMatch(u.page().innerHTML,/private\/detail/);f.noOtherWrites();
  });
});
test('Conflict, ambiguity, malformed receipt or failed readback never claim verified deletion or retry; durability stays a separate alert',async t=>{
  for(const mode of ['conflict','transport','wrongReceipt','readbackPresent','readbackMalformed','readbackFailure','durability'])await t.test(mode,async st=>{
    let rows=[selected,other],readMode='normal';
    const f=fixture({ListPreviewTemplates:async()=>{if(readMode==='error')throw Error('/private/readback');return readMode==='malformed'?[null]:rows},
      DeletePreviewTemplate:async()=>{
        if(mode==='conflict'){rows=[template({name:'Changed by another action',revision:5,updatedAt:'2027-01-02T00:00:00Z'}),other];return receipt({deleted:false,conflict:true})}
        if(mode!=='readbackPresent')rows=[other];
        if(mode==='transport')throw Error('/private/deletion');
        if(mode==='wrongReceipt')return receipt({id:other.id});
        if(mode==='readbackMalformed')readMode='malformed';
        if(mode==='readbackFailure')readMode='error';
        return receipt({durabilityUncertain:mode==='durability'});
      }});
    const u=await open(st,f.binding);await u.selectDelete();await u.consent();u.button('Delete This Template',u.modal()).click();
    const expected=mode==='conflict'?'This deletion was not applied':mode==='durability'?'disk durability is unconfirmed':'final deletion state could not be confirmed';
    await until(()=>!u.modal()&&[...u.page().querySelectorAll('[role=alert]')].some(el=>el.textContent.includes(expected)));
    assert(!u.page().textContent.includes('Template deletion verified'));
    assert.deepEqual(f.only('DeletePreviewTemplate'),[[id,selected.revision,selected.name,true]]);assert.doesNotMatch(u.page().innerHTML,/private\/(?:deletion|readback)/);
    if(mode==='conflict'){assert(u.row('Changed by another action'));assert(!u.remove(other.name).disabled)}
    else{
      assert(u.remove(other.name)?.disabled||u.button('Create Template').disabled);
      readMode='normal';await u.unlock();u.q('[data-shell-route=kernels]').click();await until(()=>u.q('#kernel-title'));await u.route();
      assert(u.remove(other.name).disabled,'uncertain guard must survive route remount');u.button('Refresh List').click();
      await until(()=>!u.remove(other.name).disabled);assert(u.page().textContent.includes('previous mutation was not replayed'));
    }
    await delay(20);assert.equal(f.only('DeletePreviewTemplate').length,1);f.noOtherWrites();
  });
});
test('Partial host preserves disabled original Delete button without a hidden call or confirmation',async t=>{
  for(const missing of ['DeletePreviewTemplate','GetPreviewTemplate'])await t.test(missing,async st=>{
    const f=fixture({},[missing]),u=await open(st,f.binding);assert(u.remove(selected.name).disabled);u.remove(selected.name).click();
    await delay(30);assert(!u.modal());assert.equal(f.only('GetPreviewTemplate').length,0);assert.equal(f.only('DeletePreviewTemplate').length,0);f.noOtherWrites();
  });
});
