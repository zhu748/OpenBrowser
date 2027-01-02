// Actual built React entry and generated Wails bridge, with synthetic native
// SQLite-catalog-shaped messages. No real user tags or browser launches.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM,VirtualConsole} from 'jsdom';
import {evaluateBuiltEntry} from '../../../tests/evaluate-built-entry.mjs';
import {tagLabels} from '../tagLabels.ts';
const tcopy=tagLabels('en');
const html=await fs.readFile('dist/index.html','utf8'),parsed=new JSDOM(html),asset=parsed.window.document.querySelector('script[type=module]')?.getAttribute('src');
assert(asset);const js=await fs.readFile(path.join('dist',asset),'utf8');parsed.window.close();
const id=c=>c.repeat(32),group={id:id('a'),name:'Example project',revision:1};
const oldTime='2027-01-01T12:00:00.123456789Z',newTime='2027-01-02T12:00:00Z';
const profile=(c,name,groupId=group.id)=>({id:id(c),name,groupId,family:'chromium',version:'158.0.1',kernelDigest:'f'.repeat(64),revision:7,favorite:false,remark:'Local note',archived:false,openBlankPage:false});
const alpha=profile('b','Alpha'),beta=profile('c','Beta','');
const catalogRow=(p,tags=[],tagRevision=0,lastOpenedUTC='')=>({id:p.id,tags,tagRevision,lastOpenedUTC});
const rawCatalog=rows=>({source:'workspace-sqlite',rows});
const snapshot=(rows,profiles=[alpha,beta])=>({consistency:'atomic',profiles,groups:[group],...(rows===undefined?{}:{catalog:rows})});
const status=(p,startedAt=oldTime)=>({profileId:p.id,state:'running',pid:4242,exitCode:0,startedAt});
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}}
async function until(fn,label='Expected workspace catalog UI state'){for(let i=0;i<200;i++){if(fn())return;await delay(10)}assert.fail(label)}
function fixture(overrides={},remove=[]){
  const calls=[],unexpected=()=>{throw Error('Unexpected native request')};
  const defaults={ListKernelVersions:async()=>[],GetPreviewProfileSnapshot:async()=>snapshot(rawCatalog([catalogRow(alpha,['Work'],3,oldTime),catalogRow(beta)])),
    ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>[],StartPreviewProfile:unexpected,StopPreviewProfile:unexpected,
    SetPreviewProfileTags:unexpected};
  const binding=Object.fromEntries(Object.entries({...defaults,...overrides}).filter(([name])=>!remove.includes(name)).map(([name,fn])=>[
    name,(...args)=>{calls.push([name,...args]);return fn(...args)}
  ]));
  return {binding,only:name=>calls.filter(row=>row[0]===name).map(row=>JSON.parse(JSON.stringify(row.slice(1))))};
}
async function open(t,binding,configure=()=>{},expectedRows=2){
  const errors=[],console=new VirtualConsole();console.on('jsdomError',e=>errors.push(e));
  const dom=new JSDOM(html,{url:'https://fixture.invalid/',runScripts:'outside-only',pretendToBeVisual:true,virtualConsole:console}),w=dom.window;
  configure(w);
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  w.go={main:{App:binding}};evaluateBuiltEntry(w,js);
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s);
  t.after(()=>{w.close();assert.deepEqual(errors,[],'Unexpected production-entry DOM error')});
  const button=name=>[...root.querySelectorAll('.ob-records button')].find(b=>b.textContent.trim()===name||b.getAttribute('aria-label')===name);
  const row=name=>[...root.querySelectorAll('.ob-rec-table tbody tr')].find(tr=>tr.querySelector('.ob-rec-name')?.textContent===name);
  const names=()=>[...root.querySelectorAll('.ob-rec-table tbody .ob-rec-name')].map(x=>x.textContent);
  const labels=name=>[...row(name).querySelectorAll('.ob-rec-tag')].map(x=>x.textContent);
  const edit=name=>button(tcopy.edit+' · '+name);
  const text=(el,value)=>{assert(el);const prototype=el.tagName==='TEXTAREA'?w.HTMLTextAreaElement.prototype:w.HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value').set.call(el,value);el.dispatchEvent(new w.Event('input',{bubbles:true}))};
  const setTags=value=>text(q('#ob-tag-text'),value),search=value=>text(q('.ob-rec-search input'),value);
  const chooseProject=async value=>{let select=q('[aria-label="Filter by project"]');if(!select){q('.ob-rec-filter-toggle')?.click();await until(()=>q('[aria-label="Filter by project"]'));select=q('[aria-label="Filter by project"]');}select.value=value;select.dispatchEvent(new w.Event('change',{bubbles:true}))};
  const lock=async()=>{
    await until(()=>q('.ob-shell-menu-trigger').disabled&&q('[data-shell-route=kernels]').disabled);
    assert(q('[data-shell-route=groups]').disabled);assert(q('[data-stat=profiles]').disabled);
    q('[data-shell-route=kernels]').click();q('[data-shell-route=groups]').click();assert(q('.ob-rec-tags-dialog'));
    assert(q('#ob-tag-text').disabled);assert(button(tcopy.cancel).disabled);
  };
  await until(()=>q('[data-shell-route=profiles]'));q('[data-shell-route=profiles]').click();
  await until(()=>q('.ob-rec-table tbody')&&names().length===expectedRows);
  return {w,root,q,button,row,names,labels,edit,setTags,search,chooseProject,lock};
}

test('Built active profile layout preserves eight columns, explicit tag search, editor validation and CAS; saves only after verified native readback and clears tags explicitly',async t=>{
  let rows=[catalogRow(alpha,['Work'],3,oldTime),catalogRow(beta)],firstReceipt=deferred(),firstReadback=deferred(),holdRead=false,writes=0;
  const f=fixture({GetPreviewProfileSnapshot:()=>holdRead?firstReadback.promise:Promise.resolve(snapshot(rawCatalog(rows))),
    SetPreviewProfileTags:(profileID,revision,tags)=>{
      writes++;const prior=rows.find(row=>row.id===profileID),result={...prior,tags:[...tags],tagRevision:revision+1};
      assert.equal(prior.tagRevision,revision);rows=rows.map(row=>row.id===profileID?result:row);
      if(writes===1){holdRead=true;return firstReceipt.promise}
      return Promise.resolve({row:result,conflict:false,durabilityUncertain:false});
    }});
  const u=await open(t,f.binding);await until(()=>u.edit('Beta')&&!u.edit('Beta').disabled);
  assert.deepEqual([...u.root.querySelectorAll('.ob-rec-table thead th')].map(th=>th.textContent.trim()),['No.','Profile Name','Actions','Notes','Tags','Project','Last opened','Other']);
  assert.deepEqual(u.labels('Alpha'),['Work']);assert.deepEqual(u.labels('Beta'),[]);
  assert.equal(u.row('Alpha').querySelector('time').getAttribute('datetime'),oldTime);
  assert.equal(u.row('Alpha').querySelector('time').getAttribute('title'),tcopy.history);
  u.search('work');await until(()=>u.names().length===0);u.search('tag:: WORK');await until(()=>u.names().length===1);assert.deepEqual(u.names(),['Alpha']);
  await u.chooseProject('');await until(()=>u.names().length===0);await u.chooseProject('*');u.search('');await until(()=>u.names().length===2);
  u.edit('Beta').click();await until(()=>u.q('#ob-tag-text'));assert.equal(u.q('#ob-tag-text').value,'');assert(u.button(tcopy.save).disabled);
  u.button(tcopy.save).click();assert.equal(f.only('SetPreviewProfileTags').length,0);
  for(const bad of ['dup\ndup',' leading','x\n\nother','中'.repeat(33),'a\u202Eb','\u200Da','a\u200C','😀'.repeat(25)]){
    u.setTags(bad);await until(()=>u.q('#ob-tag-text').getAttribute('aria-invalid')==='true');assert(u.button(tcopy.save).disabled);u.button(tcopy.save).click();assert.equal(f.only('SetPreviewProfileTags').length,0);
  }
  const tags=['Personal','<b>literal tag</b>','👩‍💻','中'.repeat(32)];
  u.setTags(tags.join('\n'));await until(()=>!u.button(tcopy.save).disabled,'Valid tag input must enable save: '+JSON.stringify(tags));
  assert.equal(f.only('SetPreviewProfileTags').length,0);const readsBeforeSave=f.only('GetPreviewProfileSnapshot').length;const save=u.button(tcopy.save);save.click();save.click();await u.lock();
  assert.deepEqual(f.only('SetPreviewProfileTags'),[[beta.id,0,tags]]);assert.deepEqual(u.labels('Beta'),[]);
  const receipt=rows.find(row=>row.id===beta.id);firstReceipt.resolve({row:receipt,conflict:false,durabilityUncertain:false});
  await until(()=>f.only('GetPreviewProfileSnapshot').length>readsBeforeSave);await u.lock();
  assert(!u.root.textContent.includes(tcopy.saved));
  holdRead=false;firstReadback.resolve(snapshot(rawCatalog(rows),[{...alpha,revision:8},beta]));
  await until(()=>!u.q('.ob-rec-tags-dialog')&&u.root.textContent.includes(tcopy.saved));
  assert.deepEqual(u.labels('Beta'),tags);assert.equal(u.row('Beta').querySelector('.ob-rec-tags-cell b'),null);
  assert(!u.q('.ob-shell-menu-trigger').disabled);assert.equal(f.only('SetPreviewProfileTags').length,1);
  u.search('tag::PERSONAL');await until(()=>u.names().length===1);assert.deepEqual(u.names(),['Beta']);
  u.edit('Beta').click();await until(()=>u.q('#ob-tag-text'));assert.equal(u.q('#ob-tag-text').value,tags.join('\n'));
  u.setTags('');await until(()=>!u.button(tcopy.save).disabled);u.button(tcopy.save).click();
  await until(()=>!u.q('.ob-rec-tags-dialog')&&f.only('SetPreviewProfileTags').length===2);
  assert.deepEqual(f.only('SetPreviewProfileTags'),[[beta.id,0,tags],[beta.id,1,[]]]);
  u.search('');await until(()=>u.names().length===2);assert.deepEqual(u.labels('Beta'),[]);
  assert.equal(u.row('Alpha').querySelector('time').getAttribute('datetime'),oldTime);
  assert.equal(f.only('StartPreviewProfile').length+f.only('StopPreviewProfile').length,0);
});

test('Independent persisted start time remains visible across renderer reopen and is distinguished from newer process-manager-only observations',async t=>{
  const saved=rawCatalog([catalogRow(alpha,['Work'],3,oldTime),catalogRow(beta,[],0,'')]);
  const first=fixture({GetPreviewProfileSnapshot:async()=>snapshot(saved),ListPreviewProcesses:async()=>[status(alpha,newTime)]},['SetPreviewProfileTags']);
  const u=await open(t,first.binding);await until(()=>u.row('Alpha').querySelector('time')?.getAttribute('datetime')===newTime);
  assert.match(u.row('Alpha').querySelector('time').getAttribute('title'),/not historical records/);
  assert(!u.row('Beta').querySelector('time'));assert.deepEqual(u.labels('Alpha'),['Work']);assert(!u.edit('Alpha'));
  // A completely new entry window has no process observations, but the same
  // saved SQLite catalog data should survive. This is renderer reopening with
  // native-shaped history, not a claim of real backend persistence in JSDOM.
  const second=fixture({GetPreviewProfileSnapshot:async()=>snapshot(saved),ListPreviewProcesses:async()=>[]},['SetPreviewProfileTags']);
  const reopened=await open(t,second.binding);await until(()=>reopened.row('Alpha').querySelector('time'));
  const history=reopened.row('Alpha').querySelector('time');assert.equal(history.getAttribute('datetime'),oldTime);assert.equal(history.getAttribute('title'),tcopy.history);
  assert(!reopened.row('Beta').querySelector('time'));assert.deepEqual(reopened.labels('Alpha'),['Work']);
  assert.equal(second.only('StartPreviewProfile').length+second.only('StopPreviewProfile').length+second.only('SetPreviewProfileTags').length,0);
});

test('Bad or missing workspace catalogs cannot become verified empty tags; core profile inventory and ordinary searches remain available',async t=>{
  for(const mode of ['oldAtomic','legacySplit','malformedSource','missingRow','duplicateID','badTags','badTime'])await t.test(mode,async st=>{
    let catalog;
    if(mode==='malformedSource')catalog={source:'other',rows:[catalogRow(alpha),catalogRow(beta)]};
    if(mode==='missingRow')catalog=rawCatalog([catalogRow(alpha)]);
    if(mode==='duplicateID')catalog=rawCatalog([catalogRow(alpha),catalogRow(alpha)]);
    if(mode==='badTags')catalog=rawCatalog([catalogRow(alpha,['bad\u202e'],1),catalogRow(beta)]);
    if(mode==='badTime')catalog=rawCatalog([catalogRow(alpha,['Work'],1,'bad time'),catalogRow(beta)]);
    const overrides=mode==='legacySplit'?{ListProfiles:async()=>[alpha,beta],ListGroups:async()=>[group],ListPreviewProcesses:async()=>[status(alpha)]}
      :{GetPreviewProfileSnapshot:async()=>snapshot(catalog),ListPreviewProcesses:async()=>[status(alpha)]};
    const f=fixture(overrides,mode==='legacySplit'?['GetPreviewProfileSnapshot','SetPreviewProfileTags']:mode==='oldAtomic'?['SetPreviewProfileTags']:[]);
    const u=await open(st,f.binding);assert.deepEqual(u.names(),['Alpha','Beta']);assert(!u.edit('Alpha'));assert.equal(u.row('Alpha').children[4].textContent,'—');
    await until(()=>u.row('Alpha').querySelector('time'));assert.match(u.row('Alpha').querySelector('time').getAttribute('title'),/not historical records/);
    u.search('tag::work');await until(()=>u.root.textContent.includes(tcopy.unavailable));assert.match(u.q('.ob-rec-footer').textContent,/Total —/);
    u.search('Alpha');await until(()=>u.names().length===1);assert.deepEqual(u.names(),['Alpha']);assert.match(u.q('.ob-rec-footer').textContent,/Total 1/);
    assert.equal(f.only('SetPreviewProfileTags').length,0);
  });
});

test('Tag conflicts, transport and malformed receipts or readbacks are never replayed or treated as normal success; confirmed durability is a distinct alert',async t=>{
  for(const mode of ['conflict','transport','wrongReceipt','readbackMismatch','badCatalog','readbackFailure','durability'])await t.test(mode,async st=>{
    let rows=[catalogRow(alpha,['old'],3,oldTime),catalogRow(beta)],readMode='normal',writes=0;
    const f=fixture({GetPreviewProfileSnapshot:async()=>{
      if(readMode==='error')throw Error('/private/sqlite readback');
      if(readMode==='bad')return snapshot(rawCatalog([rows[0]]));
      return snapshot(rawCatalog(rows))
    },SetPreviewProfileTags:async(profileID,revision,tags)=>{
      writes++;const newRow=catalogRow(alpha,tags,revision+1,oldTime);
      if(mode==='conflict'){rows=[catalogRow(alpha,['changed elsewhere'],5,oldTime),rows[1]];return {row:rows[0],conflict:true,durabilityUncertain:false}}
      if(mode==='transport')throw Error('/private/sqlite transport');
      rows=[newRow,rows[1]];
      if(mode==='wrongReceipt')return {row:{...newRow,tags:['unreviewed']},conflict:false,durabilityUncertain:false};
      if(mode==='readbackMismatch')rows=[{...newRow,tagRevision:newRow.tagRevision+1},rows[1]];
      if(mode==='badCatalog')readMode='bad';
      if(mode==='readbackFailure')readMode='error';
      return {row:newRow,conflict:false,durabilityUncertain:mode==='durability'};
    }});
    const u=await open(st,f.binding);await until(()=>u.edit('Alpha')&&!u.edit('Alpha').disabled);const reads=f.only('GetPreviewProfileSnapshot').length;
    u.edit('Alpha').click();await until(()=>u.q('#ob-tag-text'));u.setTags('new');
    await until(()=>!u.button(tcopy.save).disabled);u.button(tcopy.save).click();
    const expected=mode==='conflict'?tcopy.conflict:mode==='durability'?tcopy.durability:tcopy.unconfirmed;
    await until(()=>!u.q('.ob-rec-tags-dialog')&&[...u.root.querySelectorAll('[role=alert]')].some(el=>el.textContent===expected));
    assert(!u.root.textContent.includes(tcopy.saved));assert.equal(writes,1);assert.deepEqual(f.only('SetPreviewProfileTags'),[[alpha.id,3,['new']]]);
    assert(f.only('GetPreviewProfileSnapshot').length>reads);assert.doesNotMatch(u.root.innerHTML,/private\/sqlite/);
    if(mode==='badCatalog'||mode==='readbackFailure'){
      assert(!u.edit('Alpha')||u.edit('Alpha').disabled);
      readMode='normal';const refresh=u.q('.ob-rec-toolbar [aria-label=Refresh]');assert(refresh&&!refresh.disabled);refresh.click();
      await until(()=>u.edit('Alpha')&&!u.edit('Alpha').disabled);
    }
    await delay(30);assert.equal(writes,1);
  });
});

test('Built legacy table sort cycles on existing headers; unknown history stays last and only the inert order preference survives a WebView reopen',async t=>{
  const key='openbrowser.preview.profile-table.order.v1';
  const f=fixture({GetPreviewProfileSnapshot:async()=>snapshot(rawCatalog([catalogRow(alpha),catalogRow(beta,[],0,newTime)]),[beta,alpha])});
  const u=await open(t,f.binding,w=>w.localStorage.setItem(key,'bad:order'));
  const click=async(u,field,order,names)=>{
    const b=u.q('[data-sort="'+field+'"]');assert(b&&!b.disabled);b.click();
    await until(()=>b.parentElement.getAttribute('aria-sort')===order&&u.names().join(',')===names.join(','));
  };
  const H='[aria-sort]';
  assert.equal(u.q(H),null);assert.deepEqual(u.names(),['Beta','Alpha']);
  await click(u,'name','ascending',['Alpha','Beta']);await click(u,'name','descending',['Beta','Alpha']);await click(u,'name',null,['Beta','Alpha']);
  assert.equal(u.w.localStorage.getItem(key),null);
  await click(u,'lastOpened','ascending',['Beta','Alpha']);await click(u,'lastOpened','descending',['Beta','Alpha']);
  const saved=u.w.localStorage.getItem(key);assert.equal(saved,'lastOpened:descending');assert(!saved.includes(beta.id));
  const reopened=await open(t,f.binding,w=>w.localStorage.setItem(key,saved));
  assert.equal(reopened.q(H).textContent,'Last opened');assert.equal(reopened.q(H).getAttribute('aria-sort'),'descending');
  const offline=await open(t,f.binding,w=>Object.defineProperty(w,'localStorage',{get(){throw Error('Storage unavailable')}}));
  await click(offline,'name','ascending',['Alpha','Beta']);assert.equal(f.only('StartPreviewProfile').length+f.only('SetPreviewProfileTags').length,0);
});

test('The existing number column shows only exact preview numbers, sorts numerically and keeps unnumbered older rows last without changing profile data',async t=>{
 const gamma={...profile('d','Gamma'),previewNumber:12},numbered={...alpha,previewNumber:2};
 const records=[gamma,{...beta,number:622},numbered];
 const f=fixture({GetPreviewProfileSnapshot:async()=>snapshot(undefined,records)});
 const u=await open(t,f.binding,()=>{},3);
 assert.equal(u.row('Gamma').children[0].textContent.trim(),'#12');assert.equal(u.row('Alpha').children[0].textContent.trim(),'#2');
 assert.equal(u.row('Beta').children[0].textContent.trim(),'—');assert(u.row('Alpha').children[0].querySelector('[title*="not the legacy"]'));
 const sort=u.q('[data-sort=previewNumber]');assert(sort);
 sort.click();await until(()=>u.names().join()==='Alpha,Gamma,Beta');
 assert.equal(sort.closest('th').getAttribute('aria-sort'),'ascending');
 sort.click();await until(()=>u.names().join()==='Gamma,Alpha,Beta');
 assert.equal(u.w.localStorage.getItem('openbrowser.preview.profile-table.order.v1'),'previewNumber:descending');
 sort.click();await until(()=>u.names().join()==='Gamma,Beta,Alpha');
 assert.equal(sort.closest('th').hasAttribute('aria-sort'),false);
 u.search('id::#12');await until(()=>u.names().join()==='Gamma');
 u.search('id::#622');await until(()=>u.names().length===0);
 u.search('id::'+beta.id);await until(()=>u.names().join()==='Beta');
 u.search('');await until(()=>u.names().length===3);
 assert.deepEqual(f.only('StartPreviewProfile'),[]);assert.deepEqual(f.only('SetPreviewProfileTags'),[]);
});
