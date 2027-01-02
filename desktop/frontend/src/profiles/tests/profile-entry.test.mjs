import {evaluateBuiltEntry} from '../../../tests/evaluate-built-entry.mjs';
// Requires npm run build beforehand. Exercises actual Wails generated wrappers
// and parent-navigation mutation lock through the built application entry.
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM} from 'jsdom';
const html=await fs.readFile('dist/index.html','utf8');
const d=new JSDOM(html);
const js=await fs.readFile(path.join('dist',d.window.document.querySelector('script[type=module]').getAttribute('src')),'utf8');d.window.close();
async function until(fn){for(let i=0;i<150;i++){if(fn())return;await delay(10)}assert.fail('Expected view missing')}
test('Built root forwards explicit create via Wails bridge and keeps draft mounted until response',async t=>{
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w=dom.window;w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
  Object.defineProperty(w.navigator,'language',{value:'en-US'});
  let rows=[],called=[],finish;
  w.go={main:{App:{ListKernelVersions:async()=>[],ListGroups:async()=>rows,ListProfiles:async()=>[],
    CreatePreviewGroup(name){called.push(name);return new Promise(resolve=>{finish=()=>{rows=[{id:'f'.repeat(32),name,revision:1}];resolve({group:rows[0],durabilityUncertain:false});};});}}}};
  evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());
  const root=w.document.getElementById('app').shadowRoot;
  const button=name=>({Groups:'groups',Kernels:'kernels',Profiles:'profiles'}[name]?root.querySelector(`[data-shell-route="${{Groups:'groups',Kernels:'kernels',Profiles:'profiles'}[name]}"]`):[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===name));
  await until(()=>button('Groups'));button('Groups').click();
  await until(()=>[...root.querySelectorAll('button')].find(b=>b.textContent.includes('Create Project')&&!b.disabled));
  [...root.querySelectorAll('button')].find(b=>b.textContent.includes('Create Project')).click();
  await until(()=>root.querySelector('#ob-draft-name'));
  const field=root.querySelector('#ob-draft-name');
  Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(field,'Entry point draft');
  field.dispatchEvent(new w.Event('input',{bubbles:true}));
  await delay(10);assert.equal(called.length,0);button('Save').click();await until(()=>finish);
  assert.deepEqual(called,['Entry point draft']);assert(button('Kernels').disabled);assert(button('Profiles').disabled);
  button('Profiles').click();assert(root.querySelector('[role=dialog]'));
  finish();await until(()=>root.querySelector('tbody')?.textContent.includes('Entry point draft'));
  assert.equal(button('Kernels').disabled,false);assert.equal(called.length,1);
});
test('Built entry retains an unconfirmed launch across kernel navigation and gates replay',async t=>{
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w=dom.window;w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
  Object.defineProperty(w.navigator,'language',{value:'en-US'});
  const id='d'.repeat(32),profile={id,name:'Process fixture',groupId:'',family:'chromium',version:'150.0.1',revision:7};
  let observed=[],calls=[],rejectStart;
  const run={profileId:id,state:'running',pid:4242,exitCode:0,startedAt:'2026-12-01T12:00:00Z'};
  w.go={main:{App:{ListKernelVersions:async()=>[],ListGroups:async()=>[],ListProfiles:async()=>[profile],ListPreviewProcesses:async()=>observed,
    StartPreviewProfile(id,revision){calls.push(['start',id,revision]);return new Promise((_,reject)=>{rejectStart=reject;});},
    StopPreviewProfile:async id=>{calls.push(['stop',id]);observed=[{...run,state:'exited',endedAt:'2026-12-01T12:00:05Z'}]}}}};
  evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());
  const root=w.document.getElementById('app').shadowRoot;
  const button=name=>({Groups:'groups',Kernels:'kernels',Profiles:'profiles'}[name]?root.querySelector(`[data-shell-route="${{Groups:'groups',Kernels:'kernels',Profiles:'profiles'}[name]}"]`):[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===name));
  await until(()=>button('Profiles'));button('Profiles').click();
  await until(()=>button('Open Profile')&&!button('Open Profile').disabled);button('Open Profile').click();
  await until(()=>rejectStart);assert(button('Kernels').disabled);rejectStart(Error('transport interrupted'));
  await until(()=>root.textContent.includes('Start not confirmed')&&!button('Kernels').disabled);
  button('Kernels').click();await until(()=>button('Kernels').getAttribute('aria-current')==='page');
  button('Profiles').click();await until(()=>button('Profiles').getAttribute('aria-current')==='page');
  assert(button('Open Profile').disabled);assert.deepEqual(calls,[['start',id,7]]);
  observed=[run];button('Refresh process status').click();await until(()=>button('Stop Profile')&&!button('Stop Profile').disabled);
  button('Stop Profile').click();await until(()=>root.textContent.includes('Observed exited'));
  assert.deepEqual(calls,[['start',id,7],['stop',id]]);
});

test('Built Wails entry keeps definitive path refusal across navigation and only a later explicit click can retry',async t=>{
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w=dom.window;w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  const id='c'.repeat(32),profile={id,name:'Path refusal fixture',groupId:'',family:'chromium',version:'158.0.8127.107',revision:4,kernelDigest:'b'.repeat(64)};
  let observed=[],calls=[],corrected=false;
  const run={profileId:id,state:'running',pid:4242,exitCode:0,startedAt:'2026-12-01T12:00:00Z'};
  w.go={main:{App:{ListKernelVersions:async()=>[],ListGroups:async()=>[],ListProfiles:async()=>[profile],ListPreviewProcesses:async()=>observed,ListPreviewRecoveries:async()=>[],
    StartPreviewProfile:async(id,revision)=>{calls.push(['start',id,revision]);if(!corrected)throw 'preview_launch_path_too_long';observed=[run];return run;},
    StopPreviewProfile:async()=>{throw Error('unexpected stop')}}}};
  evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());const root=w.document.getElementById('app').shadowRoot;
  const button=name=>({Kernels:'kernels',Profiles:'profiles'}[name]?root.querySelector(`[data-shell-route="${{Kernels:'kernels',Profiles:'profiles'}[name]}"]`):[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===name));
  await until(()=>button('Profiles'));button('Profiles').click();await until(()=>button('Open Profile')&&!button('Open Profile').disabled);button('Open Profile').click();
  await until(()=>root.textContent.includes('Launch blocked: Windows kernel install path is too long')&&!button('Kernels').disabled);
  assert.deepEqual(calls,[['start',id,4]]);assert.doesNotMatch(root.querySelector('.ob-rec-process-status').textContent,/Start not confirmed|Observed running|PID|preview_launch_path_too_long/);
  button('Kernels').click();await until(()=>button('Kernels').getAttribute('aria-current')==='page');
  button('Profiles').click();await until(()=>button('Profiles').getAttribute('aria-current')==='page'&&button('Retry launch manually')&&!button('Retry launch manually').disabled);
  assert.match(root.querySelector('.ob-rec-process-status').textContent,/No browser was started/);
  assert.deepEqual(calls,[['start',id,4]]);
  corrected=true;button('Retry launch manually').click();await until(()=>root.querySelector('.ob-rec-process-status')?.textContent.includes('Observed running'));
  assert.deepEqual(calls,[['start',id,4],['start',id,4]]);
  assert.doesNotMatch(root.querySelector('.ob-rec-process-status').textContent,/Launch blocked/);
});

test('Built root sends only the explicit favorite CAS through the native wrapper and preserves pending readback navigation lock',async t=>{
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  const id='e'.repeat(32),original={id,name:'Local favorite fixture',groupId:'',family:'chromium',version:'150.0.1',kernelDigest:'a'.repeat(64),revision:4,favorite:false};let row=original,calls=[],finishWrite,finishRead,waitingRead=false;
  w.go={main:{App:{ListKernelVersions:async()=>[],ListGroups:async()=>[],ListProfiles:async()=>waitingRead?new Promise(resolve=>{finishRead=()=>resolve([row])}):[row],
    SetPreviewProfileFavorite(id,revision,favorite){calls.push([id,revision,favorite]);return new Promise(resolve=>{finishWrite=()=>{row={...row,revision:revision+1,favorite};waitingRead=true;resolve({profile:{...row,dataDirId:'/private/identity'},durabilityUncertain:false})}})}}}};
  evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s);
  await until(()=>q('[data-shell-route=profiles]'));assert.equal(q('.ob-records'),null);q('[data-shell-route=profiles]').click();await until(()=>q('.ob-rec-bookmark')&&!q('.ob-rec-bookmark').disabled);
  assert.equal(q('.ob-rec-bookmark').getAttribute('aria-pressed'),'false');q('.ob-rec-bookmark').click();q('.ob-rec-bookmark').click();await until(()=>finishWrite&&q('[data-shell-route=kernels]').disabled);assert.deepEqual(calls,[[id,4,true]]);assert.equal(q('.ob-rec-bookmark').getAttribute('aria-pressed'),'false');
  finishWrite();await until(()=>finishRead);assert(q('[data-shell-route=kernels]').disabled);assert(q('.ob-shell-menu-trigger').disabled);q('[data-shell-route=kernels]').click();assert.equal(q('[data-shell-route=profiles]').getAttribute('aria-current'),'page');assert.equal(q('.ob-rec-bookmark').getAttribute('aria-pressed'),'false');
  waitingRead=false;finishRead();await until(()=>q('.ob-rec-bookmark')?.getAttribute('aria-pressed')==='true'&&!q('[data-shell-route=kernels]').disabled);assert.match(root.textContent,/Favorite marker saved and read back/);assert.doesNotMatch(root.innerHTML,/private\/identity/);
  [...root.querySelectorAll('button')].find(b=>b.textContent==='Favorites').click();await until(()=>q('.ob-rec-table tbody')?.children.length===1);q('[data-shell-route=kernels]').click();await until(()=>q('[data-shell-route=kernels]').getAttribute('aria-current')==='page');q('[data-shell-route=profiles]').click();await until(()=>q('[data-shell-route=profiles]').getAttribute('aria-current')==='page');assert.equal(calls.length,1);assert.equal(row.kernelDigest,original.kernelDigest);assert.equal(row.version,original.version);assert.equal(row.groupId,original.groupId);
});

test('Built native remark CAS sends only literal note and revision, keeps navigation locked through authoritative readback',async t=>{
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  const id='b'.repeat(32),original={id,name:'Local note fixture',groupId:'',family:'chromium',version:'150.0.1',kernelDigest:'a'.repeat(64),revision:7,favorite:true,remark:'Old display note'};let row=original,calls=[],finishWrite,finishRead,waitingRead=false;
  w.go={main:{App:{ListKernelVersions:async()=>[],ListGroups:async()=>[],ListProfiles:async()=>waitingRead?new Promise(resolve=>{finishRead=()=>resolve([row])}):[row],SetPreviewProfileFavorite(){throw Error('unexpected favorite')},
    SetPreviewProfileRemark(id,revision,remark){calls.push([id,revision,remark]);return new Promise(resolve=>{finishWrite=()=>{row={...row,revision:revision+1,remark};waitingRead=true;resolve({profile:{...row,dataDirId:'/private/ignored'},durabilityUncertain:false})}})}}}};
  evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),button=label=>[...q('.ob-rec-remark-dialog').querySelectorAll('button')].find(b=>b.textContent.trim()===label);
  await until(()=>q('[data-shell-route=profiles]'));assert.equal(q('.ob-records'),null);q('[data-shell-route=profiles]').click();await until(()=>q('.ob-rec-note-icon')&&!q('.ob-rec-note-icon').disabled);
  assert.equal(q('.ob-rec-note-preview').textContent,original.remark);q('.ob-rec-note-icon').click();await until(()=>q('#ob-rec-remark-text'));assert(button('Save').disabled);assert.equal(calls.length,0);
  const field=q('#ob-rec-remark-text'),set=value=>{Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(field,value);field.dispatchEvent(new w.Event('input',{bubbles:true}))};set('https://fixture.invalid');await until(()=>q('#ob-rec-remark-invalid'));assert(button('Save').disabled);assert.equal(calls.length,0);
  const text='  Local context\n\t😀  ';set(text);await until(()=>!button('Save').disabled);button('Save').click();button('Save').click();await until(()=>finishWrite&&q('[data-shell-route=kernels]').disabled);assert.deepEqual(calls,[[id,7,text]]);assert.equal(q('.ob-rec-note-preview').textContent,original.remark);
  finishWrite();await until(()=>finishRead);assert(q('.ob-shell-menu-trigger').disabled);assert(q('[data-shell-route=kernels]').disabled);assert(button('Cancel').disabled);q('[data-shell-route=kernels]').click();assert(q('.ob-rec-remark-dialog'));assert.equal(q('.ob-rec-note-preview').textContent,original.remark);
  waitingRead=false;finishRead();await until(()=>!q('.ob-rec-remark-dialog')&&q('.ob-rec-note-preview')?.textContent===text&&!q('[data-shell-route=kernels]').disabled);assert.match(root.textContent,/Note saved and read back/);assert.equal(q('.ob-rec-bookmark').getAttribute('aria-pressed'),'true');assert.doesNotMatch(root.innerHTML,/private\/ignored/);
  q('.ob-rec-note-eye').click();await until(()=>!q('.ob-rec-note-preview'));assert(!root.textContent.includes(text));assert.equal(calls.length,1);assert.equal(row.kernelDigest,original.kernelDigest);assert.equal(row.version,original.version);assert.equal(row.groupId,original.groupId);assert.equal(row.favorite,true);
});

test('Built Wails manual backup and verify bridge sends only scoped metadata IDs; navigation waits for exact refreshed history and profile',async t=>{
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  const id='a'.repeat(32),profile={id,name:'Manual backup fixture',groupId:'',family:'chromium',version:'150.0.1.0',kernelDigest:'a'.repeat(64),revision:7,favorite:true,remark:'Local note'};
  const copy={id:'b'.repeat(32),profileId:id,family:profile.family,version:profile.version,kernelDigest:profile.kernelDigest,revision:profile.revision,bytes:1024,createdAt:'2026-12-01T00:00:00Z',dataDirId:'/private/ignored'};
  let history=[],calls=[],finishCreate,finishRead,finishHistory,hold=false;
  w.go={main:{App:{ListKernelVersions:async()=>[],ListGroups:async()=>[],ListProfiles:async()=>hold?new Promise(r=>{finishRead=()=>r([profile])}):[profile],ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>[],
    StartPreviewProfile(){throw Error('unexpected launch')},StopPreviewProfile(){throw Error('unexpected stop')},
    ListPreviewBackups:async(idArg)=>{assert.equal(idArg,id);return hold?new Promise(r=>{finishHistory=()=>r({backups:history,unrecognized:0})}):{backups:history,unrecognized:0}},
    CreatePreviewProfileBackup(id,revision){calls.push(['create',id,revision]);return new Promise(r=>{finishCreate=()=>{history=[copy];hold=true;r({backup:copy,durabilityUncertain:false})}})},
    VerifyPreviewProfileBackup:async(id,backupID)=>{calls.push(['verify',id,backupID]);return copy},
  }}};
  evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),button=label=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
  await until(()=>q('[data-shell-route=profiles]'));q('[data-shell-route=profiles]').click();await until(()=>button('Manage Backups')&&!button('Manage Backups').disabled);
  assert.equal(calls.length,0);button('Manage Backups').click();await until(()=>q('#ob-manual-backup-consent')&&!q('#ob-manual-backup-consent').disabled);
  assert(button('Create local backup').disabled);assert(button('Verify selected backup').disabled);assert.match(q('[role=dialog]').textContent,/not additionally encrypted at rest/);
  q('#ob-manual-backup-consent').click();await until(()=>!button('Create local backup').disabled);button('Create local backup').click();button('Create local backup').click();
  await until(()=>finishCreate&&q('[data-shell-route=kernels]').disabled);assert.deepEqual(calls,[['create',id,7]]);
  finishCreate();await until(()=>finishRead&&finishHistory);assert(q('[data-shell-route=kernels]').disabled);assert(q('.ob-shell-menu-trigger').disabled);assert(button('Close').disabled);assert(button('Verify selected backup').disabled);
  q('[data-shell-route=kernels]').click();assert.equal(q('[data-shell-route=profiles]').getAttribute('aria-current'),'page');
  finishHistory();await delay(30);assert(q('[data-shell-route=kernels]').disabled);hold=false;finishRead();
  await until(()=>q('[role=dialog]').textContent.includes('Local backup published; refreshed history')&&!q('[data-shell-route=kernels]').disabled);
  assert.equal(calls.length,1);assert(q('#ob-manual-backup-select').value===copy.id);assert(button('Create local backup').disabled);assert(!button('Verify selected backup').disabled);
  button('Verify selected backup').click();await until(()=>q('[role=dialog]').textContent.includes('passed integrity verification at this check')&&!q('[data-shell-route=kernels]').disabled);
  assert.deepEqual(calls,[['create',id,7],['verify',id,copy.id]]);assert.doesNotMatch(root.innerHTML,/private\/ignored/);
  assert.equal(profile.revision,7);assert.equal(profile.version,'150.0.1.0');assert.equal(profile.favorite,true);assert.equal(profile.remark,'Local note');
});

test('Built Wails archive and restore bridge is explicit, startup lazy, locks both readbacks and never launches an archived record',async t=>{
 const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
 w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
 const id='f'.repeat(32),original={id,name:'Archive fixture',groupId:'',family:'chromium',version:'150.0.1.0',kernelDigest:'b'.repeat(64),revision:8,favorite:true,remark:'Local note',archived:false};
 let active=[original],archived=[],archiveReads=0,calls=[],finishArchive,finishActive,finishArchived,hold=false;
 w.go={main:{App:{ListKernelVersions:async()=>[],ListGroups:async()=>[],ListProfiles:async()=>hold?new Promise(r=>{finishActive=()=>r(active)}):active,
   ListArchivedPreviewProfiles:async()=>{archiveReads++;return hold?new Promise(r=>{finishArchived=()=>r(archived)}):archived},ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>[],
   StartPreviewProfile(){throw Error('unexpected launch')},StopPreviewProfile(){throw Error('unexpected stop')},
   ArchivePreviewProfile(id,revision){calls.push(['archive',id,revision]);return new Promise(r=>{finishArchive=()=>{archived=[{...original,archived:true,revision:revision+1}];active=[];hold=true;r({profile:{...archived[0],dataDirId:'/private/identity'},durabilityUncertain:false})}})},
   RestoreArchivedPreviewProfile:async(id,revision)=>{calls.push(['restore',id,revision]);active=[{...archived[0],archived:false,revision:revision+1}];archived=[];return {profile:active[0],durabilityUncertain:false}},
 }}};
 evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),button=label=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
 await until(()=>q('[data-shell-route=profiles]'));assert.equal(archiveReads,0);assert(!q('.ob-records'));q('[data-shell-route=profiles]').click();await until(()=>button('Archive')&&!button('Archive').disabled);assert.equal(archiveReads,0);
 button('Archive').click();await until(()=>button('Confirm Archive')&&!button('Confirm Archive').disabled);assert.equal(calls.length,0);button('Confirm Archive').click();button('Confirm Archive').click();
 await until(()=>finishArchive&&q('[data-shell-route=kernels]').disabled);assert.deepEqual(calls,[['archive',id,8]]);finishArchive();
 await until(()=>finishActive&&finishArchived);assert(q('[data-shell-route=kernels]').disabled);assert(q('.ob-shell-menu-trigger').disabled);assert(button('Cancel').disabled);finishActive();await delay(25);assert(q('[data-shell-route=kernels]').disabled);hold=false;finishArchived();
 await until(()=>root.textContent.includes('Archived and confirmed by refreshed lists')&&!q('[role=dialog]')&&!q('[data-shell-route=kernels]').disabled);assert.equal(q('tbody').children.length,0);assert.equal(calls.length,1);
 button('Recycle Bin').click();await until(()=>button('Restore to List')&&!button('Restore to List').disabled);assert(!button('Open Profile'));assert(!button('Quick Create'));assert(!q('.ob-rec-bookmark'));assert.doesNotMatch(root.innerHTML,/private\/identity/);
 button('Restore to List').click();await until(()=>button('Confirm Restore')&&!button('Confirm Restore').disabled);assert.equal(calls.length,1);button('Confirm Restore').click();
 await until(()=>root.textContent.includes('Restored to the active list and confirmed')&&!q('[data-shell-route=kernels]').disabled);assert.deepEqual(calls,[['archive',id,8],['restore',id,9]]);
 assert.equal(archived.length,0);assert.equal(active[0].revision,10);assert.equal(active[0].kernelDigest,original.kernelDigest);assert.equal(active[0].favorite,original.favorite);assert.equal(active[0].remark,original.remark);
 button('All Profiles').click();await until(()=>q('table').getAttribute('aria-label')==='Profile Management'&&q('tbody').children.length===1);assert(button('Open Profile'));assert.equal(calls.length,2);
});

test('Built modern snapshot readback holds favorite CAS navigation lock and malformed atomic response never downgrades or replays',async t=>{
 const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
 w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
 const id='c'.repeat(32),original={id,name:'Atomic favorite fixture',groupId:'',family:'chromium',version:'150.0.1.0',kernelDigest:'c'.repeat(64),revision:6,favorite:false,remark:'Local note',archived:false};
 let row=original,calls=[],atomicReads=0,splitReads=0,finishWrite,finishRead,hold=false;
 w.go={main:{App:{ListKernelVersions:async()=>[],
   GetPreviewProfileSnapshot:async()=>{atomicReads++;return hold?new Promise(r=>{finishRead=()=>r({profiles:[{...row,archived:undefined}],groups:[],consistency:'atomic'})}):{profiles:[row],groups:[],consistency:'atomic'}},
   ListProfiles:async()=>{splitReads++;return [row]},ListGroups:async()=>{splitReads++;return []},
   SetPreviewProfileFavorite(id,revision,favorite){calls.push([id,revision,favorite]);return new Promise(r=>{finishWrite=()=>{row={...row,revision:revision+1,favorite};hold=true;r({profile:row,durabilityUncertain:false})}})},
 }}};
 evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s);
 await until(()=>q('[data-shell-route=profiles]'));q('[data-shell-route=profiles]').click();await until(()=>q('.ob-rec-bookmark')&&!q('.ob-rec-bookmark').disabled);
 assert.equal(atomicReads,1);assert.equal(splitReads,0);q('.ob-rec-bookmark').click();await until(()=>finishWrite&&q('[data-shell-route=kernels]').disabled);assert.deepEqual(calls,[[id,6,true]]);
 finishWrite();await until(()=>finishRead);assert(q('[data-shell-route=kernels]').disabled);assert(q('.ob-shell-menu-trigger').disabled);assert.equal(q('.ob-rec-bookmark').getAttribute('aria-pressed'),'false');hold=false;finishRead();
 await until(()=>root.textContent.includes('Could not confirm favorite save outcome')&&!q('[data-shell-route=kernels]').disabled&&q('.ob-rec-bookmark').disabled);
 assert.equal(q('.ob-rec-bookmark').getAttribute('aria-pressed'),'false');assert.equal(atomicReads,2);assert.equal(splitReads,0);assert.equal(calls.length,1);
 q('[aria-label=Refresh]').click();await until(()=>q('.ob-rec-bookmark')?.getAttribute('aria-pressed')==='true'&&!q('.ob-rec-bookmark').disabled);
 assert.equal(atomicReads,3);assert.equal(splitReads,0);assert.equal(calls.length,1);assert.equal(row.archived,false);assert.equal(row.remark,original.remark);assert.equal(row.kernelDigest,original.kernelDigest);
});

test('Built Wails empty-project removal is separately reviewed, named, checked before native CAS and locked through both authoritative readbacks',async t=>{
 const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
 w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
 const id='d'.repeat(32),project={id,name:'Only empty metadata',revision:5},other={id:'e'.repeat(32),name:'Retained project',revision:2};
 const p={id:'f'.repeat(32),name:'Retained profile',groupId:other.id,family:'chromium',version:'150.0.1.0',kernelDigest:'a'.repeat(64),revision:3,favorite:true,remark:'Local note',archived:false};
 let groups=[project,other],calls=[],activeReads=0,archiveReads=0,phase='normal',finishPre,finishDelete,finishActive,finishArchive,splitReads=0;
 const active=()=>({profiles:[p],groups,consistency:'atomic'});
 w.go={main:{App:{ListKernelVersions:async()=>[],
   GetPreviewProfileSnapshot:async()=>{activeReads++;if(phase==='pre')return new Promise(r=>{finishPre=()=>r(active())});if(phase==='post')return new Promise(r=>{finishActive=()=>r(active())});return active()},
   ListArchivedPreviewProfiles:async()=>{archiveReads++;return phase==='post'?new Promise(r=>{finishArchive=()=>r([])}):[]},
   ListProfiles:async()=>{splitReads++;return [p]},ListGroups:async()=>{splitReads++;return groups},
   DeleteEmptyPreviewGroup(id,revision){calls.push([id,revision]);return new Promise(r=>{finishDelete=()=>{groups=[other];phase='post';r({id,deleted:true,durabilityUncertain:false,path:'/private/ignored'})}})},
 }}};
 evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),button=label=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
 await until(()=>q('[data-shell-route=groups]'));assert(!q('.ob-records'));assert.equal(archiveReads,0);q('[data-shell-route=groups]').click();
 const review=q1=>q('button[aria-label="Review Removal · '+q1+'"]');await until(()=>review(project.name)&&!review(project.name).disabled);assert(review(other.name).disabled);assert.equal(activeReads,1);assert.equal(archiveReads,0);
 review(project.name).click();await until(()=>q('[role=dialog]')?.textContent.includes('No profile references were found'));assert.equal(calls.length,0);assert(button('Confirm Removal').disabled);
 const input=q('#ob-group-removal-name');Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(input,project.name);input.dispatchEvent(new w.Event('input',{bubbles:true}));
 await until(()=>!button('Confirm Removal').disabled);phase='pre';button('Confirm Removal').click();button('Confirm Removal').click();
 await until(()=>finishPre&&q('[data-shell-route=kernels]').disabled);assert.equal(calls.length,0);assert(q('.ob-shell-menu-trigger').disabled);assert(button('Cancel').disabled);
 phase='normal';finishPre();await until(()=>finishDelete);assert.deepEqual(calls,[[id,5]]);assert.match(q('.ob-rec-table tbody').textContent,/Only empty metadata/);finishDelete();
 await until(()=>finishActive&&finishArchive);assert(q('[data-shell-route=kernels]').disabled);q('[data-shell-route=kernels]').click();assert.equal(q('[data-shell-route=groups]').getAttribute('aria-current'),'page');
 finishArchive();await delay(30);assert(q('[data-shell-route=kernels]').disabled);phase='normal';finishActive();
 await until(()=>!q('[role=dialog]')&&root.textContent.includes('Empty project metadata removed and confirmed')&&!q('[data-shell-route=kernels]').disabled);
 assert.equal(calls.length,1);assert.equal(activeReads,4);assert.equal(archiveReads,3);assert.equal(splitReads,0);assert.doesNotMatch(q('.ob-rec-table tbody').textContent,/Only empty metadata/);assert.match(q('.ob-rec-table tbody').textContent,/Retained project/);assert.doesNotMatch(root.innerHTML,/private\/ignored/);
 assert.equal(p.groupId,other.id);assert.equal(p.revision,3);
});

test('Built entry restores the Opened tab and running metric using verified current process observations only',async t=>{
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  const id=c=>c.repeat(32),group={id:id('a'),name:'Example project',revision:1};
  const rows=[
    {id:id('b'),name:'Open Alpha',groupId:group.id,family:'chromium',version:'158.0.1',revision:7},
    {id:id('c'),name:'Open Beta',groupId:'',family:'firefox',version:'159.0.1',revision:8},
    {id:id('d'),name:'Closed Gamma',groupId:group.id,family:'chromium',version:'158.0.1',revision:9},
  ];
  const run=(row,state)=>({profileId:row.id,state,pid:4242+rows.indexOf(row),exitCode:0,startedAt:'2026-12-01T12:00:00Z',...(state==='exited'?{endedAt:'2026-12-01T12:00:05Z'}:{})});
  let observed=[run(rows[0],'running'),run(rows[1],'stopping'),run(rows[2],'exited')],markers=[],calls=[],hold=false,failProcess;
  w.go={main:{App:{ListKernelVersions:async()=>[],ListGroups:async()=>[group],ListProfiles:async()=>rows,
    ListPreviewProcesses:async()=>hold?new Promise((_,reject)=>{failProcess=reject}):observed,
    ListPreviewRecoveries:async()=>markers,
    StartPreviewProfile:async(...args)=>{calls.push(['start',...args]);throw Error('Unexpected start')},
    StopPreviewProfile:async id=>{calls.push(['stop',id]);observed=observed.map(row=>row.profileId===id?run(rows[0],'exited'):row)},
  }}};
  evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),button=name=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===name);
  const body=()=>q('.ob-rec-table tbody'),running=()=>q('[data-stat=running]'),opened=()=>button('Opened');
  const names=()=>[...body().querySelectorAll('.ob-rec-name')].map(x=>x.textContent);
  const press=()=>{assert(!q('[aria-label=Refresh]').disabled);q('[aria-label=Refresh]').click()};
  const clickTab=()=>{assert(!opened().disabled);opened().click()};
  await until(()=>running()?.querySelector('strong').textContent==='2');
  running().click();await until(()=>opened()?.getAttribute('aria-pressed')==='true'&&body().children.length===2);
  assert.deepEqual(names(),['Open Alpha','Open Beta']);assert(!q('[data-shell-route=profiles]').disabled);
  assert.equal(body().querySelector('time').getAttribute('datetime'),'2026-12-01T12:00:00Z');
  assert(button('Quick Create').disabled);assert.deepEqual(calls,[]);
  q('.ob-rec-filter-toggle')?.click();await until(()=>q('[aria-label="Filter by project"]'));
  const filter=q('[aria-label="Filter by project"]');
  filter.value=group.id;filter.dispatchEvent(new w.Event('change',{bubbles:true}));await until(()=>body().children.length===1);
  assert.deepEqual(names(),['Open Alpha']);
  const search=q('input[aria-label="Search by name"]');
  const input=value=>{Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(search,value);search.dispatchEvent(new w.Event('input',{bubbles:true}));};
  input('Closed Gamma');await until(()=>q('.ob-rec-empty')?.textContent==='No opened profiles match the current filter');
  button('All Profiles').click();await until(()=>names().includes('Closed Gamma'));assert.equal(opened().getAttribute('aria-pressed'),'false');
  input('');filter.value='*';filter.dispatchEvent(new w.Event('change',{bubbles:true}));await until(()=>body().children.length===3);
  clickTab();await until(()=>body().children.length===2);

  hold=true;press();await until(()=>failProcess&&q('.ob-rec-empty')?.textContent==='Confirming opened profiles…');
  assert.deepEqual(names(),[]);assert.match(q('.ob-rec-footer').textContent,/Total —/);
  await until(()=>running().querySelector('strong').textContent==='—');
  hold=false;failProcess(Error('/private/process diagnostic'));await until(()=>q('.ob-rec-empty')?.textContent.includes('list is unconfirmed'));
  assert.deepEqual(names(),[]);assert.match(q('.ob-rec-footer').textContent,/Total —/);
  assert.equal(running().querySelector('strong').textContent,'—');assert.doesNotMatch(root.innerHTML,/private\/process diagnostic/);
  press();await until(()=>body().children.length===2);
  // An unrelated persisted uncertainty makes completeness unknown, not zero.
  markers=[{profileId:rows[2].id,state:'required'}];press();await until(()=>q('.ob-rec-empty')?.textContent.includes('list is unconfirmed'));
  assert.match(q('.ob-rec-footer').textContent,/Total —/);assert.equal(running().querySelector('strong').textContent,'—');
  markers=[];press();await until(()=>body().children.length===2);
  button('Stop Profile').click();await until(()=>body().children.length===1&&names()[0]==='Open Beta');
  assert.deepEqual(calls,[['stop',rows[0].id]]);assert.equal(running().querySelector('strong').textContent,'1');
  observed=observed.map(row=>row.profileId===rows[1].id?run(rows[1],'exited'):row);
  press();await until(()=>q('.ob-rec-empty')?.textContent==='No confirmed opened profiles');
  assert.match(q('.ob-rec-footer').textContent,/Total 0/);assert.equal(running().querySelector('strong').textContent,'0');
  assert.deepEqual(calls,[['stop',rows[0].id]]);
});

test('Built entry restores explicit page selection and moves only reviewed projects with exact revision receipts; stops on changed remaining record',async t=>{
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  const id=c=>c.repeat(32),source={id:id('a'),name:'Source project',revision:2},destination={id:id('b'),name:'Destination project',revision:3};
  const row=(c,name,groupId=source.id)=>({id:id(c),name,groupId,family:'chromium',version:'158.0.1',kernelDigest:'f'.repeat(64),revision:7,favorite:false,remark:'Keep local note',archived:false,openBlankPage:false});
  let profiles=[row('c','First window'),row('d','Second window'),row('e','Other window',destination.id)],calls=[],resolveFirst,holdFirst=true;
  const snap=()=>({consistency:'atomic',profiles,groups:[source,destination]});
  w.go={main:{App:{ListKernelVersions:async()=>[],GetPreviewProfileSnapshot:async()=>snap(),
    RenamePreviewProfile(id,revision,name,groupId){
      calls.push([id,revision,name,groupId]);
      const move=()=>{const prior=profiles.find(p=>p.id===id);assert.equal(prior.revision,revision);assert.equal(prior.name,name);
        const result={...prior,groupId,revision:revision+1};profiles=profiles.map(p=>p.id===id?result:p);return {profile:result,durabilityUncertain:false}};
      if(holdFirst)return new Promise(resolve=>resolveFirst=()=>{const receipt=move();profiles=profiles.map(p=>p.id===id? p :p.id===profiles[1].id?{...p,revision:p.revision+1,remark:'Updated elsewhere'}:p);resolve(receipt)});
      return Promise.resolve(move());
    }
  }}};
  evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),button=name=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===name);
  const checkbox=name=>q('[aria-label="Select profile · '+name+'"]');
  const setSelect=(element,value)=>{element.value=value;element.dispatchEvent(new w.Event('change',{bubbles:true}))};
  await until(()=>q('[data-shell-route=profiles]'));q('[data-shell-route=profiles]').click();await until(()=>checkbox('First window')&&!checkbox('First window').disabled);
  checkbox('First window').click();await until(()=>button('Move to project (1)'));
  // A filtered-out selection must not silently return on another filter.
  q('.ob-rec-filter-toggle')?.click();await until(()=>q('[aria-label="Filter by project"]'));
  setSelect(q('[aria-label="Filter by project"]'),destination.id);await until(()=>!checkbox('First window'));assert(!button('Move to project (1)'));
  setSelect(q('[aria-label="Filter by project"]'),'*');await until(()=>checkbox('First window'));assert(!checkbox('First window').checked);
  checkbox('First window').click();await until(()=>button('Move to project (1)'));checkbox('Second window').click();await until(()=>button('Move to project (2)'));
  button('Move to project (2)').click();await until(()=>q('#ob-batch-project'));assert.equal(calls.length,0);
  assert.match(q('[role=dialog]').textContent,/First window.*Second window/s);assert(!q('[role=dialog]').textContent.includes('Other window'));
  setSelect(q('#ob-batch-project'),source.id);await delay(20);assert(button('Confirm move').disabled);assert.equal(calls.length,0);
  setSelect(q('#ob-batch-project'),destination.id);await until(()=>!button('Confirm move').disabled);button('Confirm move').click();button('Confirm move').click();
  await until(()=>resolveFirst&&q('[data-shell-route=kernels]').disabled);assert.deepEqual(calls,[[id('c'),7,'First window',destination.id]]);
  assert(button('Cancel').disabled);assert(q('.ob-shell-menu-trigger').disabled);resolveFirst();
  await until(()=>!q('[role=dialog]')&&root.textContent.includes('Confirmed 1 / 2')&&root.textContent.includes('Not requested 1'));
  assert.equal(calls.length,1);assert(!q('[data-shell-route=kernels]').disabled);
  assert.equal(profiles[0].groupId,destination.id);assert.equal(profiles[0].remark,'Keep local note');assert.equal(profiles[1].groupId,source.id);assert.equal(profiles[2].groupId,destination.id);
  assert.equal(profiles[1].revision,8);
  // The changed row can move only on another deliberate selection after refresh.
  holdFirst=false;checkbox('Second window').click();await until(()=>button('Move to project (1)'));button('Move to project (1)').click();await until(()=>q('#ob-batch-project'));
  setSelect(q('#ob-batch-project'),destination.id);await until(()=>!button('Confirm move').disabled);button('Confirm move').click();
  await until(()=>!q('[role=dialog]')&&root.textContent.includes('Project membership saved and read back.'));
  assert.deepEqual(calls,[[id('c'),7,'First window',destination.id],[id('d'),8,'Second window',destination.id]]);
  assert.equal(profiles[1].remark,'Updated elsewhere');assert.equal(profiles[1].groupId,destination.id);
});
