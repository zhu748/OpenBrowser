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
  return {w,root,open,query:(q)=>root.querySelector(q),buttons:()=>Array.from(root.querySelectorAll('button'))};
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
  u.buttons().find(b=>b.getAttribute('aria-label')==='Next').click();await until(()=>u.query('tbody').children.length===2);
  u.query('.ob-rec-filter-toggle')?.click();await until(()=>u.query('[aria-label="Filter by project"]'));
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

function setInput(input,value){const w=input.ownerDocument.defaultView;Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new w.Event('input',{bubbles:true}));}
function selectOption(select,value){select.value=value;select.dispatchEvent(new select.ownerDocument.defaultView.Event('change',{bubbles:true}));}
test('Create group requires explicit save; rename uses revision and stale result refreshes without retry',async t=>{
  let groups=[],calls=[],reloads=0,finishCreate;const busy=[];
  const binding={ListProfiles:async()=>[],ListGroups:async()=>{reloads++;return groups;},
    CreatePreviewGroup(name){calls.push(['create',name]);return new Promise(resolve=>{finishCreate=()=>{groups=[{id:group.id,name,revision:1}];resolve({group:groups[0],durabilityUncertain:false});};});},
    RenamePreviewGroup(id,revision,name){calls.push(['rename',id,revision,name]);groups=[{id,name:'Changed elsewhere',revision:2}];return Promise.reject('preview record revision is stale');}};
  const u=setup(t,{section:'groups',locale:'en',binding,onMutationBusyChange:value=>busy.push(value)});
  await until(()=>u.buttons().find(b=>b.textContent.includes('Create Project')&&!b.disabled));
  u.buttons().find(b=>b.textContent.includes('Create Project')).click();
  await until(()=>u.query('[role=dialog]'));
  const name=u.query('#ob-draft-name');setInput(name,'Local draft group');await delay(10);assert.equal(calls.length,0);
  u.buttons().find(b=>b.textContent==='Save').click();await until(()=>finishCreate);
  assert.deepEqual(busy,[true]);assert(u.buttons().find(b=>b.textContent==='Saving…').disabled);
  finishCreate();await until(()=>u.query('tbody')?.textContent.includes('Local draft group'));
  assert.deepEqual(busy,[true,false]);assert.deepEqual(calls,[['create','Local draft group']]);
  u.buttons().find(b=>b.textContent==='Edit project name').click();await until(()=>u.query('#ob-draft-name'));
  assert(u.buttons().find(b=>b.textContent==='Save').disabled,'unchanged draft is a no-op');
  setInput(u.query('#ob-draft-name'),'New name');await until(()=>!u.buttons().find(b=>b.textContent==='Save').disabled);
  u.buttons().find(b=>b.textContent==='Save').click();
  await until(()=>u.query('[role=alert]')?.textContent.includes('changed elsewhere'));
  await until(()=>u.query('tbody').textContent.includes('Changed elsewhere'));
  assert.deepEqual(calls[1],['rename',group.id,1,'New name']);assert.equal(calls.length,2);assert(reloads>=3);
});
test('Profile creation selects only an exact verified installed generation; rename does not send a digest',async t=>{
  const sha='d'.repeat(64),other='e'.repeat(64);let rows=[],calls=[];
  const binding={ListProfiles:async()=>rows,ListGroups:async()=>[group],
    ListInstalledKernels:async()=>[
      {kernel:'fingerprint-chromium',tag:'150.0.1',sha256:sha,state:'verified'},
      {kernel:'camoucat',tag:'v146.1',sha256:other,state:'corrupt'},
      {kernel:'camoucat',tag:'v147.1',sha256:other,state:'unverified'}],
    CreatePreviewProfile:async(name,groupID,family,version,digest)=>{
      calls.push(['create',name,groupID,family,version,digest]);rows=[makeProfile(88,{name,groupId:groupID,family,version})];
      return {profile:rows[0],durabilityUncertain:true};
    },
    RenamePreviewProfile:async(id,revision,name,groupID)=>{
      calls.push(['rename',id,revision,name,groupID]);rows=rows.map(row=>({...row,name,groupId:groupID,revision:row.revision+1}));
      return {profile:rows[0],durabilityUncertain:false};
    }};
  const u=setup(t,{section:'profiles',locale:'en',binding});
  await until(()=>u.buttons().find(b=>b.textContent==='Quick Create'&&!b.disabled));
  u.buttons().find(b=>b.textContent==='Quick Create').click();
  await until(()=>u.query('#ob-draft-generation')?.options.length===2);
  const gen=u.query('#ob-draft-generation');assert.equal(gen.options[1].textContent.includes('150.0.1'),true);assert.equal(gen.value,'');
  setInput(u.query('#ob-draft-name'),'Preview profile');selectOption(u.query('#ob-draft-group'),group.id);
  assert(u.buttons().find(b=>b.textContent==='Save').disabled);
  selectOption(gen,gen.options[1].value);await until(()=>!u.buttons().find(b=>b.textContent==='Save').disabled);
  u.buttons().find(b=>b.textContent==='Save').click();
  await until(()=>u.query('[role=alert]')?.textContent.includes('disk durability is unconfirmed'));
  await until(()=>u.query('tbody').textContent.includes('Preview profile'));
  assert.deepEqual(calls[0],['create','Preview profile',group.id,'chromium','150.0.1',sha]);
  u.buttons().find(b=>b.textContent==='Edit name / project').click();await until(()=>u.query('#ob-draft-name'));
  assert.equal(u.query('#ob-draft-generation'),null);
  setInput(u.query('#ob-draft-name'),'Renamed');selectOption(u.query('#ob-draft-group'),'');
  await until(()=>!u.buttons().find(b=>b.textContent==='Save').disabled);u.buttons().find(b=>b.textContent==='Save').click();
  await until(()=>u.query('tbody').textContent.includes('Renamed'));
  assert.deepEqual(calls[1],['rename',id(88),1,'Renamed','']);assert.equal(calls.length,2);
});
test('Unverified or unavailable installs cannot be used to create a profile',async t=>{
  let creates=0;
  const u=setup(t,{section:'profiles',locale:'en',binding:{ListProfiles:async()=>[],ListGroups:async()=>[],ListInstalledKernels:async()=>[{kernel:'camoucat',tag:'v146.1',sha256:'a'.repeat(64),state:'corrupt'}],CreatePreviewProfile(){creates++;throw Error('should not run')}}});
  await until(()=>u.buttons().find(b=>b.textContent==='Quick Create'&&!b.disabled));u.buttons().find(b=>b.textContent==='Quick Create').click();
  await until(()=>u.root.textContent.includes('No verified release'));
  assert(u.buttons().find(b=>b.textContent==='Save').disabled);assert.equal(creates,0);
  u.buttons().find(b=>b.textContent==='Cancel').click();await until(()=>!u.query('[role=dialog]'));
});

const runStatus=(profileId,state,overrides={})=>({profileId,state,pid:4242,exitCode:state==='failed'?1:0,startedAt:'2026-12-01T12:00:00Z',...(state==='exited'||state==='failed'?{endedAt:'2026-12-01T12:00:05Z'}:{}),detail:'/private/profile/path',...overrides});
test('Explicit start and stop use only the profile identity/revision and display supervisor observations',async t=>{
  const row=makeProfile(42),calls=[],busy=[];let observed=[],finishStart;
  const binding={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>observed,
    StartPreviewProfile(...args){calls.push(['start',...args]);return new Promise(resolve=>{finishStart=()=>{observed=[runStatus(row.id,'running')];resolve(observed[0]);};});},
    StopPreviewProfile:async(...args)=>{calls.push(['stop',...args]);observed=[runStatus(row.id,'exited')];}};
  const u=setup(t,{section:'profiles',locale:'en',binding,onMutationBusyChange:b=>busy.push(b)});
  await until(()=>u.buttons().find(b=>b.textContent==='Open Profile'&&!b.disabled));
  assert.match(u.query('.ob-rec-process-status').textContent,/No process observed/);
  u.buttons().find(b=>b.textContent==='Open Profile').click();
  await until(()=>finishStart);
  assert.deepEqual(calls,[['start',row.id,row.revision]]);assert.deepEqual(busy,[true]);assert(u.buttons().find(b=>b.textContent==='Requesting start…').disabled);
  finishStart();await until(()=>u.buttons().find(b=>b.textContent==='Stop Profile'&&!b.disabled));
  assert.match(u.query('.ob-rec-process-status').textContent,/Observed running/);
  assert.doesNotMatch(u.root.innerHTML,/private\/profile\/path/);
  u.buttons().find(b=>b.textContent==='Stop Profile').click();
  await until(()=>u.query('.ob-rec-process-status').textContent.includes('Observed exited'));
  assert.deepEqual(calls,[['start',row.id,row.revision],['stop',row.id]]);
  assert.deepEqual(busy,[true,false,true,false]);
});
test('Uncertain start/stop never replays; a fresh observation resolves it across profile/group navigation',async t=>{
  const row=makeProfile(43),calls=[];const prior=runStatus(row.id,'exited');
  let observed=[prior];const binding={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>observed,
    StartPreviewProfile:async()=>{calls.push('start');throw Error('transport interrupted');},
    StopPreviewProfile:async()=>{calls.push('stop');throw Error('transport interrupted');}};
  const u=setup(t,{section:'profiles',locale:'en',binding});
  await until(()=>u.buttons().find(b=>b.textContent==='Open Profile'&&!b.disabled));
  u.buttons().find(b=>b.textContent==='Open Profile').click();
  await until(()=>u.query('.ob-rec-process-status')?.textContent.includes('Start not confirmed'));
  assert(u.buttons().find(b=>b.textContent==='Open Profile').disabled);
  u.open({section:'groups',locale:'en',binding});await until(()=>u.query('[aria-label="Project Management"]'));
  u.open({section:'profiles',locale:'en',binding});await until(()=>u.query('.ob-rec-process-status')?.textContent.includes('Start not confirmed'));
  assert.deepEqual(calls,['start']);
  observed=[runStatus(row.id,'running',{pid:4243,startedAt:'2026-12-01T12:01:00Z'})];
  u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>u.buttons().find(b=>b.textContent==='Stop Profile'&&!b.disabled));
  u.buttons().find(b=>b.textContent==='Stop Profile').click();await until(()=>u.query('.ob-rec-process-status').textContent.includes('Stop not confirmed'));
  assert(u.buttons().find(b=>b.textContent==='Stop Profile').disabled);assert.deepEqual(calls,['start','stop']);
  observed=[{...observed[0],state:'exited',endedAt:'2026-12-01T12:01:10Z'}];
  u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>u.query('.ob-rec-process-status').textContent.includes('Observed exited'));
  assert.deepEqual(calls,['start','stop']);
});
test('Disappearing active observation and cleanup-unconfirmed record are never rendered as a safe stop',async t=>{
  const row=makeProfile(44);let observed=[runStatus(row.id,'running')],starts=0,stops=0;
  const binding={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>observed,StartPreviewProfile:async()=>{starts++;throw Error('unexpected')},StopPreviewProfile:async()=>{stops++;throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding});
  await until(()=>u.query('.ob-rec-process-status')?.textContent.includes('Observed running'));
  observed=[];u.buttons().find(b=>b.textContent==='Refresh process status').click();
  await until(()=>u.query('.ob-rec-process-status').textContent.includes('exit unconfirmed'));
  assert(u.buttons().find(b=>b.textContent==='Open Profile').disabled);
  observed=[runStatus(row.id,'failed',{cleanupUnconfirmed:true})];
  u.buttons().find(b=>b.textContent==='Refresh process status').click();
  await until(()=>u.query('.ob-rec-process-status').textContent.includes('Recovery required'));
  assert(u.buttons().find(b=>b.textContent==='Open Profile').disabled);
  observed=[];u.buttons().find(b=>b.textContent==='Refresh process status').click();
  await delay(30);assert.match(u.query('.ob-rec-process-status').textContent,/Recovery required/);assert.equal(starts+stops,0);
});
test('Stale revision prompts refresh and a later deliberate start uses the newer revision',async t=>{
  let current=makeProfile(45),observed=[],calls=[];
  const binding={ListProfiles:async()=>[current],ListGroups:async()=>[group],ListPreviewProcesses:async()=>observed,
    StartPreviewProfile:async(id,revision)=>{calls.push([id,revision]);if(revision===1){current={...current,revision:2,name:'Updated elsewhere'};throw Error('preview record revision is stale');}observed=[runStatus(id,'exited')];return observed[0];},
    StopPreviewProfile:async()=>{throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding});
  await until(()=>u.buttons().find(b=>b.textContent==='Open Profile'&&!b.disabled));u.buttons().find(b=>b.textContent==='Open Profile').click();
  await until(()=>u.query('[role=alert]')?.textContent.includes('revision changed'));
  await until(()=>u.query('tbody').textContent.includes('Updated elsewhere')&&u.buttons().find(b=>b.textContent==='Open Profile'&&!b.disabled));
  assert.equal(calls.length,1);
  u.buttons().find(b=>b.textContent==='Open Profile').click();await until(()=>u.query('.ob-rec-process-status').textContent.includes('Observed exited'));
  assert.deepEqual(calls,[[current.id,1],[current.id,2]]);
});
test('Shell create request opens one draft when the initial list is ready and never writes automatically',async t=>{
  let finishRead,creates=0;const b={ListProfiles:()=>new Promise(resolve=>{finishRead=resolve}),ListGroups:async()=>[group],ListInstalledKernels:async()=>[],CreatePreviewProfile(){creates++;throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b,createProfileRequest:1});
  await until(()=>finishRead);assert.equal(u.query('[role=dialog]'),null);
  finishRead([]);await until(()=>u.query('[role=dialog]'));
  assert.equal(creates,0);u.buttons().find(b=>b.textContent==='Cancel').click();await until(()=>!u.query('[role=dialog]'));
  u.open({section:'profiles',locale:'en',binding:b,createProfileRequest:1});await delay(30);assert.equal(u.query('[role=dialog]'),null);
  u.open({section:'profiles',locale:'en',binding:b,createProfileRequest:2});await until(()=>u.query('[role=dialog]'));assert.equal(creates,0);
});
test('Shell create request reports unavailable instead of opening a fake draft',async t=>{
  const u=setup(t,{section:'profiles',locale:'en',binding:{ListProfiles:async()=>[],ListGroups:async()=>[]},createProfileRequest:1});
  await until(()=>u.query('[role=alert]')?.textContent.includes('Cannot open a profile draft'));
  assert.equal(u.query('[role=dialog]'),null);
});
test('Usage stats report only complete metadata and supervisor observations; uncertain cleanup suppresses running count',async t=>{
  const row=makeProfile(55),stats=[];let observed=[],readFails=false;
  const b={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>{if(readFails)throw Error('fixture');return observed},StartPreviewProfile:async()=>{throw Error('unexpected')},StopPreviewProfile:async()=>{throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b,onStats:value=>stats.push(value)});
  await until(()=>stats.at(-1)?.profileCount===1&&stats.at(-1)?.runningCount===0);
  observed=[runStatus(row.id,'running')];u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>stats.at(-1)?.runningCount===1);
  observed=[runStatus(row.id,'failed',{cleanupUnconfirmed:true})];u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>stats.at(-1)?.profileCount===1&&stats.at(-1)?.runningCount===undefined);
  readFails=true;u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>u.root.textContent.includes('Process status read failed'));
  assert.equal(stats.at(-1).runningCount,undefined);
});
test('Persisted recovery marker immediately locks affected rows without fabricating process observation',async t=>{
  const p1=makeProfile(91),p2=makeProfile(92),p3=makeProfile(93);let markers=[{profileId:p1.id,state:'required'},{profileId:p2.id,state:'unknown'}],starts=0,stops=0;const stats=[];
  const b={ListProfiles:async()=>[p1,p2,p3],ListGroups:async()=>[group],ListPreviewProcesses:async()=>[runStatus(p3.id,'running')],ListPreviewRecoveries:async()=>markers,
    StartPreviewProfile:async()=>{starts++;throw Error('unexpected')},StopPreviewProfile:async()=>{stops++;throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b,onStats:s=>stats.push(s)});
  await until(()=>u.root.textContent.includes('Recovery required')&&u.root.textContent.includes('Recovery marker state unknown'));
  const tableRows=[...u.root.querySelectorAll('tbody tr')];
  assert(tableRows[0].querySelector('.ob-rec-process button').disabled);assert(tableRows[1].querySelector('.ob-rec-process button').disabled);
  assert(!tableRows[2].querySelector('.ob-rec-process button').disabled);assert.match(tableRows[2].textContent,/Observed running/);
  assert.doesNotMatch(tableRows[0].textContent,/PID|Observed (exited|running)/);assert.doesNotMatch(tableRows[1].textContent,/PID|Observed (exited|running)/);
  await until(()=>stats.at(-1)?.profileCount===3);assert.equal(stats.at(-1).runningCount,undefined);
  tableRows[0].querySelector('.ob-rec-process button').click();assert.equal(starts+stops,0);
  markers=[];u.buttons().find(b=>b.textContent==='Refresh process status').click();
  await until(()=>!tableRows[0].querySelector('.ob-rec-process button').disabled&&!tableRows[1].querySelector('.ob-rec-process button').disabled&&stats.at(-1)?.runningCount===1);
  assert.equal(starts+stops,0);
});
test('Recovery marker read error or invalid DTO disables normal operations until a successful scan',async t=>{
  const row=makeProfile(94);let phase='fail',starts=0;const stats=[];
  const b={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>{if(phase==='fail')throw Error('/private/marker/path');if(phase==='invalid')return [{profileId:row.id,state:'unexpected'}];return []},
    StartPreviewProfile:async()=>{starts++;throw Error('unexpected')},StopPreviewProfile:async()=>{}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b,onStats:value=>stats.push(value)});
  await until(()=>u.root.textContent.includes('Recovery marker read failed'));
  assert(u.buttons().find(b=>b.textContent==='Open Profile').disabled);assert.match(u.query('.ob-rec-process-status').textContent,/state unknown/);
  assert.doesNotMatch(u.root.innerHTML,/private\/marker\/path/);await until(()=>stats.at(-1)?.profileCount===1);assert.equal(stats.at(-1).runningCount,undefined);
  phase='invalid';u.buttons().find(b=>b.textContent==='Refresh process status').click();await delay(30);assert(u.buttons().find(b=>b.textContent==='Open Profile').disabled);
  phase='ok';u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>!u.buttons().find(b=>b.textContent==='Open Profile').disabled&&stats.at(-1)?.runningCount===0);
  assert.equal(starts,0);
});
test('Failed marker refresh preserves a previously required marker even when supervisor list has no record',async t=>{
  const row=makeProfile(95);let fail=false;
  const b={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>{if(fail)throw Error('fixture');return [{profileId:row.id,state:'required'}]},StartPreviewProfile:async()=>{},StopPreviewProfile:async()=>{}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b});await until(()=>u.root.textContent.includes('Recovery required'));
  fail=true;u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>u.root.textContent.includes('Recovery marker read failed'));
  assert.match(u.query('.ob-rec-process-status').textContent,/Recovery required/);assert(u.buttons().find(b=>b.textContent==='Open Profile').disabled);
  assert.doesNotMatch(u.query('.ob-rec-process-status').textContent,/PID|Observed exited/);
});

const vDigest=n=>String(n).repeat(64);
const vProfile=(extra={})=>makeProfile(97,{version:'150.0.1.0',kernelDigest:vDigest(1),revision:5,...extra});
const vGeneration=(tag,digest,extra={})=>({kernel:'fingerprint-chromium',tag,sha256:digest,state:'verified',prereleaseKnown:true,prerelease:false,...extra});
const vBackup=(p,extra={})=>({id:id(600),profileId:p.id,family:p.family,version:p.version,kernelDigest:p.kernelDigest,revision:p.revision,bytes:2048,createdAt:'2026-12-01T00:00:00Z',...extra});
const vReceipt=(p,target,state='published')=>({state,before:p,after:{...p,version:target.tag,kernelDigest:target.sha256,revision:p.revision+1},backup:vBackup(p)});
function versionBinding(extra={}) {
 const p=vProfile(),current=vGeneration(p.version,p.kernelDigest);
 return {ListProfiles:async()=>[p],ListGroups:async()=>[group],ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>[],
   StartPreviewProfile:async()=>{throw Error('Unexpected launch')},StopPreviewProfile:async()=>{throw Error('Unexpected stop')},
   ListInstalledKernels:async()=>[current],ListPreviewBackups:async()=>({backups:[],unrecognized:0}),
   UpdatePreviewProfileKernel:async()=>{throw Error('Unexpected update')},StagePreviewProfileRollback:async()=>{throw Error('Unexpected stage')},ApplyPreviewProfileRollback:async()=>{throw Error('Unexpected apply')},...extra};
}
const versionButton=u=>u.buttons().find(b=>b.textContent==='Manage Kernel Version');
test('Version management is unavailable on active or recovery-marked profiles or without the recovery scan',async t=>{
 const p=vProfile();let markers=[{profileId:p.id,state:'required'}],observed=[];
 const b=versionBinding({ListPreviewProcesses:async()=>observed,ListPreviewRecoveries:async()=>markers});
 const u=setup(t,{section:'profiles',locale:'en',binding:b});
 await until(()=>versionButton(u)&&u.root.textContent.includes('Recovery required'));
 assert(versionButton(u).disabled);versionButton(u).click();assert.equal(u.query('[role=dialog]'),null);
 markers=[];observed=[runStatus(p.id,'running')];u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>u.root.textContent.includes('Observed running'));
 assert(versionButton(u).disabled);
 observed=[runStatus(p.id,'exited')];u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>versionButton(u)?.disabled===false);
 u.open({section:'profiles',locale:'en',binding:{...b,ListPreviewRecoveries:undefined}});
 await until(()=>versionButton(u)?.disabled===true);assert.equal(u.query('[role=dialog]'),null);
});
test('Update only offers strict newer verified same-family generations, requires channel opt-in, and validates receipt',async t=>{
 const p=vProfile(),current=vGeneration(p.version,p.kernelDigest),stable=vGeneration('151.0.1.0',vDigest(2)),beta=vGeneration('152.0.1.0',vDigest(3),{prerelease:true}),unknown=vGeneration('153.0.1.0',vDigest(4),{prereleaseKnown:false});
 let row=p,calls=[],finish;const busy=[];
 const b=versionBinding({ListProfiles:async()=>[row],ListInstalledKernels:async()=>[current,stable,beta,unknown,vGeneration('149.0.1.0',vDigest(5)),vGeneration(p.version,vDigest(6)),vGeneration('154.0.1.0',vDigest(7),{state:'corrupt'}),vGeneration('v154.1',vDigest(8),{kernel:'camoucat'})],
   UpdatePreviewProfileKernel(...args){calls.push(args);return new Promise(resolve=>{finish=()=>{const receipt=vReceipt(p,unknown);row=receipt.after;resolve(receipt)};})}});
 const u=setup(t,{section:'profiles',locale:'en',binding:b,onMutationBusyChange:b=>busy.push(b)});
 await until(()=>versionButton(u)&&!versionButton(u).disabled);versionButton(u).click();
 await until(()=>u.query('#ob-version-select')?.options.length===4);
 const picker=u.query('#ob-version-select'),target=[...picker.options].find(o=>o.textContent.startsWith(unknown.tag));assert(target);
 selectOption(picker,target.value);await until(()=>u.query('#ob-version-beta'));assert(u.buttons().find(b=>b.textContent==='Update selected kernel').disabled);
 u.query('#ob-version-beta').click();await until(()=>!u.buttons().find(b=>b.textContent==='Update selected kernel').disabled);assert.equal(calls.length,0);
 u.buttons().find(b=>b.textContent==='Update selected kernel').click();await until(()=>finish);assert.deepEqual(calls,[[p.id,p.revision,unknown.kernel,unknown.sha256,true]]);
 assert.deepEqual(busy,[true]);assert(u.buttons().find(b=>b.textContent==='Close').disabled);
 finish();await until(()=>u.root.textContent.includes('Version change published.')&&u.query('tbody').textContent.includes(unknown.tag));
 assert.equal(calls.length,1);assert.deepEqual(busy,[true,false]);assert(u.buttons().find(b=>b.textContent==='Update selected kernel').disabled);
});
test('Rollback preparation does not activate: exact historical generation, separate consent and durability warning',async t=>{
 const p=vProfile(),current=vGeneration(p.version,p.kernelDigest),prior=vGeneration('149.0.1.0',vDigest(2),{prereleaseKnown:false});
 const backup=vBackup(p,{id:id(601),version:prior.tag,kernelDigest:prior.sha256,revision:2}),bad=vBackup(p,{id:id(602),version:prior.tag,kernelDigest:vDigest(9),revision:1});
 const badRevision={...backup,id:id(605),revision:p.revision};const stageID=id(603);let row=p,calls=[];
 const b=versionBinding({ListProfiles:async()=>[row],ListInstalledKernels:async()=>[current,prior],ListPreviewBackups:async()=>({backups:[backup,bad,badRevision],unrecognized:2}),
  StagePreviewProfileRollback:async(...args)=>{calls.push(['stage',...args]);return {id:stageID,backup,targetRevision:p.revision,durabilityUncertain:false}},
  ApplyPreviewProfileRollback:async(...args)=>{calls.push(['apply',...args]);const receipt=vReceipt(p,prior,'published_unconfirmed');row=receipt.after;return receipt}});
 const u=setup(t,{section:'profiles',locale:'en',binding:b});await until(()=>versionButton(u)&&!versionButton(u).disabled);versionButton(u).click();
 await until(()=>u.buttons().find(b=>b.textContent==='Rollback Version'&&!b.disabled));u.buttons().find(b=>b.textContent==='Rollback Version').click();
 await until(()=>u.query('#ob-backup-select')?.options.length===4);
 const picker=u.query('#ob-backup-select');assert([...picker.options].find(o=>o.value===bad.id).disabled);assert([...picker.options].find(o=>o.value===badRevision.id).disabled);
 selectOption(picker,backup.id);await until(()=>u.query('#ob-stage-beta'));assert(u.buttons().find(b=>b.textContent==='Prepare rollback copy').disabled);
 u.query('#ob-stage-beta').click();await until(()=>!u.buttons().find(b=>b.textContent==='Prepare rollback copy').disabled);u.buttons().find(b=>b.textContent==='Prepare rollback copy').click();
 await until(()=>u.root.textContent.includes('not applied')&&u.query('#ob-apply-consent'));
 assert.deepEqual(calls,[['stage',p.id,p.revision,backup.id,prior.kernel,prior.sha256,true]]);
 assert.equal(row.version,p.version);assert(u.buttons().find(b=>b.textContent==='Apply prepared rollback').disabled);
 u.query('#ob-apply-consent').click();assert(u.buttons().find(b=>b.textContent==='Apply prepared rollback').disabled);
 u.query('#ob-apply-beta').click();await until(()=>!u.buttons().find(b=>b.textContent==='Apply prepared rollback').disabled);
 u.buttons().find(b=>b.textContent==='Apply prepared rollback').click();await until(()=>u.root.textContent.includes('Version change published, but disk durability is unconfirmed'));
 assert.deepEqual(calls[1],['apply',p.id,p.revision,backup.id,stageID,prior.kernel,prior.sha256,true]);assert.equal(calls.length,2);
 assert(u.buttons().find(b=>b.textContent==='Apply prepared rollback').disabled);assert(u.buttons().find(b=>b.textContent==='Read again').disabled);
});
test('Uncertain staged copy is explicitly not applied and does not permit retries',async t=>{
 const p=vProfile(),prior=vGeneration('149.0.1.0',vDigest(2)),backup=vBackup(p,{version:prior.tag,kernelDigest:prior.sha256,revision:2});let calls=0;
 const b=versionBinding({ListInstalledKernels:async()=>[vGeneration(p.version,p.kernelDigest),prior],ListPreviewBackups:async()=>({backups:[backup],unrecognized:0}),
  StagePreviewProfileRollback:async()=>{calls++;return {id:id(604),backup,targetRevision:p.revision,durabilityUncertain:true}}});
 const u=setup(t,{section:'profiles',locale:'en',binding:b});await until(()=>versionButton(u)&&!versionButton(u).disabled);versionButton(u).click();
 await until(()=>u.buttons().find(b=>b.textContent==='Rollback Version'&&!b.disabled));u.buttons().find(b=>b.textContent==='Rollback Version').click();
 await until(()=>u.query('#ob-backup-select')?.options.length===2);selectOption(u.query('#ob-backup-select'),backup.id);
 await until(()=>!u.buttons().find(b=>b.textContent==='Prepare rollback copy').disabled);u.buttons().find(b=>b.textContent==='Prepare rollback copy').click();
 await until(()=>u.root.textContent.includes('Rollback has not been applied'));assert.equal(calls,1);assert.equal(u.buttons().find(b=>b.textContent==='Apply prepared rollback'),undefined);assert(u.buttons().find(b=>b.textContent==='Read again').disabled);
});
test('Malformed version publication receipt remains unconfirmed and does not retry',async t=>{
 const p=vProfile(),newer=vGeneration('151.0.1.0',vDigest(2));let calls=0,reads=0;
 const b=versionBinding({ListProfiles:async()=>{reads++;return [p]},ListInstalledKernels:async()=>[vGeneration(p.version,p.kernelDigest),newer],UpdatePreviewProfileKernel:async()=>{calls++;return {...vReceipt(p,newer),after:{...p,version:newer.tag,kernelDigest:vDigest(9),revision:p.revision+1}}}});
 const u=setup(t,{section:'profiles',locale:'en',binding:b});await until(()=>versionButton(u)&&!versionButton(u).disabled);versionButton(u).click();
 await until(()=>u.query('#ob-version-select')?.options.length===2);selectOption(u.query('#ob-version-select'),u.query('#ob-version-select').options[1].value);
 await until(()=>!u.buttons().find(b=>b.textContent==='Update selected kernel').disabled);u.buttons().find(b=>b.textContent==='Update selected kernel').click();
 await until(()=>u.root.textContent.includes('Operation result unconfirmed'));
 assert.equal(calls,1);assert(reads>=2);assert(u.buttons().find(b=>b.textContent==='Update selected kernel').disabled);
});

test('Exact Windows path rejection is a definitive pre-launch refusal, not a synthetic process or uncertain launch',async t=>{
  const row=makeProfile(111,{kernelDigest:'a'.repeat(64)}),other=makeProfile(112,{kernelDigest:'b'.repeat(64)}),calls=[];
  let observed=[],corrected=false,reads=0;
  const b={ListProfiles:async()=>[row,other],ListGroups:async()=>[group],
    ListPreviewProcesses:async()=>{reads++;return observed},ListPreviewRecoveries:async()=>[],
    StartPreviewProfile:async(id,revision)=>{calls.push([id,revision]);if(!corrected)throw Error('preview_launch_path_too_long');observed=[runStatus(id,'running')];return observed[0];},
    StopPreviewProfile:async()=>{throw Error('unexpected stop')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b});
  const cells=()=>[...u.root.querySelectorAll('.ob-rec-process')];
  await until(()=>cells().length===2&&cells()[0].querySelector('button').disabled===false);
  cells()[0].querySelector('button').click();
  await until(()=>cells()[0].textContent.includes('Launch blocked: Windows kernel install path is too long')&&cells()[0].querySelector('button').disabled===false);
  assert.deepEqual(calls,[[row.id,row.revision]]);
  assert.match(cells()[0].querySelector('small').textContent,/No browser was started; existing kernel and profile data are unchanged/);
  assert.match(cells()[0].querySelector('small').textContent,/Do not manually move or delete existing files/);
  assert.doesNotMatch(cells()[0].textContent,/Start not confirmed|Observed running|Observed exited|Observed failed|PID|Exit code|preview_launch_path_too_long|SECRET_PATH/);
  assert.equal(cells()[0].querySelector('button').textContent,'Retry launch manually');
  assert.equal(cells()[1].querySelector('button').textContent,'Open Profile');
  const before=reads;u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>reads>before);
  await delay(60);assert.equal(calls.length,1);
  assert.match(cells()[0].querySelector('small').textContent,/Launch blocked/);
  corrected=true;cells()[0].querySelector('button').click();
  await until(()=>cells()[0].textContent.includes('Observed running'));
  assert.deepEqual(calls,[[row.id,row.revision],[row.id,row.revision]]);
  assert.doesNotMatch(cells()[0].textContent,/Launch blocked/);
  assert.equal(cells()[0].querySelector('button').textContent,'Stop Profile');
});

test('Unrelated error text containing path code is never treated as certain or rendered',async t=>{
  const row=makeProfile(113,{kernelDigest:'c'.repeat(64)});let starts=0;
  const b={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>[],
    StartPreviewProfile:async()=>{starts++;throw Error('preview_launch_path_too_long: C:\\Users\\PRIVATE_OWNER\\kernel')},
    StopPreviewProfile:async()=>{throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b});
  await until(()=>u.buttons().find(b=>b.textContent==='Open Profile')?.disabled===false);
  u.buttons().find(b=>b.textContent==='Open Profile').click();
  await until(()=>u.query('.ob-rec-process-status')?.textContent.includes('Start not confirmed'));
  assert.equal(starts,1);assert(u.buttons().find(b=>b.textContent==='Open Profile').disabled);
  assert.doesNotMatch(u.root.textContent,/PRIVATE_OWNER|C:\\Users|preview_launch_path_too_long|Launch blocked/);
});

test('A path refusal belongs to its exact selected kernel generation and is hidden after a verified version change',async t=>{
  let row=makeProfile(114,{kernelDigest:'d'.repeat(64)});let calls=0;
  const b={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>[],
    StartPreviewProfile:async()=>{calls++;throw 'preview_launch_path_too_long'},StopPreviewProfile:async()=>{throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b});
  await until(()=>u.buttons().find(b=>b.textContent==='Open Profile')?.disabled===false);
  u.buttons().find(b=>b.textContent==='Open Profile').click();await until(()=>u.query('.ob-rec-process-status')?.textContent.includes('Launch blocked'));
  row={...row,name:'Renamed without changing kernel',revision:2};u.query('[aria-label=Refresh]').click();await until(()=>u.root.textContent.includes('Renamed without changing kernel'));
  assert.match(u.query('.ob-rec-process-status').textContent,/Launch blocked/);
  row={...row,version:'158.0.8127.107',kernelDigest:'e'.repeat(64),revision:3};u.query('[aria-label=Refresh]').click();
  await until(()=>u.root.textContent.includes('158.0.8127.107')&&u.buttons().some(b=>b.textContent==='Open Profile'));
  assert.doesNotMatch(u.query('.ob-rec-process-status').textContent,/Launch blocked/);assert.equal(calls,1);
});

test('Project search stays in compact header, persistent preview notices remain below data and process errors stay above it',async t=>{
  const other={id:id(502),name:'Another local group',revision:1};let markerFails=false,reads=0;
  const binding={ListProfiles:async()=>[makeProfile(1)],ListGroups:async()=>{reads++;return [group,other]},ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>{if(markerFails)throw Error('/private/marker');return []},StartPreviewProfile:async()=>{throw Error('unexpected')},StopPreviewProfile:async()=>{throw Error('unexpected')},CreatePreviewGroup:async()=>{throw Error('unexpected')}};
  const u=setup(t,{section:'groups',locale:'en',binding});await until(()=>u.query('tbody')?.children.length===2);
  assert(u.query('.ob-rec-group-header .ob-rec-group-search input'));assert.equal(u.query('.ob-rec-toolbar'),null);
  const scrolling=u.query('.ob-rec-table-scroll'),advisories=u.query('.ob-rec-advisories'),footer=u.query('.ob-rec-footer');
  assert.equal(scrolling.nextElementSibling,advisories);assert.equal(advisories.nextElementSibling,footer);assert(advisories.querySelector('[role=note]'));
  setInput(u.query('.ob-rec-group-search input'),'Another local');await until(()=>u.query('tbody')?.children.length===1);assert.match(u.query('tbody').textContent,/Another local group/);assert.equal(reads,1);
  u.open({section:'profiles',locale:'en',binding});await until(()=>u.query('.ob-rec-toolbar')&&u.query('.ob-rec-advisories .ob-rec-process-notice'));
  assert.equal(u.query('.ob-rec-table-scroll').nextElementSibling,u.query('.ob-rec-advisories'));assert.equal(u.query('.ob-rec-advisories').nextElementSibling,u.query('.ob-rec-footer'));
  assert.match(u.query('.ob-rec-advisories [role=note]').textContent,/preview/i);assert(u.buttons().find(b=>b.textContent==='Refresh process status'));
  markerFails=true;u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>u.query('[role=alert]'));
  assert(u.query('[role=alert]').compareDocumentPosition(u.query('.ob-rec-table-scroll'))&4,'recovery alert precedes scrollable data');assert.doesNotMatch(u.root.innerHTML,/private\/marker/);
});

const favoriteProfile=(n,extra={})=>makeProfile(n,{kernelDigest:'a'.repeat(64),favorite:false,...extra});
const favButton=(u,n)=>u.query(`tbody tr:nth-child(${n}) .ob-rec-bookmark`);
const favTab=u=>u.buttons().find(b=>b.textContent==='Favorites');
const allTab=u=>u.buttons().find(b=>b.textContent==='All Profiles');
test('Favorite DTO and receipt require exact identity, pin, revision and boolean; absent old fields stay unknown',async t=>{
  const u=setup(t,{section:'profiles',locale:'en'});const f=u.w.favoriteModelFixture;
  const prior=f.parseProfile(favoriteProfile(1)),next=f.parseProfile(favoriteProfile(1,{favorite:true,revision:2}));
  assert.equal(prior.favorite,false);assert.equal(f.parseProfile(makeProfile(1)).favorite,undefined);
  for(const favorite of [null,'true',1,[],{}])assert.throws(()=>f.parseProfile(favoriteProfile(1,{favorite})));
  const raw={profile:{...next,path:'/private/x'},durabilityUncertain:false};const receipt=f.parseFavoriteResult(raw,prior,true);
  assert.equal(receipt.outcome,'saved');assert.equal(receipt.profile.favorite,true);assert.equal(receipt.profile.path,undefined);assert(f.confirmedFavoriteObservation(receipt,{profiles:[next],groups:[]}));
  assert(!f.confirmedFavoriteObservation(receipt,{profiles:[{...next,revision:3}],groups:[]}));assert(!f.confirmedFavoriteObservation(receipt,{profiles:[{...next,favorite:false}],groups:[]}));assert(!f.confirmedFavoriteObservation(receipt,undefined));
  assert.equal(f.parseFavoriteResult({...raw,durabilityUncertain:true},prior,true).outcome,'durability');
  for(const profile of [{...next,id:id(999)},{...next,name:'Other name'},{...next,groupId:''},{...next,family:'firefox'},{...next,version:'151.0.1'},{...next,kernelDigest:'b'.repeat(64)},{...next,revision:1},{...next,revision:3},{...next,favorite:false},{...next,favorite:undefined}])assert.throws(()=>f.parseFavoriteResult({...raw,profile},prior,true));
  assert.throws(()=>f.parseFavoriteResult({...raw,durabilityUncertain:'false'},prior,true));assert.throws(()=>f.parseFavoriteResult(raw,prior,false));assert.throws(()=>f.parseFavoriteResult(raw,{...prior,favorite:undefined},true));
  assert(!f.canSetFavorite({SetPreviewProfileFavorite(){}},{...prior,kernelDigest:undefined}));assert(!f.canSetFavorite({},prior));assert(!f.knowsFavorites({profiles:[],groups:[]},{}));assert(f.knowsFavorites({profiles:[],groups:[]},{SetPreviewProfileFavorite(){}}));
});
test('Old, partial and read-only favorite observations never invent mutation capability or a complete subset',async t=>{
  const rows=[makeProfile(1),makeProfile(2)];const old={ListProfiles:async()=>rows,ListGroups:async()=>[group]};let calls=0;
  const u=setup(t,{section:'profiles',locale:'en',binding:old});await until(()=>u.query('tbody')?.children.length===2);
  assert(favTab(u).disabled);assert.equal(u.query('.ob-rec-bookmark'),null);favTab(u).click();assert.equal(u.query('tbody').children.length,2);
  const readonly={ListProfiles:async()=>[favoriteProfile(3,{favorite:true}),favoriteProfile(4)],ListGroups:async()=>[group]};
  u.open({section:'profiles',locale:'en',binding:readonly});await until(()=>!favTab(u).disabled&&favButton(u,1));assert(favButton(u,1).disabled);assert.equal(favButton(u,1).getAttribute('aria-pressed'),'true');favTab(u).click();await until(()=>u.query('tbody').children.length===1);assert.match(u.query('tbody').textContent,/window 3/);
  const partial={ListProfiles:async()=>[favoriteProfile(5,{favorite:true}),makeProfile(6)],ListGroups:async()=>[group],SetPreviewProfileFavorite(){calls++;throw Error('unexpected')}};
  u.open({section:'profiles',locale:'en',binding:partial});await until(()=>u.root.textContent.includes('Favorite metadata has not been fully read'));assert(favTab(u).disabled);assert.equal(u.query('tbody').children.length,0);assert.match(u.query('.ob-rec-footer').textContent,/Total —/);assert(!u.root.textContent.includes('No favorite profiles'));
  allTab(u).click();await until(()=>u.query('tbody').children.length===2);assert(favButton(u,1).disabled);assert.equal(favButton(u,2),null);assert.equal(calls,0);
  u.open({section:'profiles',locale:'en',binding:{...partial,ListProfiles:async()=>null}});await until(()=>u.root.textContent.includes('Could not read local lists'));assert(favTab(u).disabled);assert.equal(u.query('.ob-rec-bookmark'),null);
});
test('Favorites intersects group selection and local search; group detail uses its own scoped filter without writes',async t=>{
  const other={id:id(502),name:'Other project',revision:1};let writes=0;
  const rows=[favoriteProfile(1,{favorite:true}),favoriteProfile(2),favoriteProfile(3,{favorite:true,groupId:other.id}),favoriteProfile(4,{favorite:true,groupId:''})];
  const b={ListProfiles:async()=>rows,ListGroups:async()=>[group,other],SetPreviewProfileFavorite(){writes++;throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b});await until(()=>favTab(u)&&!favTab(u).disabled);favTab(u).click();await until(()=>u.query('tbody').children.length===3);assert.equal(favTab(u).getAttribute('aria-pressed'),'true');assert(u.buttons().find(b=>b.textContent==='Quick Create').disabled);
  u.query('.ob-rec-filter-toggle')?.click();await until(()=>u.query('[aria-label="Filter by project"]'));
  selectOption(u.query('[aria-label="Filter by project"]'),group.id);await until(()=>u.query('tbody').children.length===1);assert.match(u.query('tbody').textContent,/window 1/);
  setInput(u.query('.ob-rec-toolbar input'),'window 2');await until(()=>u.query('.ob-rec-empty')?.textContent==='No matching favorite profiles');allTab(u).click();await until(()=>u.query('tbody').children.length===1);assert.match(u.query('tbody').textContent,/window 2/);assert.equal(u.query('[aria-label="Filter by project"]').value,group.id);
  u.open({section:'groups',locale:'en',binding:b});await until(()=>u.query('.ob-rec-group-header')&&u.query('tbody').children.length===2);u.buttons().find(b=>b.textContent==='View details').click();await until(()=>u.query('.ob-rec-tabs')&&u.query('tbody').children.length===2);favTab(u).click();await until(()=>u.query('tbody').children.length===1);assert.match(u.query('tbody').textContent,/window 1/);assert.equal(writes,0);
});
test('Favorite button sends only exact identity/revision/boolean; pending readback keeps old marker and blocks direct replay',async t=>{
  let rows=[favoriteProfile(1),favoriteProfile(2,{favorite:true})],calls=[],writeFinish,readFinish,readPending=false,reads=0;const busy=[];
  const b={ListProfiles:async()=>{reads++;return readPending?new Promise(resolve=>{readFinish=()=>resolve(rows)}):rows},ListGroups:async()=>[group],SetPreviewProfileFavorite(id,revision,favorite){calls.push([id,revision,favorite]);return new Promise(resolve=>{writeFinish=()=>{rows=rows.map(p=>p.id===id?{...p,favorite,revision:revision+1}:p);readPending=true;resolve({profile:rows.find(p=>p.id===id),durabilityUncertain:false})}})}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b,onMutationBusyChange:b=>busy.push(b)});await until(()=>favButton(u,1)&&!favButton(u,1).disabled);
  assert.equal(favButton(u,1).getAttribute('aria-pressed'),'false');favButton(u,1).click();favButton(u,1).click();await until(()=>writeFinish&&favButton(u,1).disabled);assert.deepEqual(calls,[[rows[0].id,1,true]]);assert.deepEqual(busy,[true]);assert.equal(favButton(u,1).getAttribute('aria-pressed'),'false');assert(favButton(u,2).disabled);assert(favTab(u).disabled);
  writeFinish();await until(()=>readFinish);assert.equal(favButton(u,1).getAttribute('aria-pressed'),'false');assert.deepEqual(busy,[true]);assert(favButton(u,1).disabled);readPending=false;readFinish();await until(()=>favButton(u,1)?.getAttribute('aria-pressed')==='true'&&!favButton(u,1).disabled);assert.deepEqual(busy,[true,false]);assert.match(u.root.textContent,/Favorite marker saved and read back/);assert.equal(reads,2);
  favTab(u).click();await until(()=>u.query('tbody').children.length===2);writeFinish=undefined;readFinish=undefined;favButton(u,1).click();await until(()=>writeFinish);assert.deepEqual(calls[1],[rows[0].id,2,false]);writeFinish();await until(()=>readFinish);readPending=false;readFinish();await until(()=>u.query('tbody').children.length===1);assert.match(u.query('tbody').textContent,/window 2/);assert.deepEqual(busy,[true,false,true,false]);assert.equal(calls.length,2);assert.equal(reads,3);
});
test('Favorite conflicts, durability uncertainty and malformed/unknown results stay distinct, never replay or change pin',async t=>{
  let rows=[favoriteProfile(1)],calls=[],readFails=false;const original=rows[0],b={ListProfiles:async()=>{if(readFails)throw Error('/private/list');return rows},ListGroups:async()=>[group],SetPreviewProfileFavorite:async(id,revision,favorite)=>{calls.push([id,revision,favorite]);if(calls.length===1){rows=[{...rows[0],name:'External label',revision:2}];throw 'preview record revision is stale'}if(calls.length===2){rows=[{...rows[0],favorite,revision:revision+1}];return {profile:rows[0],durabilityUncertain:true}}if(calls.length===3)return {profile:{...rows[0],favorite,revision:revision+1,kernelDigest:'b'.repeat(64)},durabilityUncertain:false};rows=[{...rows[0],favorite,revision:revision+1}];readFails=true;throw Error('/private/favorite-response')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b});await until(()=>favButton(u,1)&&!favButton(u,1).disabled);
  favButton(u,1).click();await until(()=>u.root.textContent.includes('profile changed elsewhere')&&!favButton(u,1).disabled);assert.match(u.query('tbody').textContent,/External label/);assert.equal(favButton(u,1).getAttribute('aria-pressed'),'false');assert.deepEqual(calls[0],[original.id,1,true]);
  favButton(u,1).click();await until(()=>u.root.textContent.includes('disk durability is unconfirmed')&&!favButton(u,1).disabled);assert.equal(favButton(u,1).getAttribute('aria-pressed'),'true');assert.deepEqual(calls[1],[original.id,2,true]);
  favButton(u,1).click();await until(()=>u.root.textContent.includes('Could not confirm favorite save outcome')&&!favButton(u,1).disabled);assert.equal(favButton(u,1).getAttribute('aria-pressed'),'true');assert.deepEqual(calls[2],[original.id,3,false]);assert.equal(calls.length,3);
  favButton(u,1).click();await until(()=>u.root.textContent.includes('Could not confirm favorite save outcome')&&u.root.textContent.includes('last successfully loaded')&&favButton(u,1).disabled);assert.equal(favButton(u,1).getAttribute('aria-pressed'),'true');assert.doesNotMatch(u.root.innerHTML,/private\/favorite-response|private\/list/);assert.equal(rows[0].kernelDigest,original.kernelDigest);assert.equal(rows[0].version,original.version);assert.equal(rows[0].groupId,original.groupId);assert.equal(calls.length,4);
  readFails=false;u.query('[aria-label="Refresh"]').click();await until(()=>favButton(u,1)?.getAttribute('aria-pressed')==='false'&&!favButton(u,1).disabled);assert.equal(calls.length,4);
});

test('Existing rename, creation and version receipt validation cannot silently alter a known favorite marker',async t=>{
  const u=setup(t,{section:'profiles',locale:'en'}),f=u.w.favoriteModelFixture;
  const prior=f.parseProfile(vProfile({favorite:true})),kind={kind:'profile',row:prior},draft={name:'Renamed display',groupId:prior.groupId};
  const changed={...prior,name:draft.name,revision:prior.revision+1};
  const binding={RenamePreviewProfile:async()=>({profile:changed,durabilityUncertain:false})};
  assert.equal(await f.saveDraft(binding,kind,draft),'saved');
  for(const favorite of [false,undefined])assert.equal(await f.saveDraft({RenamePreviewProfile:async()=>({profile:{...changed,favorite},durabilityUncertain:false})},kind,draft),'failed');
  const target=vGeneration('151.0.1.0',vDigest(2)),raw=vReceipt(prior,target);assert.equal(f.parseVersionReceipt(raw,prior,target).after.favorite,true);
  assert.throws(()=>f.parseVersionReceipt({...raw,after:{...raw.after,favorite:false}},prior,target));assert.throws(()=>f.parseVersionReceipt({...raw,before:{...raw.before,favorite:undefined}},prior,target));
  const created={...prior,id:id(1000),name:'New display',revision:1,version:target.tag,kernelDigest:target.sha256};const createDraft={name:created.name,groupId:created.groupId,generation:target};
  assert.equal(await f.saveDraft({ListInstalledKernels:async()=>[],CreatePreviewProfile:async()=>({profile:created,durabilityUncertain:false})},{kind:'profile'},createDraft),'failed');
  assert.equal(await f.saveDraft({ListInstalledKernels:async()=>[],CreatePreviewProfile:async()=>({profile:{...created,favorite:false},durabilityUncertain:false})},{kind:'profile'},createDraft),'saved');
});

const noteProfile=(n,extra={})=>favoriteProfile(n,{remark:'',...extra});
const noteButton=(u,n=1)=>u.query(`tbody tr:nth-child(${n}) .ob-rec-note-icon`);
const noteDialog=u=>u.query('.ob-rec-remark-dialog');
const noteDialogButton=(u,label)=>[...noteDialog(u).querySelectorAll('button')].find(b=>b.textContent.trim()===label);
const setNote=(u,value)=>{const field=u.query('#ob-rec-remark-text'),w=field.ownerDocument.defaultView;Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(field,value);field.dispatchEvent(new w.Event('input',{bubbles:true}))};
test('Note validator mirrors Go conservative syntax and literal Unicode bounds; exact receipt preserves favorite, pin and identity',async t=>{
  const u=setup(t,{section:'profiles',locale:'en'}),f=u.w.remarkModelFixture;
  for(const text of ['', ' ', '  本地展示备注\n\t第二行  ', 'Обычная заметка', 'Project: test', 'Local note — 😀','Credentials are not stored','Вход не требуется','界'.repeat(500),'😀'.repeat(500),'plain\u2028paragraph\u2029text','<b>Literal marker'])assert(f.validRemarkText(text),JSON.stringify(text));
  for(const text of [null,1,'x'.repeat(501),'😀'.repeat(501),'\ud800','x\r','x\x00','x\x7f','x\u0085','x\u200b','x\u202e','x\u2066','\ufeffnote','name@example.test','name＠example','https://example.test','HTTP:example','MAILTO:value','javascript:alert','www.example','example.test','xn--example.xn--test','127.0.0.1','some/file','some／file','some\\file','some＼file','C:relative','D:\\private','Password = illustrative','user: illustrative','api-key: illustrative','"SESSION_ID" : illustrative','refresh token = illustrative','secret\u00a0= illustrative','账号：示例','密钥＝示例','ПАРОЛЬ: пример','УЧЁТНЫЕ ДАННЫЕ = пример','Bearer illustrative','-----BEGIN PRIVATE KEY-----'])assert(!f.validRemarkText(text),JSON.stringify(text));
  const p=f.parseProfile(noteProfile(1,{favorite:true,remark:'Old note'})),text='  New note\n\t😀  ',next={...p,remark:text,revision:2},raw={profile:{...next,dataDirId:'/private/ignored'},durabilityUncertain:false};
  assert.equal(f.parseProfile(makeProfile(1)).remark,undefined);assert.equal(f.parseProfile(noteProfile(1)).remark,'');assert.throws(()=>f.parseProfile(noteProfile(1,{remark:'http:site'})));assert.throws(()=>f.parseProfile(noteProfile(1,{remark:null})));
  const receipt=f.parseRemarkResult(raw,p,text);assert.equal(receipt.profile.remark,text);assert.equal(receipt.profile.favorite,true);assert.equal(receipt.profile.dataDirId,undefined);assert.equal(receipt.outcome,'saved');assert.equal(f.parseRemarkResult({...raw,durabilityUncertain:true},p,text).outcome,'durability');assert(f.confirmedRemarkObservation(receipt,{profiles:[next],groups:[]}));assert(!f.confirmedRemarkObservation(receipt,{profiles:[{...next,remark:'Different'}],groups:[]}));
  for(const profile of [{...next,id:id(8)},{...next,name:'Other name'},{...next,groupId:''},{...next,family:'firefox'},{...next,version:'151.0.1'},{...next,kernelDigest:'b'.repeat(64)},{...next,favorite:false},{...next,favorite:undefined},{...next,remark:undefined},{...next,remark:text.trim()},{...next,revision:3},{...next,revision:1}])assert.throws(()=>f.parseRemarkResult({...raw,profile},p,text));
  assert.throws(()=>f.parseRemarkResult(raw,p,p.remark));assert.throws(()=>f.parseRemarkResult(raw,{...p,favorite:undefined},text));assert(!f.canSetRemark({SetPreviewProfileRemark(){}},{...p,favorite:undefined}));assert(!f.canSetRemark({},p));assert(!f.knowsRemarks({profiles:[],groups:[]},{}));assert(f.knowsRemarks({profiles:[],groups:[]},{SetPreviewProfileRemark(){}}));
});
test('Known notes are plain text, can be revealed/hidden and searched locally; old and partial DTOs never enable a guessed edit',async t=>{
  const u=setup(t,{section:'profiles',locale:'en',binding:{ListProfiles:async()=>[makeProfile(1)],ListGroups:async()=>[group]}});await until(()=>u.query('tbody tr'));assert(!noteButton(u));assert(!u.query('.ob-rec-note-eye'));assert.equal(u.query('tbody tr td:nth-child(4)').textContent,'—');
  const rows=[noteProfile(3,{remark:'<b>Literal marker',favorite:true}),noteProfile(4,{remark:'Second display note'})],readonly={ListProfiles:async()=>rows,ListGroups:async()=>[group]};
  u.open({section:'profiles',locale:'en',binding:readonly});await until(()=>u.query('.ob-rec-note-preview'));assert.match(u.query('.ob-rec-note-preview').textContent,/<b>Literal marker/);assert.equal(u.query('.ob-rec-note-preview b'),null);assert(![...u.root.querySelectorAll('*')].some(e=>[...e.attributes].some(a=>a.value.includes('Literal marker'))));
  u.query('.ob-rec-note-eye').click();await until(()=>!u.query('.ob-rec-note-preview'));assert(!u.query('tbody').textContent.includes('Literal marker'));assert.equal(u.query('.ob-rec-note-eye').getAttribute('aria-pressed'),'false');
  setInput(u.query('.ob-rec-toolbar input'),'Literal marker');await until(()=>u.query('tbody').children.length===1);assert.match(u.query('tbody').textContent,/window 3/);assert.equal(u.query('.ob-rec-toolbar input').getAttribute('aria-label'),'Search name or note');
  assert.equal(noteButton(u).getAttribute('aria-label'),'View note');noteButton(u).click();await until(()=>noteDialog(u));assert(u.query('#ob-rec-remark-text').readOnly);assert.equal(u.query('#ob-rec-remark-text').value,'<b>Literal marker');assert(!noteDialogButton(u,'Save'));noteDialogButton(u,'Close').click();await until(()=>!noteDialog(u));
  u.query('.ob-rec-note-eye').click();await until(()=>u.query('.ob-rec-note-preview'));assert.match(u.query('.ob-rec-note-preview').textContent,/Literal marker/);
  let writes=0;u.open({section:'profiles',locale:'en',binding:{ListProfiles:async()=>[noteProfile(3,{remark:'Read-only known note'}),makeProfile(6)],ListGroups:async()=>[group],SetPreviewProfileRemark(){writes++;throw Error('unexpected')}}});
  setInput(u.query('.ob-rec-toolbar input'),'');await until(()=>u.query('tbody').children.length===2&&noteButton(u));assert.equal(noteButton(u).getAttribute('aria-label'),'View note');noteButton(u).click();await until(()=>noteDialog(u));assert(u.query('#ob-rec-remark-text').readOnly);assert(!noteDialogButton(u,'Save'));assert.equal(writes,0);
});
test('Single explicit edit and clear require validation, exact text and confirmed reread; no automatic writes or hidden content',async t=>{
  let rows=[noteProfile(1,{remark:'Prior display note',favorite:true})],calls=[],writeFinish,readFinish,readPending=false,reads=0;const busy=[];
  const b={ListProfiles:async()=>{reads++;return readPending?new Promise(resolve=>{readFinish=()=>resolve(rows)}):rows},ListGroups:async()=>[group],SetPreviewProfileFavorite(){throw Error('unexpected favorite')},SetPreviewProfileRemark(id,revision,remark){calls.push([id,revision,remark]);return new Promise(resolve=>{writeFinish=()=>{rows=[{...rows[0],remark,revision:revision+1}];readPending=true;resolve({profile:rows[0],durabilityUncertain:false})}})}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b,onMutationBusyChange:x=>busy.push(x)});await until(()=>noteButton(u)&&!noteButton(u).disabled);noteButton(u).click();await until(()=>noteDialog(u));assert.equal(u.query('#ob-rec-remark-text').value,'Prior display note');assert(noteDialogButton(u,'Save').disabled);assert(favButton(u,1).disabled);assert.equal(calls.length,0);
  for(const invalid of ['https://fixture.invalid','C:relative','password: illustrative','😀'.repeat(501)]){setNote(u,invalid);await until(()=>noteDialog(u).querySelector('[role=alert]'));assert(noteDialogButton(u,'Save').disabled);noteDialogButton(u,'Save').click();assert.equal(calls.length,0)}
  const text='  Local display note\n\t😀  ';setNote(u,text);await until(()=>!noteDialogButton(u,'Save').disabled);assert.equal(calls.length,0);noteDialogButton(u,'Save').click();noteDialogButton(u,'Save').click();await until(()=>writeFinish&&noteDialogButton(u,'Saving note…'));assert.deepEqual(calls,[[rows[0].id,1,text]]);assert.deepEqual(busy,[true]);assert.equal(u.query('.ob-rec-note-preview').textContent,'Prior display note');assert(noteDialogButton(u,'Cancel').disabled);assert(noteDialogButton(u,'Clear draft').disabled);
  writeFinish();await until(()=>readFinish);assert.deepEqual(busy,[true]);assert.equal(u.query('.ob-rec-note-preview').textContent,'Prior display note');assert(!noteDialog(u).textContent.includes('record changed'));readPending=false;readFinish();await until(()=>!noteDialog(u)&&u.query('.ob-rec-note-preview')?.textContent===text);assert.match(u.root.textContent,/Note saved and read back/);assert.deepEqual(busy,[true,false]);assert.equal(favButton(u,1).getAttribute('aria-pressed'),'true');assert.equal(reads,2);
  noteButton(u).click();await until(()=>noteDialog(u));noteDialogButton(u,'Clear draft').click();await until(()=>u.query('#ob-rec-remark-text').value==='');assert.equal(calls.length,1);assert(!noteDialogButton(u,'Save').disabled);writeFinish=undefined;readFinish=undefined;noteDialogButton(u,'Save').click();await until(()=>writeFinish);assert.deepEqual(calls[1],[rows[0].id,2,'']);writeFinish();await until(()=>readFinish);readPending=false;readFinish();await until(()=>!noteDialog(u)&&!u.query('.ob-rec-note-preview'));assert.equal(noteButton(u).getAttribute('aria-label'),'Add note');assert.equal(calls.length,2);assert.equal(reads,3);assert.deepEqual(busy,[true,false,true,false]);
});
test('Note stale, durability, malformed receipt and unknown outcome do not replay; stale read blocks re-edit until manual refresh',async t=>{
  let rows=[noteProfile(1,{remark:'Old note',favorite:true})],calls=[],readFails=false;const original=rows[0];
  const b={ListProfiles:async()=>{if(readFails)throw Error('/private/note-catalog');return rows},ListGroups:async()=>[group],SetPreviewProfileRemark:async(id,revision,remark)=>{calls.push([id,revision,remark]);if(calls.length===1){rows=[{...rows[0],remark:'External note',revision:2}];throw 'preview record revision is stale'}if(calls.length===2){rows=[{...rows[0],remark,revision:revision+1}];return {profile:rows[0],durabilityUncertain:true}}if(calls.length===3)return {profile:{...rows[0],remark,revision:revision+1,favorite:false},durabilityUncertain:false};rows=[{...rows[0],remark,revision:revision+1}];readFails=true;throw Error('/private/note-save')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b});await until(()=>noteButton(u)&&!noteButton(u).disabled);
  async function submit(text){noteButton(u).click();await until(()=>noteDialog(u));setNote(u,text);await until(()=>!noteDialogButton(u,'Save').disabled);noteDialogButton(u,'Save').click();await until(()=>!noteDialog(u))}
  await submit('First attempt');assert.match(u.root.textContent,/profile changed elsewhere/);assert.match(u.query('.ob-rec-note-preview').textContent,/External note/);assert.deepEqual(calls[0],[original.id,1,'First attempt']);
  await submit('Second note');assert.match(u.root.textContent,/disk durability is unconfirmed/);assert.equal(u.query('.ob-rec-note-preview').textContent,'Second note');assert.deepEqual(calls[1],[original.id,2,'Second note']);
  await submit('Third attempt');assert.match(u.root.textContent,/Could not confirm note save outcome/);assert.equal(u.query('.ob-rec-note-preview').textContent,'Second note');assert.equal(favButton(u,1).getAttribute('aria-pressed'),'true');assert.deepEqual(calls[2],[original.id,3,'Third attempt']);
  await submit('Fourth maybe saved');assert.match(u.root.textContent,/last successfully loaded/);assert.match(u.root.textContent,/Could not confirm note save outcome/);assert(noteButton(u).disabled);assert.equal(u.query('.ob-rec-note-preview').textContent,'Second note');assert.doesNotMatch(u.root.innerHTML,/private\/note-catalog|private\/note-save/);assert.equal(calls.length,4);assert.equal(rows[0].kernelDigest,original.kernelDigest);assert.equal(rows[0].favorite,true);assert.equal(rows[0].groupId,original.groupId);
  readFails=false;u.query('[aria-label="Refresh"]').click();await until(()=>u.query('.ob-rec-note-preview')?.textContent==='Fourth maybe saved'&&!noteButton(u).disabled);assert.equal(calls.length,4);
  u.open({section:'profiles',locale:'zh-CN',binding:b});await until(()=>noteButton(u).getAttribute('aria-label')==='编辑备注');u.open({section:'profiles',locale:'ru',binding:b});await until(()=>noteButton(u).getAttribute('aria-label')==='Изменить заметку');assert.equal(calls.length,4);
});
test('Favorite, rename, creation and version receipts cannot alter a known note implicitly',async t=>{
  const u=setup(t,{section:'profiles',locale:'en'}),f=u.w.remarkModelFixture,p=f.parseProfile(vProfile({favorite:true,remark:'Keep this note'})),changed={...p,revision:p.revision+1,name:'New display name'};
  assert.equal(f.parseFavoriteResult({profile:{...p,favorite:false,revision:p.revision+1},durabilityUncertain:false},p,false).profile.remark,p.remark);assert.throws(()=>f.parseFavoriteResult({profile:{...p,favorite:false,remark:'Changed note',revision:p.revision+1},durabilityUncertain:false},p,false));
  const kind={kind:'profile',row:p},draft={name:changed.name,groupId:p.groupId};assert.equal(await f.saveDraft({RenamePreviewProfile:async()=>({profile:changed,durabilityUncertain:false})},kind,draft),'saved');assert.equal(await f.saveDraft({RenamePreviewProfile:async()=>({profile:{...changed,remark:''},durabilityUncertain:false})},kind,draft),'failed');
  const target=vGeneration('151.0.1.0',vDigest(2)),raw=vReceipt(p,target);assert.equal(f.parseVersionReceipt(raw,p,target).after.remark,p.remark);assert.throws(()=>f.parseVersionReceipt({...raw,after:{...raw.after,remark:''}},p,target));
  const newDraft={name:'New profile',groupId:p.groupId,generation:target},created={...p,id:id(1001),name:newDraft.name,revision:1,version:target.tag,kernelDigest:target.sha256,favorite:false};
  const binder=row=>({ListInstalledKernels:async()=>[],SetPreviewProfileRemark(){throw Error('unexpected')},CreatePreviewProfile:async()=>({profile:row,durabilityUncertain:false})});
  assert.equal(await f.saveDraft(binder(created),{kind:'profile'},newDraft),'failed');assert.equal(await f.saveDraft(binder({...created,remark:undefined}),{kind:'profile'},newDraft),'failed');assert.equal(await f.saveDraft(binder({...created,remark:''}),{kind:'profile'},newDraft),'saved');
});

const manualTab=u=>u.buttons().find(b=>b.textContent==='Local Backups');
const createBackupButton=u=>u.buttons().find(b=>b.textContent==='Create local backup');
const verifyBackupButton=u=>u.buttons().find(b=>b.textContent==='Verify selected backup');
async function openManualBackup(u){
  await until(()=>versionButton(u)&&!versionButton(u).disabled);
  versionButton(u).click();await until(()=>manualTab(u)&&!manualTab(u).disabled);manualTab(u).click();
  await until(()=>u.query('[role=dialog]')?.textContent.includes('Backup history (metadata only'));
}
test('Manual backup model projects metadata and compares complete exact receipts and observations',async t=>{
 const u=setup(t,{section:'profiles',locale:'en'});await until(()=>u.w.backupModelFixture);
 const f=u.w.backupModelFixture,p=f.parseProfile(vProfile({favorite:true,remark:'Local note'})),prior=vBackup(p,{id:id(710)}),created=vBackup(p,{id:id(711),createdAt:'2026-12-01T00:00:00.123456789Z',privatePath:'/private/old',dataDirId:'secret'});
 const history=f.parseManualHistory({backups:[prior],unrecognized:0},p),receipt=f.parseManualBackupReceipt({backup:created,durabilityUncertain:false},p,history);
 assert.equal(receipt.backup.id,created.id);assert(!('privatePath' in receipt.backup));assert(!('dataDirId' in receipt.backup));
 for(const b of [{...created,id:prior.id},{...created,profileId:id(900)},{...created,family:'firefox'},{...created,version:'151.0.0.0'},{...created,kernelDigest:vDigest(3)},{...created,revision:p.revision+1},{...created,revision:p.revision-1},{...created,bytes:-1},{...created,createdAt:'2026-12-01 /private/secret'}])assert.throws(()=>f.parseManualBackupReceipt({backup:b,durabilityUncertain:false},p,history));
 assert.throws(()=>f.parseManualBackupReceipt({backup:created},p,history));assert.throws(()=>f.parseManualHistory({backups:null,unrecognized:0},p));assert.throws(()=>f.parseManualHistory({backups:[prior,prior],unrecognized:0},p));
 assert.equal(f.parseManualVerification(created,p,receipt.backup).id,created.id);
 for(const b of [{...created,id:id(712)},{...created,profileId:id(900)},{...created,kernelDigest:vDigest(3)},{...created,revision:4},{...created,bytes:2049},{...created,createdAt:'2026-12-02T00:00:00Z'}])assert.throws(()=>f.parseManualVerification(b,p,receipt.backup));
 assert.equal(f.canVerifyBackup(p,{...prior,revision:p.revision+1}),false);
 const fresh=f.parseManualHistory({backups:[prior,created],unrecognized:1},p);
 assert(f.confirmedBackupObservation(p,receipt.backup,fresh,{profiles:[p],groups:[]}));
 assert(!f.confirmedBackupObservation(p,receipt.backup,history,{profiles:[p],groups:[]}));
 assert(!f.confirmedBackupObservation(p,receipt.backup,fresh,{profiles:[{...p,revision:p.revision+1}],groups:[]}));
 assert(!f.confirmedBackupObservation(p,receipt.backup,fresh,{profiles:[{...p,remark:'Changed'}],groups:[]}));
});
test('Manual backup and selected verification are explicit, exact, and locked through profile/history rereads without a verified installed kernel',async t=>{
 const p=vProfile({favorite:true,remark:'Local note'}),prior=vBackup(p,{id:id(710),revision:2,version:'149.0.0.0',kernelDigest:vDigest(4)}),created=vBackup(p,{id:id(711),path:'/private/backup',payload:'SECRET_PAYLOAD'});
 let backups=[prior],calls=[],busy=[],finishCreate,finishHistory,finishProfiles,hold=false,profileReads=0,historyReads=0;
 const binding=versionBinding({
   ListProfiles:async()=>{profileReads++;if(hold)return new Promise(r=>{finishProfiles=()=>r([p])});return [p]},
   ListInstalledKernels:async()=>[],
   ListPreviewBackups:async id=>{assert.equal(id,p.id);historyReads++;if(hold)return new Promise(r=>{finishHistory=()=>r({backups,unrecognized:1})});return {backups,unrecognized:1}},
   CreatePreviewProfileBackup:async(...args)=>{calls.push(['create',...args]);return new Promise(r=>{finishCreate=()=>{backups=[prior,created];hold=true;r({backup:created,durabilityUncertain:false})}})},
   VerifyPreviewProfileBackup:async(...args)=>{calls.push(['verify',...args]);return prior},
 });
 const u=setup(t,{section:'profiles',locale:'en',binding,onMutationBusyChange:v=>busy.push(v)});
 await openManualBackup(u);await until(()=>u.query('#ob-manual-backup-select')?.options.length===2);
 assert.match(u.query('[role=dialog]').textContent,/not additionally encrypted at rest/);
 assert.match(u.query('[role=dialog]').textContent,/content not verified/);assert(createBackupButton(u).disabled);assert(verifyBackupButton(u).disabled);
 u.query('#ob-manual-backup-consent').click();await until(()=>!createBackupButton(u).disabled);assert.equal(calls.length,0);
 createBackupButton(u).click();await until(()=>finishCreate&&busy.at(-1)===true);
 assert.deepEqual(calls,[['create',p.id,p.revision]]);assert(createBackupButton(u).disabled);assert(verifyBackupButton(u).disabled);assert(u.buttons().find(b=>b.textContent==='Close').disabled);assert(u.query('[role=tab][aria-selected=false]').disabled);
 u.query('[role=dialog]').dispatchEvent(new u.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert(u.query('[role=dialog]'));
 finishCreate();await until(()=>finishHistory&&finishProfiles);assert.equal(busy.at(-1),true);assert(u.buttons().find(b=>b.textContent==='Close').disabled);
 finishHistory();await delay(30);assert.equal(busy.at(-1),true);hold=false;finishProfiles();
 await until(()=>u.query('[role=dialog]').textContent.includes('Local backup published; refreshed history')&&busy.at(-1)===false);
 assert.equal(u.query('#ob-manual-backup-select').options.length,3);assert.equal(u.query('#ob-manual-backup-select').value,created.id);assert(createBackupButton(u).disabled);assert.equal(calls.length,1);
 assert.doesNotMatch(u.root.innerHTML,/private\/backup|SECRET_PAYLOAD|private\/user\/data/);
 selectOption(u.query('#ob-manual-backup-select'),prior.id);await until(()=>!verifyBackupButton(u).disabled);assert.equal(calls.length,1);
 verifyBackupButton(u).click();await until(()=>u.query('[role=dialog]').textContent.includes('passed integrity verification at this check')&&busy.at(-1)===false);
 assert.deepEqual(calls,[['create',p.id,p.revision],['verify',p.id,prior.id]]);assert(profileReads>=3);assert(historyReads>=4);assert.equal(p.revision,5);
 assert(!u.query('[role=dialog]').textContent.includes('Version change published'));assert(!u.query('[role=dialog]').textContent.includes('restored'));
});
test('Manual backup-only host needs no installed kernel method but requires confirmed stopped/recovery observation; old bindings stay read-only',async t=>{
 const p=vProfile(),old=vBackup(p);let recovery=[{profileId:p.id,state:'unknown'}],calls=0,observed=[];
 const binding=versionBinding({ListInstalledKernels:undefined,UpdatePreviewProfileKernel:undefined,StagePreviewProfileRollback:undefined,ApplyPreviewProfileRollback:undefined,
   ListPreviewProcesses:async()=>observed,ListPreviewRecoveries:async()=>recovery,ListPreviewBackups:async()=>({backups:[old],unrecognized:0}),VerifyPreviewProfileBackup:async()=>{calls++;return old}});
 const u=setup(t,{section:'profiles',locale:'en',binding});
 await until(()=>u.buttons().find(b=>b.textContent==='Manage Backups')&&u.root.textContent.includes('Recovery marker state unknown'));
 const button=u.buttons().find(b=>b.textContent==='Manage Backups');assert(button.disabled);
 recovery=[];u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>!button.disabled);
 button.click();await until(()=>u.query('#ob-manual-backup-select')?.options.length===2);
 assert.equal(u.query('[role=tab][aria-selected=true]').textContent,'Local Backups');assert(u.buttons().find(b=>b.textContent==='Update Version').disabled);assert(createBackupButton(u).disabled);
 selectOption(u.query('#ob-manual-backup-select'),old.id);await until(()=>!verifyBackupButton(u).disabled);
 observed=[runStatus(p.id,'running')];u.buttons().find(b=>b.textContent==='Refresh process status').click();await until(()=>verifyBackupButton(u).disabled);assert.equal(calls,0);
 const oldBinding=versionBinding({ListPreviewBackups:async()=>({backups:[old],unrecognized:0})});u.open({section:'profiles',locale:'en',binding:oldBinding});
 await until(()=>!u.query('[role=dialog]')&&versionButton(u)&&!versionButton(u).disabled);
 await openManualBackup(u);await until(()=>u.query('#ob-manual-backup-select')?.options.length===2);selectOption(u.query('#ob-manual-backup-select'),old.id);await delay(20);
 assert(createBackupButton(u).disabled);assert(verifyBackupButton(u).disabled);assert.equal(calls,0);
});
test('Manual backup receipt uncertainty, stale revision, durability, and failed reread stay distinct without replay',async t=>{
 for(const scenario of ['durability','stale','transport','wrongReceipt','missingReadback','changedProfile'])await t.test(scenario,async st=>{
   const initial=vProfile({favorite:true,remark:'Note'}),created=vBackup(initial,{id:id(712)});let p=initial,backups=[],calls=0,reads=0,historyReads=0;
   const b=versionBinding({ListProfiles:async()=>{reads++;return [p]},ListPreviewBackups:async()=>{historyReads++;return {backups,unrecognized:0}},
     CreatePreviewProfileBackup:async()=>{calls++;backups=[created];if(scenario==='stale'){p={...initial,revision:initial.revision+1};throw 'preview record revision is stale'}
       if(scenario==='transport')throw Error('/private/unconfirmed');
       if(scenario==='wrongReceipt')return {backup:{...created,kernelDigest:vDigest(9)},durabilityUncertain:false};
       if(scenario==='missingReadback')backups=[];
       if(scenario==='changedProfile')p={...initial,remark:'Changed'};
       return {backup:created,durabilityUncertain:scenario==='durability'};
     }});
   const u=setup(st,{section:'profiles',locale:'en',binding:b});await openManualBackup(u);
   await until(()=>!u.query('#ob-manual-backup-consent').disabled);u.query('#ob-manual-backup-consent').click();await until(()=>!createBackupButton(u).disabled);createBackupButton(u).click();
   const message=scenario==='durability'?'Backup published, but disk durability is unconfirmed':scenario==='stale'?'Profile revision changed':'Operation result unconfirmed';
   await until(()=>u.query('[role=dialog]').textContent.includes(message));
   assert.equal(calls,1);assert(reads>=2);assert(historyReads>=3);assert(createBackupButton(u).disabled);assert(verifyBackupButton(u).disabled);assert(u.buttons().find(b=>b.textContent==='Read backup history').disabled);
   assert(u.buttons().find(b=>b.textContent==='Update Version').disabled);assert.doesNotMatch(u.root.innerHTML,/private\/unconfirmed|Local backup published; refreshed history/);
   if(scenario==='missingReadback'||scenario==='changedProfile')assert.match(u.query('[role=dialog]').textContent,/could not fully confirm/);
 });
});
test('Verification rejects another receipt and reports integrity failure without inferring verified status from metadata',async t=>{
 for(const mode of ['mismatch','integrity','transport'])await t.test(mode,async st=>{
   const p=vProfile(),one=vBackup(p,{id:id(713)}),two=vBackup(p,{id:id(714)});let calls=0,reads=0;
   const b=versionBinding({ListPreviewBackups:async()=>{reads++;return {backups:[one,two],unrecognized:0}},
     VerifyPreviewProfileBackup:async(...args)=>{calls++;assert.deepEqual(args,[p.id,one.id]);if(mode==='integrity')throw 'preview backup integrity verification failed';if(mode==='transport')throw Error('/private/verify');return two}});
   const u=setup(st,{section:'profiles',locale:'en',binding:b});await openManualBackup(u);await until(()=>u.query('#ob-manual-backup-select')?.options.length===3);
   selectOption(u.query('#ob-manual-backup-select'),one.id);await until(()=>!verifyBackupButton(u).disabled);verifyBackupButton(u).click();
   await until(()=>u.query('[role=dialog]').textContent.includes(mode==='integrity'?'did not pass integrity verification':'Operation result unconfirmed'));
   assert.equal(calls,1);assert(reads>=3);assert(verifyBackupButton(u).disabled);assert.doesNotMatch(u.root.innerHTML,/passed integrity verification at this check|private\/verify/);
 });
});
test('Local backup history remains available while independent version inventory is unresolved and late result cannot replace it',async t=>{
 const p=vProfile(),copy=vBackup(p,{id:id(715)});let inventoryRead,reads=0,verifyCalls=0;
 const b=versionBinding({ListInstalledKernels:async()=>new Promise(r=>{inventoryRead=r}),ListPreviewBackups:async()=>{reads++;return {backups:[copy],unrecognized:0}},
   VerifyPreviewProfileBackup:async(id,backupID)=>{verifyCalls++;assert.equal(id,p.id);assert.equal(backupID,copy.id);return copy}});
 const u=setup(t,{section:'profiles',locale:'en',binding:b});await until(()=>versionButton(u)&&!versionButton(u).disabled);versionButton(u).click();
 await until(()=>inventoryRead&&manualTab(u));assert(!manualTab(u).disabled);manualTab(u).click();
 await until(()=>u.query('#ob-manual-backup-select')?.options.length===2);
 selectOption(u.query('#ob-manual-backup-select'),copy.id);await until(()=>!verifyBackupButton(u).disabled);
 inventoryRead([]);await delay(30);assert(!verifyBackupButton(u).disabled);assert.equal(u.query('[role=tab][aria-selected=true]').textContent,'Local Backups');
 verifyBackupButton(u).click();await until(()=>u.query('[role=dialog]').textContent.includes('passed integrity verification at this check'));
 assert.equal(verifyCalls,1);assert(reads>=3);
});

const archiveProfile=(extra={})=>vProfile({name:'Archive example',favorite:true,remark:'Local note',archived:false,...extra});
const archiveButton=u=>u.buttons().find(b=>b.textContent==='Archive');
const archiveTab=u=>u.buttons().find(b=>b.textContent==='Recycle Bin');
const restoreButton=u=>u.buttons().find(b=>b.textContent==='Restore to List');
const confirmArchive=u=>u.buttons().find(b=>b.textContent==='Confirm Archive');
const confirmRestore=u=>u.buttons().find(b=>b.textContent==='Confirm Restore');
const modernArchiveBinding=(extra={})=>versionBinding({ListProfiles:async()=>[archiveProfile()],ListArchivedPreviewProfiles:async()=>[],ArchivePreviewProfile:async()=>{throw Error('unexpected archive')},RestoreArchivedPreviewProfile:async()=>{throw Error('unexpected restore')},...extra});
test('Archive wire requires explicit partitions, exact opposite marker+revision only, and preserves other receipt metadata',async t=>{
 const u=setup(t,{section:'profiles',locale:'en'});await until(()=>u.w.archiveModelFixture);
 const f=u.w.archiveModelFixture,active=f.parseProfile(archiveProfile()),archived={...active,archived:true,revision:active.revision+1};
 const b=modernArchiveBinding();
 assert(f.supportsArchiveAction(b,active,true));assert(f.supportsArchiveAction(b,archived,false));assert(!f.supportsArchiveAction(b,{...active,archived:undefined},true));assert(!f.supportsArchiveAction(b,archived,true));assert(!f.supportsArchiveAction(b,{...active,remark:undefined},true));
 assert.throws(()=>f.parseProfile({...active,archived:0}));assert.throws(()=>f.parseArchivedProfiles(null));assert.throws(()=>f.parseArchivedProfiles([active]));assert.throws(()=>f.parseArchivedProfiles([{...archived,archived:undefined}]));assert.throws(()=>f.parseArchivedProfiles([archived,archived]));
 await assert.rejects(()=>f.readSnapshot({...b,ListProfiles:async()=>[{...active,archived:undefined}]}));await assert.rejects(()=>f.readSnapshot({...b,ListProfiles:async()=>[archived]}));await assert.rejects(()=>f.readSnapshot({...b,ListProfiles:async()=>null}));
 assert.equal((await f.readSnapshot({ListProfiles:async()=>[{...active,archived:undefined}],ListGroups:async()=>[]})).profiles[0].archived,undefined);
 await assert.rejects(()=>f.readSnapshot({ListProfiles:async()=>[archived],ListGroups:async()=>[]}));
 const receipt=f.parseArchiveReceipt({profile:{...archived,dataDirId:'/private/identity'},durabilityUncertain:false},active,true);assert.equal(receipt.outcome,'archived');assert(!('dataDirId' in receipt.profile));
 for(const p of [{...archived,id:id(997)},{...archived,name:'Changed'},{...archived,groupId:''},{...archived,family:'firefox'},{...archived,version:'151.0.1.0'},{...archived,kernelDigest:vDigest(9)},{...archived,revision:active.revision},{...archived,revision:active.revision+2},{...archived,archived:false},{...archived,archived:undefined},{...archived,favorite:false},{...archived,remark:'Changed'}])assert.throws(()=>f.parseArchiveReceipt({profile:p,durabilityUncertain:false},active,true));
 assert.throws(()=>f.parseArchiveReceipt({profile:archived},active,true));
 assert.equal(f.parseArchiveReceipt({profile:{...archived,archived:false,revision:archived.revision+1},durabilityUncertain:true},archived,false).outcome,'durability');
 assert(f.coherentArchive({profiles:[active],groups:[]},[]));assert(!f.coherentArchive({profiles:[active],groups:[]},[archived]));
 assert(f.confirmedArchiveObservation(receipt,{active:{profiles:[],groups:[]},archived:[archived]}));assert(!f.confirmedArchiveObservation(receipt,{active:{profiles:[active],groups:[]},archived:[archived]}));assert(!f.confirmedArchiveObservation(receipt,{active:{profiles:[],groups:[]},archived:[{...archived,revision:archived.revision+1}]}));
 assert.throws(()=>f.parseFavoriteResult({profile:{...active,archived:true,favorite:false,revision:active.revision+1},durabilityUncertain:false},active,false));
 assert.throws(()=>f.parseRemarkResult({profile:{...active,archived:true,remark:'Changed',revision:active.revision+1},durabilityUncertain:false},active,'Changed'));
 assert.throws(()=>f.parseVersionReceipt({...vReceipt(active,vGeneration('151.0.1.0',vDigest(2))),after:{...active,version:'151.0.1.0',kernelDigest:vDigest(2),revision:active.revision+1,archived:true}},active,vGeneration('151.0.1.0',vDigest(2))));
});
test('Archive stays lazy, removes only the active row, retains favorite/note/pin; archived history permits only selected verification and restore never launches',async t=>{
 const original=archiveProfile(),other=archiveProfile({id:id(98),name:'Other active',favorite:false,remark:'Other note'}),copy=vBackup(original,{id:id(800)});
 let active=[original,other],archived=[],calls=[],archivedReads=0,stats=[],busy=[],finishArchive,finishActiveRead,finishArchivedRead,hold=false;
 const b=modernArchiveBinding({
   ListProfiles:async()=>hold?new Promise(r=>{finishActiveRead=()=>r(active)}):active,
   ListArchivedPreviewProfiles:async()=>{archivedReads++;return hold?new Promise(r=>{finishArchivedRead=()=>r(archived)}):archived},
   SetPreviewProfileFavorite:async()=>{throw Error('unexpected favorite')},SetPreviewProfileRemark:async()=>{throw Error('unexpected remark')},RenamePreviewProfile:async()=>{throw Error('unexpected rename')},
   ListPreviewBackups:async idArg=>{assert.equal(idArg,original.id);return {backups:[copy],unrecognized:0}},
   CreatePreviewProfileBackup:async()=>{throw Error('unexpected backup creation')},VerifyPreviewProfileBackup:async(...args)=>{calls.push(['verify',...args]);return copy},
   ArchivePreviewProfile:async(...args)=>{calls.push(['archive',...args]);return new Promise(r=>{finishArchive=()=>{active=[other];archived=[{...original,archived:true,revision:original.revision+1}];hold=true;r({profile:{...archived[0],dataDirId:'/private/retained'},durabilityUncertain:false})}})},
   RestoreArchivedPreviewProfile:async(...args)=>{calls.push(['restore',...args]);const restored={...archived[0],archived:false,revision:archived[0].revision+1};active=[restored,other];archived=[];return {profile:restored,durabilityUncertain:false}},
 });
 const u=setup(t,{section:'profiles',locale:'en',binding:b,onStats:s=>stats.push(s),onMutationBusyChange:v=>busy.push(v)});
 await until(()=>archiveButton(u)&&!archiveButton(u).disabled&&stats.at(-1)?.profileCount===2);assert.equal(archivedReads,0);assert.equal(calls.length,0);
 u.buttons().find(x=>x.textContent==='Favorites').click();await until(()=>u.query('tbody').children.length===1);
 archiveButton(u).click();await until(()=>confirmArchive(u)&&!confirmArchive(u).disabled);assert.equal(calls.length,0);assert.match(u.query('[role=dialog]').textContent,/data and backups are retained/);
 confirmArchive(u).click();confirmArchive(u).click();await until(()=>finishArchive&&busy.at(-1)===true);assert.deepEqual(calls,[['archive',original.id,original.revision]]);assert(archiveTab(u).disabled);assert(u.buttons().find(x=>x.textContent==='Cancel').disabled);
 finishArchive();await until(()=>finishActiveRead&&finishArchivedRead);assert.equal(busy.at(-1),true);finishArchivedRead();await delay(30);assert.equal(busy.at(-1),true);
 hold=false;finishActiveRead();await until(()=>!u.query('[role=dialog]')&&u.root.textContent.includes('Archived and confirmed by refreshed lists')&&stats.at(-1)?.profileCount===1);
 assert.equal(u.query('tbody').children.length,0);assert.equal(calls.length,1);assert.equal(busy.at(-1),false);
 archiveTab(u).click();await until(()=>restoreButton(u)&&!restoreButton(u).disabled);
 assert.equal(u.query('table').getAttribute('aria-label'),'Archived Profiles');assert.match(u.query('tbody').textContent,/Archive example.*Local note/s);assert(!u.query('.ob-rec-bookmark'));assert(!u.query('.ob-rec-note-icon'));assert(!u.buttons().find(x=>x.textContent==='Quick Create'));assert(!u.buttons().find(x=>x.textContent==='Open Profile'));assert.equal(stats.at(-1).profileCount,1);assert.doesNotMatch(u.root.innerHTML,/private\/retained|private\/user\/data/);
 u.buttons().find(x=>x.textContent==='Backup History').click();await until(()=>u.query('#ob-manual-backup-select')?.options.length===2);
 assert(u.buttons().find(x=>x.textContent==='Update Version').disabled);assert(u.buttons().find(x=>x.textContent==='Rollback Version').disabled);assert(!createBackupButton(u));assert.match(u.query('[role=dialog]').textContent,/Archived profiles can only read existing backup history/);
 selectOption(u.query('#ob-manual-backup-select'),copy.id);await until(()=>!verifyBackupButton(u).disabled);verifyBackupButton(u).click();
 await until(()=>u.query('[role=dialog]').textContent.includes('passed integrity verification at this check'));u.buttons().find(x=>x.textContent==='Close').click();await until(()=>!u.query('[role=dialog]')&&!restoreButton(u).disabled);
 restoreButton(u).click();await until(()=>confirmRestore(u)&&!confirmRestore(u).disabled);assert.equal(calls.length,2);assert.match(u.query('[role=dialog]').textContent,/does not restore a backup, change versions or launch a browser/);
 confirmRestore(u).click();await until(()=>u.root.textContent.includes('Restored to the active list and confirmed')&&!u.query('[role=dialog]')&&stats.at(-1)?.profileCount===2);
 assert.deepEqual(calls,[['archive',original.id,original.revision],['verify',original.id,copy.id],['restore',original.id,original.revision+1]]);assert.equal(archived.length,0);assert.equal(active[0].revision,original.revision+2);assert.equal(active[0].family,original.family);assert.equal(active[0].kernelDigest,original.kernelDigest);assert.equal(active[0].favorite,original.favorite);assert.equal(active[0].remark,original.remark);
 u.buttons().find(x=>x.textContent==='Favorites').click();await until(()=>u.query('table').getAttribute('aria-label')==='Profile Management'&&u.query('tbody').children.length===1);
 assert.match(u.query('tbody').textContent,/Archive example/);assert.equal(u.query('.ob-rec-bookmark').getAttribute('aria-pressed'),'true');
});
test('Archive and restore fail closed for running, unresolved recovery, failed marker scan, or crossed/malformed partitions',async t=>{
 const active=archiveProfile(),old=archiveProfile({id:id(99),name:'Archived example',archived:true,revision:6});let markers=[],observed=[runStatus(active.id,'running')],invalid=false,overlap=false,failMarkers=false,calls=0;
 const b=modernArchiveBinding({ListPreviewProcesses:async()=>observed,ListPreviewRecoveries:async()=>{if(failMarkers)throw Error('/private/recovery');return markers},
   ListArchivedPreviewProfiles:async()=>invalid?[{...old,archived:undefined}]:overlap?[old,{...active,archived:true}]:[old],ArchivePreviewProfile:async()=>{calls++;throw Error('unexpected')},RestoreArchivedPreviewProfile:async()=>{calls++;throw Error('unexpected')}});
 const u=setup(t,{section:'profiles',locale:'en',binding:b});await until(()=>archiveButton(u)&&u.root.textContent.includes('Observed running'));assert(archiveButton(u).disabled);
 observed=[];markers=[{profileId:active.id,state:'required'},{profileId:old.id,state:'unknown'}];u.buttons().find(x=>x.textContent==='Refresh process status').click();await until(()=>u.root.textContent.includes('Recovery required'));assert(archiveButton(u).disabled);
 archiveTab(u).click();await until(()=>restoreButton(u));assert(restoreButton(u).disabled);assert(u.buttons().find(x=>x.textContent==='Backup History').disabled);
 markers=[];failMarkers=true;u.query('[aria-label=Refresh]').click();await until(()=>u.query('.ob-archive-table')?.getAttribute('aria-label')==='Archived Profiles'&&restoreButton(u).disabled&&!u.query('[aria-label=Refresh]').disabled);assert(restoreButton(u).disabled);
 failMarkers=false;u.query('[aria-label=Refresh]').click();await until(()=>!restoreButton(u).disabled);
 overlap=true;u.query('[aria-label=Refresh]').click();await until(()=>u.root.textContent.includes('Active and archived records are not coherently confirmed'));assert(restoreButton(u).disabled);assert.match(u.query('.ob-rec-footer').textContent,/Total —/);
 overlap=false;invalid=true;u.query('[aria-label=Refresh]').click();await until(()=>u.root.textContent.includes('Could not read or confirm the archive list'));assert(restoreButton(u).disabled);assert.doesNotMatch(u.root.innerHTML,/private\/recovery/);assert.equal(calls,0);
});
test('Old host remains active-only; modern missing/mixed archive markers reject the active list and never enable actions',async t=>{
 const old=makeProfile(4),modern=archiveProfile();const u=setup(t,{section:'profiles',locale:'en',binding:{ListProfiles:async()=>[old],ListGroups:async()=>[group]}});
 await until(()=>u.query('tbody')?.children.length===1);assert(u.buttons().find(x=>x.textContent==='Recycle Bin').disabled);assert(!archiveButton(u));
 for(const malformed of [[{...modern,archived:undefined}],[modern,{...old,archived:true}],null]){
   u.open({section:'profiles',locale:'en',binding:modernArchiveBinding({ListProfiles:async()=>malformed})});
   await until(()=>u.root.textContent.includes('Could not read local lists'));assert.equal(u.query('tbody').children.length,0);assert(!archiveButton(u));assert.match(u.query('.ob-rec-footer').textContent,/Total —/);
 }
});
test('Archive transition stale, durability, unknown or mismatched observation remain distinct and never replay',async t=>{
 for(const mode of ['stale','durability','transport','badReceipt','badReadback','overlap'])await t.test(mode,async st=>{
   const original=archiveProfile();let active=[original],archived=[],calls=0,readActive=0,readArchive=0,busy=[];
   const b=modernArchiveBinding({ListProfiles:async()=>{readActive++;return active},ListArchivedPreviewProfiles:async()=>{readArchive++;return archived},
    ArchivePreviewProfile:async(id,revision)=>{
      calls++;assert.equal(id,original.id);assert.equal(revision,original.revision);
      if(mode==='stale'){active=[{...original,revision:original.revision+1}];throw 'preview record revision is stale'}
      const next={...original,archived:true,revision:original.revision+1};active=mode==='overlap'?[original]:[];archived=mode==='badReadback'?[{...next,remark:'Unexpected change'}]:[next];
      if(mode==='transport')throw Error('/private/archive-result');
      return {profile:mode==='badReceipt'?{...next,kernelDigest:vDigest(9)}:next,durabilityUncertain:mode==='durability'}
    }});
   const u=setup(st,{section:'profiles',locale:'en',binding:b,onMutationBusyChange:v=>busy.push(v)});await until(()=>archiveButton(u)&&!archiveButton(u).disabled);
   archiveButton(u).click();await until(()=>confirmArchive(u)&&!confirmArchive(u).disabled);confirmArchive(u).click();
   const expected=mode==='stale'?'Profile revision changed':mode==='durability'?'Archive state change published, but disk durability is unconfirmed':'Archive state change result unconfirmed';
   await until(()=>!u.query('[role=dialog]')&&u.root.textContent.includes(expected)&&busy.at(-1)===false);
   assert.equal(calls,1);assert(readActive>=3);assert(readArchive>=2);assert.doesNotMatch(u.root.innerHTML,/private\/archive-result|Archived and confirmed by refreshed lists/);
   await delay(20);assert.equal(calls,1);
 });
});

const atomicView=(profiles=[archiveProfile()],groups=[group])=>({profiles,groups,consistency:'atomic'});
test('Atomic snapshot wire is one strict non-null active partition with complete typed fields, unique records, FK, and safe projection',async t=>{
 const u=setup(t,{section:'profiles',locale:'en'});await until(()=>u.w.snapshotModelFixture);
 const f=u.w.snapshotModelFixture,p=archiveProfile(),other=archiveProfile({id:id(98),groupId:'',favorite:false,remark:''});
 const raw={...atomicView([other,p]),path:'/private/raw',profiles:[{...other,dataDirId:'/private/identity'},p]};
 const result=f.parseAtomicSnapshot(raw);assert.equal(result.consistency,'atomic');assert.equal(result.profiles[0].id,other.id);assert.equal(result.profiles[1].id,p.id);assert(!('path' in result));assert(!('dataDirId' in result.profiles[0]));assert.equal(result.profiles[0].favorite,false);
 assert.equal(f.parseAtomicSnapshot(atomicView([],[])).profiles.length,0);
 for(const bad of [null,[],{...raw,consistency:undefined},{...raw,consistency:'legacy-split'},{...raw,profiles:null},{...raw,groups:null},{...raw,profiles:undefined},{...raw,groups:undefined},
   atomicView([{...p,archived:undefined}]),atomicView([{...p,archived:true}]),atomicView([{...p,archived:0}]),atomicView([{...p,favorite:undefined}]),atomicView([{...p,favorite:0}]),atomicView([{...p,remark:undefined}]),atomicView([{...p,remark:null}]),atomicView([{...p,remark:'https://fixture.invalid'}]),
   atomicView([{...p,kernelDigest:undefined}]),atomicView([{...p,kernelDigest:'A'.repeat(64)}]),atomicView([{...p,groupId:id(4000)}]),atomicView([p],[]),atomicView([p,p]),atomicView([p],[group,group]),
   atomicView([p],[{...group,revision:0}]),atomicView(Array(1)),atomicView(Array(10001)),atomicView([],Array(10001))])assert.throws(()=>f.parseAtomicSnapshot(bad));
});
test('Atomic getter is authoritative, standalone, and never downgrades on malformed or failed response; old split remains compatible',async t=>{
 const u=setup(t,{section:'profiles',locale:'en'});await until(()=>u.w.snapshotModelFixture);
 const f=u.w.snapshotModelFixture,p=archiveProfile();let calls=[],reply=atomicView([p]),fail=false;
 const binding={GetPreviewProfileSnapshot:async()=>{calls.push('atomic');if(fail)throw Error('/private/snapshot');return reply},ListProfiles:async()=>{calls.push('profiles');return [p]},ListGroups:async()=>{calls.push('groups');return [group]}};
 assert(f.hasProfileBinding({GetPreviewProfileSnapshot:binding.GetPreviewProfileSnapshot}));assert(!f.hasProfileBinding({ListProfiles:binding.ListProfiles}));assert(!f.hasProfileBinding({ListGroups:binding.ListGroups}));
 assert.equal((await f.readSnapshot(binding)).consistency,'atomic');assert.deepEqual(calls,['atomic']);reply={...reply,groups:null};
 await assert.rejects(()=>f.readSnapshot(binding));assert.deepEqual(calls,['atomic','atomic']);fail=true;await assert.rejects(()=>f.readSnapshot(binding));assert.deepEqual(calls,['atomic','atomic','atomic']);
 await assert.rejects(()=>f.readSnapshot({...binding,GetPreviewProfileSnapshot:null}));assert.deepEqual(calls,['atomic','atomic','atomic']);
 const legacy=await f.readSnapshot({ListProfiles:async()=>{calls.push('profiles');return [makeProfile(1,{groupId:id(444)})]},ListGroups:async()=>{calls.push('groups');return null}});
 assert.equal(legacy.consistency,'legacy-split');assert.equal(legacy.profiles[0].archived,undefined);assert.equal(legacy.groups.length,0);assert.deepEqual(calls.slice(-2),['profiles','groups']);
});
test('Atomic-only renderer preserves last data but withdraws counts and edit capability after malformed observation; manual refresh recovers without split fallback',async t=>{
 const p=archiveProfile(),stats=[];let calls=0,reply=atomicView([p]);
 const b={GetPreviewProfileSnapshot:async()=>{calls++;return reply},RenamePreviewProfile:async()=>{throw Error('unexpected mutation')},ListPreviewProcesses:async()=>[],ListPreviewRecoveries:async()=>[],StartPreviewProfile:async()=>{throw Error('unexpected launch')},StopPreviewProfile:async()=>{throw Error('unexpected stop')}};
 const u=setup(t,{section:'profiles',locale:'en',binding:b,onStats:s=>stats.push(s)});
 await until(()=>u.query('tbody')?.children.length===1&&stats.at(-1)?.profileCount===1);assert.equal(calls,1);
 assert(u.buttons().find(b=>b.textContent==='Favorites')&&!u.buttons().find(b=>b.textContent==='Favorites').disabled);
 reply=atomicView([{...p,groupId:id(3000)}]);u.query('[aria-label=Refresh]').click();await until(()=>u.root.textContent.includes('last successfully loaded')&&stats.at(-1)?.profileCount===undefined);
 assert.match(u.query('tbody').textContent,/Archive example/);assert.equal(calls,2);assert(u.buttons().find(b=>b.textContent==='Open Profile').disabled);
 reply=atomicView([],[]);u.query('[aria-label=Refresh]').click();await until(()=>stats.at(-1)?.profileCount===0&&!u.query('[role=alert]'));assert.equal(calls,3);assert(!u.buttons().find(b=>b.textContent==='Favorites').disabled);
});
test('Late atomic response and late legacy response cannot cross a changed native binding owner',async t=>{
 const p=archiveProfile();let fulfillOld,fulfillLegacy;
 const first={GetPreviewProfileSnapshot:()=>new Promise(r=>{fulfillOld=r})},u=setup(t,{section:'profiles',locale:'en',binding:first});
 await until(()=>fulfillOld);
 const second={ListProfiles:()=>new Promise(r=>{fulfillLegacy=r}),ListGroups:async()=>[group]};
 u.open({section:'profiles',locale:'en',binding:second});await until(()=>fulfillLegacy);
 fulfillOld(atomicView([p]));await delay(20);assert(!u.query('tbody')?.textContent.includes(p.name));
 const stats=[],third={GetPreviewProfileSnapshot:async()=>atomicView([archiveProfile({id:id(102),name:'Current atomic'})])};
 u.open({section:'profiles',locale:'en',binding:third,onStats:s=>stats.push(s)});await until(()=>u.query('tbody')?.textContent.includes('Current atomic')&&stats.at(-1)?.profileCount===1);assert.equal(stats.at(-1).runningCount,undefined);fulfillLegacy([makeProfile(4)]);await delay(20);assert.match(u.query('tbody').textContent,/Current atomic/);assert.doesNotMatch(u.query('tbody').textContent,/Example window 4|Archive example/);
});
test('Atomic-host profile creation receipt must include exact active marker, empty note, false favorite, and pinned digest even for independent bindings',async t=>{
 const u=setup(t,{section:'profiles',locale:'en'});await until(()=>u.w.snapshotModelFixture);
 const f=u.w.snapshotModelFixture,p=archiveProfile({name:'New profile',revision:1,favorite:false,remark:'',archived:false}),generation=vGeneration(p.version,p.kernelDigest),draft={name:p.name,groupId:p.groupId,generation};
 let reply=p,calls=0;
 const binding={GetPreviewProfileSnapshot:async()=>atomicView([reply]),ListInstalledKernels:async()=>[generation],CreatePreviewProfile:async()=>{calls++;return {profile:reply,durabilityUncertain:false}}};
 assert.equal(await f.saveDraft(binding,{kind:'profile'},draft),'saved');
 for(const row of [{...p,archived:undefined},{...p,archived:true},{...p,favorite:undefined},{...p,favorite:true},{...p,remark:undefined},{...p,remark:'Changed'},{...p,kernelDigest:undefined},{...p,kernelDigest:vDigest(9)}]){
   reply=row;assert.equal(await f.saveDraft(binding,{kind:'profile'},draft),'failed');
 }
 assert.equal(calls,9);
});

const emptyProject={id:id(900),name:'Empty example project',revision:3};
const archivedProject={id:id(901),name:'Archived reference project',revision:2};
const reviewRemove=(u,name=emptyProject.name)=>u.query('button[aria-label="Review Removal · '+name+'"]');
const removeConfirm=u=>u.buttons().find(b=>b.textContent==='Confirm Removal');
function groupRemovalBinding(extra={}){
 return {GetPreviewProfileSnapshot:async()=>atomicView([], [emptyProject]),ListArchivedPreviewProfiles:async()=>[],DeleteEmptyPreviewGroup:async()=>{throw Error('unexpected empty group removal')},...extra};
}
test('Empty project removal model requires exact atomic+archive partition, current revision, no references, and exact true receipt',async t=>{
 const u=setup(t,{section:'groups',locale:'en'});await until(()=>u.w.groupRemovalModelFixture);
 const f=u.w.groupRemovalModelFixture,b=groupRemovalBinding(),p=archiveProfile({groupId:group.id}),old=archiveProfile({id:id(801),archived:true,groupId:archivedProject.id});
 const active=f.parseAtomicSnapshot(atomicView([p],[emptyProject,group,archivedProject])),archived=f.parseArchivedProfiles([old]);
 assert(f.supportsEmptyGroupRemoval(b));for(const field of ['GetPreviewProfileSnapshot','ListArchivedPreviewProfiles','DeleteEmptyPreviewGroup'])assert(!f.supportsEmptyGroupRemoval({...b,[field]:undefined}));
 const eligible=f.reviewEmptyGroup(emptyProject,{active,archived});assert.equal(eligible.state,'eligible');assert.equal(eligible.activeCount,0);assert.equal(eligible.archivedCount,0);
 const referenced=f.reviewEmptyGroup(archivedProject,{active,archived});assert.equal(referenced.state,'inUse');assert.equal(referenced.activeCount,0);assert.equal(referenced.archivedCount,1);
 const both=f.reviewEmptyGroup(group,{active,archived:[{...old,groupId:group.id}]});assert.equal(both.state,'inUse');assert.equal(both.activeCount,1);assert.equal(both.archivedCount,1);
 for(const observation of [{active},{archived},{active:{...active,consistency:'legacy-split'},archived},{active,archived:[{...old,groupId:id(999)}]},{active,archived:[{...old,id:p.id}]},{active,archived:[{...old,archived:false}]},{active,archived:[{...old,favorite:undefined}]},{active,archived:[old,old]}])assert.equal(f.reviewEmptyGroup(emptyProject,observation).state,'unconfirmed');
 assert.equal(f.reviewEmptyGroup({...emptyProject,revision:4},{active,archived}).state,'stale');assert.equal(f.reviewEmptyGroup({...emptyProject,name:'Changed'},{active,archived}).state,'stale');assert.equal(f.reviewEmptyGroup({id:id(555),name:'Missing',revision:1},{active,archived}).state,'stale');
 const receipt=f.parseGroupRemovalReceipt({id:emptyProject.id,deleted:true,durabilityUncertain:false,path:'/private/ignore'},emptyProject);assert.equal(receipt.deleted,true);assert(!('path' in receipt));
 for(const raw of [null,{},[],{...receipt,id:group.id},{...receipt,deleted:false},{...receipt,durabilityUncertain:undefined},{...receipt,durabilityUncertain:0}])assert.throws(()=>f.parseGroupRemovalReceipt(raw,emptyProject));
 assert.equal(f.parseGroupRemovalReceipt({...receipt,durabilityUncertain:true},emptyProject).durabilityUncertain,true);
 assert(f.confirmedGroupRemoval(receipt,{active:{...active,groups:[group,archivedProject]},archived}));assert(!f.confirmedGroupRemoval(receipt,{active,archived}));assert(!f.confirmedGroupRemoval(receipt,{active:{...active,groups:[group,archivedProject]},archived:[{...old,groupId:emptyProject.id}]}));assert(!f.confirmedGroupRemoval(receipt,{active:{...active,groups:[group,archivedProject]}}));
 assert.equal(f.groupRemovalError('group still has profiles'),'inUse');assert.equal(f.groupRemovalError('preview record revision is stale'),'stale');assert.equal(f.groupRemovalError('preview record not found'),'stale');assert.equal(f.groupRemovalError(Error('/private/unknown')),'uncertain');
});
test('Review is lazy and distinguishes active and archived refs; exact name and recheck precede removal, lock lasts through both readbacks',async t=>{
 const p=archiveProfile({groupId:group.id}),old=archiveProfile({id:id(803),archived:true,groupId:archivedProject.id});
 let groups=[emptyProject,group,archivedProject],archived=[old],calls=[],activeReads=0,archiveReads=0,processReads=0,recoveryReads=0,busy=[],phase='normal',finishPreActive,finishPreArchive,finishDelete,finishPostActive,finishPostArchive;
 const b=groupRemovalBinding({
   GetPreviewProfileSnapshot:async()=>{activeReads++;if(phase==='pre')return new Promise(r=>{finishPreActive=()=>r(atomicView([p],groups))});if(phase==='post')return new Promise(r=>{finishPostActive=()=>r(atomicView([p],groups))});return atomicView([p],groups)},
   ListArchivedPreviewProfiles:async()=>{archiveReads++;if(phase==='pre')return new Promise(r=>{finishPreArchive=()=>r(archived)});if(phase==='post')return new Promise(r=>{finishPostArchive=()=>r(archived)});return archived},
   ListPreviewProcesses:async()=>{processReads++;return []},ListPreviewRecoveries:async()=>{recoveryReads++;return []},StartPreviewProfile:async()=>{throw Error('unexpected launch')},StopPreviewProfile:async()=>{throw Error('unexpected stop')},
   DeleteEmptyPreviewGroup:async(...args)=>{calls.push(args);return new Promise(r=>{finishDelete=()=>{groups=groups.filter(g=>g.id!==emptyProject.id);phase='post';r({id:emptyProject.id,deleted:true,durabilityUncertain:false,path:'/private/hidden'})}})},
 });
 const u=setup(t,{section:'groups',locale:'en',binding:b,onMutationBusyChange:v=>busy.push(v)});
 await until(()=>reviewRemove(u)&&!reviewRemove(u).disabled&&processReads===1&&recoveryReads===1);assert.equal(activeReads,1);assert.equal(archiveReads,0);assert(reviewRemove(u,group.name).disabled);assert(!reviewRemove(u,archivedProject.name).disabled);
 reviewRemove(u,archivedProject.name).click();await until(()=>u.query('[role=dialog]')?.textContent.includes('still referenced by an active or archived profile'));
 assert(removeConfirm(u).disabled);assert.equal(u.query('.ob-rec-group-removal-dialog dl dd:nth-of-type(1)').textContent,'0');assert.equal(u.query('.ob-rec-group-removal-dialog dl dd:nth-of-type(2)').textContent,'1');
 assert.equal(calls.length,0);u.buttons().find(b=>b.textContent==='Cancel').click();await until(()=>!u.query('[role=dialog]')&&!reviewRemove(u).disabled);
 reviewRemove(u).click();await until(()=>u.query('[role=dialog]')?.textContent.includes('No profile references were found'));assert.equal(calls.length,0);assert.match(u.query('[role=dialog]').textContent,new RegExp(emptyProject.name));assert.match(u.query('[role=dialog]').textContent,/does not delete any profile, browser data or backup/);
 const input=u.query('#ob-group-removal-name');assert(removeConfirm(u).disabled);setInput(input,emptyProject.name.toUpperCase());await delay(10);assert(removeConfirm(u).disabled);setInput(input,emptyProject.name);await until(()=>!removeConfirm(u).disabled);
 phase='pre';removeConfirm(u).click();removeConfirm(u).click();await until(()=>finishPreActive&&finishPreArchive&&busy.at(-1)===true);
 assert.equal(calls.length,0);assert(removeConfirm(u).disabled);assert(u.buttons().find(b=>b.textContent==='Cancel').disabled);assert(reviewRemove(u).disabled);finishPreActive();await delay(20);assert.equal(calls.length,0);assert.equal(busy.at(-1),true);
 phase='normal';finishPreArchive();await until(()=>finishDelete);assert.deepEqual(calls,[[emptyProject.id,emptyProject.revision]]);assert.match(u.query('tbody').textContent,new RegExp(emptyProject.name));
 finishDelete();await until(()=>finishPostActive&&finishPostArchive);assert.equal(busy.at(-1),true);assert.match(u.query('tbody').textContent,new RegExp(emptyProject.name));
 finishPostArchive();await delay(20);assert.equal(busy.at(-1),true);phase='normal';finishPostActive();
 await until(()=>!u.query('[role=dialog]')&&u.root.textContent.includes('Empty project metadata removed and confirmed')&&busy.at(-1)===false);
 assert.equal(calls.length,1);assert(!u.query('tbody').textContent.includes(emptyProject.name));assert.match(u.query('tbody').textContent,new RegExp(archivedProject.name));assert.match(u.query('tbody').textContent,new RegExp(group.name));
 assert.equal(activeReads,5);assert.equal(archiveReads,4);assert.equal(processReads,1);assert.equal(recoveryReads,1);assert.doesNotMatch(u.root.innerHTML,/private\/hidden/);assert.equal(p.groupId,group.id);assert.equal(old.groupId,archivedProject.id);
});
test('A new reference, changed revision or failed preflight after named confirmation prevents any native removal request',async t=>{
 for(const mode of ['active','archived','changed','archiveReadError','atomicReadError'])await t.test(mode,async st=>{
   let groups=[emptyProject],active=[],archive=[],failArchive=false,failActive=false,calls=0;
   const b=groupRemovalBinding({GetPreviewProfileSnapshot:async()=>{if(failActive)throw Error('/private/active');return atomicView(active,groups)},ListArchivedPreviewProfiles:async()=>{if(failArchive)throw Error('/private/archive');return archive},DeleteEmptyPreviewGroup:async()=>{calls++;throw Error('unexpected removal')}});
   const u=setup(st,{section:'groups',locale:'en',binding:b});await until(()=>reviewRemove(u)&&!reviewRemove(u).disabled);reviewRemove(u).click();await until(()=>u.query('[role=dialog]')?.textContent.includes('No profile references were found'));
   setInput(u.query('#ob-group-removal-name'),emptyProject.name);await until(()=>!removeConfirm(u).disabled);
   if(mode==='active')active=[archiveProfile({groupId:emptyProject.id})];if(mode==='archived')archive=[archiveProfile({groupId:emptyProject.id,archived:true})];
   if(mode==='changed')groups=[{...emptyProject,name:'Changed project',revision:emptyProject.revision+1}];if(mode==='archiveReadError')failArchive=true;if(mode==='atomicReadError')failActive=true;
   removeConfirm(u).click();const expected=mode==='active'||mode==='archived'?'still referenced by an active or archived profile':mode==='changed'?'project has changed or is no longer present':'no removal request was sent';
   await until(()=>!u.query('[role=dialog]')&&u.root.textContent.includes(expected));
   assert.equal(calls,0);assert.doesNotMatch(u.root.innerHTML,/private\/active|private\/archive|Empty project metadata removed and confirmed/);
 });
});
test('Initial review cannot confirm unknown archive data, overlapping partitions or stale project, and legacy partial capability remains disabled',async t=>{
 for(const mode of ['missingGetter','missingArchive','missingDelete','invalidArchive','overlap','orphan','stale'])await t.test(mode,async st=>{
   const p=archiveProfile({groupId:group.id});let groups=[emptyProject,group],archives=[],calls=0,reads=0;
   const b=groupRemovalBinding({GetPreviewProfileSnapshot:async()=>{reads++;if(mode==='stale'&&reads>1)groups=[{...emptyProject,revision:4},group];return atomicView([p],groups)},
     ListArchivedPreviewProfiles:async()=>{if(mode==='invalidArchive')return null;if(mode==='overlap')return [{...p,archived:true}];if(mode==='orphan')return [archiveProfile({id:id(815),archived:true,groupId:id(987)})];return archives},
     DeleteEmptyPreviewGroup:async()=>{calls++;throw Error('unexpected')}});
   if(mode==='missingGetter'){delete b.GetPreviewProfileSnapshot;b.ListProfiles=async()=>[p];b.ListGroups=async()=>groups}
   if(mode==='missingArchive')delete b.ListArchivedPreviewProfiles;if(mode==='missingDelete')delete b.DeleteEmptyPreviewGroup;
   const u=setup(st,{section:'groups',locale:'en',binding:b});await until(()=>reviewRemove(u));
   if(mode.startsWith('missing')){assert(reviewRemove(u).disabled);reviewRemove(u).click();assert.equal(u.query('[role=dialog]'),null);assert.equal(calls,0);return}
   await until(()=>!reviewRemove(u).disabled);reviewRemove(u).click();await until(()=>u.query('[role=dialog] [role=alert]'));
   assert(removeConfirm(u).disabled);assert(u.query('#ob-group-removal-name').disabled);assert.equal(calls,0);
 });
});
test('Published uncertain, rejected exact native removal, malformed or missing receipt and mismatched readback stay distinct, no replay',async t=>{
 for(const mode of ['durability','stale','inUse','missing','transport','badReceipt','readbackPresent','readbackArchiveUnknown'])await t.test(mode,async st=>{
   let groups=[emptyProject],archives=[],calls=0,activeReads=0,archiveReads=0,failArchive=false;
   const b=groupRemovalBinding({
     GetPreviewProfileSnapshot:async()=>{activeReads++;return atomicView([],groups)},ListArchivedPreviewProfiles:async()=>{archiveReads++;if(failArchive)throw Error('/private/archive-read');return archives},
     DeleteEmptyPreviewGroup:async(id,revision)=>{
       calls++;assert.equal(id,emptyProject.id);assert.equal(revision,emptyProject.revision);
       if(mode==='stale')throw 'preview record revision is stale';if(mode==='inUse'){archives=[archiveProfile({archived:true,groupId:emptyProject.id})];throw 'group still has profiles'}if(mode==='missing'){groups=[];throw 'preview record not found'}
       if(mode!=='readbackPresent')groups=[];if(mode==='transport')throw Error('/private/remove');
       if(mode==='readbackArchiveUnknown')failArchive=true;
       return {id:mode==='badReceipt'?group.id:id,deleted:true,durabilityUncertain:mode==='durability'}
     }});
   const u=setup(st,{section:'groups',locale:'en',binding:b});await until(()=>reviewRemove(u)&&!reviewRemove(u).disabled);reviewRemove(u).click();await until(()=>u.query('[role=dialog]')?.textContent.includes('No profile references were found'));setInput(u.query('#ob-group-removal-name'),emptyProject.name);await until(()=>!removeConfirm(u).disabled);removeConfirm(u).click();
   const expected=mode==='durability'?'disk durability is unconfirmed':mode==='inUse'?'still referenced by an active or archived profile':mode==='stale'||mode==='missing'?'project has changed or is no longer present':'Empty project removal result unconfirmed';
   await until(()=>!u.query('[role=dialog]')&&u.root.textContent.includes(expected));assert.equal(calls,1);assert.equal(activeReads,4);assert.equal(archiveReads,3);assert.doesNotMatch(u.root.innerHTML,/private\/remove|private\/archive-read|Empty project metadata removed and confirmed/);await delay(20);assert.equal(calls,1);
 });
});

test('A retiring native binding cannot publish a late process observation or unlock the new owner command',async t=>{
  const prior=makeProfile(201),current=makeProfile(202),busy=[],calls=[];
  let first,second,oldReads=0,nextReads=0,observed=[];
  const old={ListProfiles:async()=>[prior],ListGroups:async()=>[group],ListPreviewProcesses:async()=>{oldReads++;return []},ListPreviewRecoveries:async()=>[],
     StartPreviewProfile(id,revision){calls.push(['old',id,revision]);return new Promise(resolve=>first=resolve)},StopPreviewProfile:async()=>{}};
  const next={ListProfiles:async()=>[current],ListGroups:async()=>[group],ListPreviewProcesses:async()=>{nextReads++;return observed},ListPreviewRecoveries:async()=>[],
     StartPreviewProfile(id,revision){calls.push(['new',id,revision]);return new Promise(resolve=>second=resolve)},StopPreviewProfile:async()=>{}};
  const u=setup(t,{section:'profiles',locale:'en',binding:old,onMutationBusyChange:b=>busy.push(['old',b])});
  const action=()=>u.buttons().find(b=>b.textContent==='Open Profile');
  await until(()=>action()&&!action().disabled);
  action().click();await until(()=>first);
  u.open({section:'profiles',locale:'en',binding:next,onMutationBusyChange:b=>busy.push(['new',b])});
  await until(()=>u.query('tbody').textContent.includes(current.name)&&action()&&!action().disabled);
  action().click();await until(()=>second);
  const oldReadsBefore=oldReads,nextReadsBefore=nextReads;
  first(runStatus(prior.id,'running'));await delay(50);
  assert.deepEqual(busy,[['old',true],['old',false],['new',true]]);
  assert(u.buttons().find(b=>b.textContent==='Requesting start…').disabled);
  assert.equal(oldReads,oldReadsBefore);assert.equal(nextReads,nextReadsBefore);
  observed=[runStatus(current.id,'running')];second(observed[0]);
  await until(()=>u.root.textContent.includes('Observed running')&&u.buttons().find(b=>b.textContent==='Stop Profile'&&!b.disabled));
  assert.deepEqual(busy,[['old',true],['old',false],['new',true],['new',false]]);
  assert.deepEqual(calls,[['old',prior.id,prior.revision],['new',current.id,current.revision]]);
});
test('Null native process or recovery inventory is malformed, not a known empty Opened list',async t=>{
  const row=makeProfile(203),stats=[];let observed=null,markers=[],calls=0;
  const b={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>observed,ListPreviewRecoveries:async()=>markers,
      StartPreviewProfile:async()=>{calls++;throw Error('unexpected')},StopPreviewProfile:async()=>{calls++;throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b,onStats:value=>stats.push(value)});
  const button=name=>u.buttons().find(b=>b.textContent===name);
  await until(()=>u.root.textContent.includes('Process status read failed'));
  assert(button('Open Profile').disabled);
  button('Opened').click();await until(()=>u.query('.ob-rec-empty')?.textContent.includes('list is unconfirmed'));
  assert.match(u.query('.ob-rec-footer').textContent,/Total —/);assert.equal(stats.at(-1).runningCount,undefined);
  observed=[];markers=null;
  u.query('[aria-label=Refresh]').click();await until(()=>u.root.textContent.includes('Recovery marker read failed'));
  assert.match(u.query('.ob-rec-footer').textContent,/Total —/);
  markers=[];u.query('[aria-label=Refresh]').click();await until(()=>u.query('.ob-rec-empty')?.textContent==='No confirmed opened profiles');
  assert.equal(stats.at(-1).runningCount,0);assert.equal(calls,0);
});

test('The last observed start uses native UTC nanoseconds and rejects malformed or backwards timestamp receipts',async t=>{
  const row=makeProfile(204);
  let observed=[runStatus(row.id,'running',{startedAt:'2026-02-30T12:00:00Z'})];
  const b={ListProfiles:async()=>[row],ListGroups:async()=>[group],ListPreviewProcesses:async()=>observed,ListPreviewRecoveries:async()=>[],
    StartPreviewProfile:async()=>{throw Error('unexpected')},StopPreviewProfile:async()=>{throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b}),button=name=>u.buttons().find(b=>b.textContent===name);
  await until(()=>u.root.textContent.includes('Process status read failed'));assert.equal(u.query('tbody time'),null);
  observed=[runStatus(row.id,'exited',{startedAt:'2026-12-01T12:00:00.123456789Z',endedAt:'2026-12-01T12:00:00.123456788Z'})];
  button('Refresh process status').click();await delay(30);assert(u.root.textContent.includes('Process status read failed'));assert.equal(u.query('tbody time'),null);
  observed=[{...observed[0],endedAt:'2026-12-01T12:00:00.123456790Z'}];button('Refresh process status').click();
  await until(()=>u.query('tbody time'));
  assert.equal(u.query('tbody time').getAttribute('datetime'),'2026-12-01T12:00:00.123456789Z');
  assert.match(u.query('tbody time').getAttribute('title'),/not historical records/);
});

test('Batch project move preflight, uncertain/durability/wrong receipt stop all remaining selected rows; no automatic replay',async t=>{
  for(const mode of ['changed','durability','transport','wrongReceipt','readback'])await t.test(mode,async st=>{
    const target={id:id(811),name:'Destination',revision:2},first=archiveProfile({id:id(8111),name:'First',groupId:group.id}),second=archiveProfile({id:id(8112),name:'Second',groupId:group.id});
    let profiles=[first,second],groups=[group,target],calls=[],failReadback=false;
    const b={GetPreviewProfileSnapshot:async()=>{if(failReadback)throw Error('/private/readback');return atomicView(profiles,groups)},
      RenamePreviewProfile:async(idArg,revision,name,dest)=>{
        calls.push([idArg,revision,name,dest]);const prior=profiles.find(p=>p.id===idArg);
        const after={...prior,groupId:dest,revision:revision+1};profiles=profiles.map(p=>p.id===idArg?after:p);
        if(mode==='transport')throw Error('/private/transport');
        if(mode==='readback')failReadback=true;
        return {profile:mode==='wrongReceipt'?{...after,remark:'Unreviewed change'}:after,durabilityUncertain:mode==='durability'};
      }};
    const u=setup(st,{section:'profiles',locale:'en',binding:b}),button=name=>u.buttons().find(x=>x.textContent.trim()===name);
    await until(()=>u.query('[aria-label="Select profiles on this page"]')&&!u.query('[aria-label="Select profiles on this page"]').disabled);
    u.query('[aria-label="Select profiles on this page"]').click();await until(()=>button('Move to project (2)'));
    button('Move to project (2)').click();await until(()=>u.query('#ob-batch-project'));selectOption(u.query('#ob-batch-project'),target.id);
    await until(()=>!button('Confirm move').disabled);
    if(mode==='changed')groups=[group,{...target,name:'Renamed target',revision:3}];
    button('Confirm move').click();await until(()=>!u.query('[role=dialog]')&&u.root.textContent.includes('Confirmed 0 / 2'));
    const called=mode==='changed'?0:1;assert.equal(calls.length,called);assert.match(u.root.textContent,new RegExp('Not requested '+(2-called)));
    if(called)assert.deepEqual(calls[0],[first.id,first.revision,first.name,target.id]);
    assert.doesNotMatch(u.root.innerHTML,/\/private\/(transport|readback)/);await delay(20);assert.equal(calls.length,called);
  });
});

test('Selection cap and duplicate project labels fail closed without any hidden bulk writes',async t=>{
  const targets=[{id:id(830),name:'Same destination',revision:1},{id:id(831),name:'same destination',revision:2}],profiles=Array.from({length:23},(_,i)=>archiveProfile({id:id(9000+i),name:'Window '+i,groupId:group.id}));
  let calls=0;
  const b={GetPreviewProfileSnapshot:async()=>atomicView(profiles,[group,...targets]),RenamePreviewProfile:async()=>{calls++;throw Error('unexpected')}};
  const u=setup(t,{section:'profiles',locale:'en',binding:b}),button=name=>u.buttons().find(x=>x.textContent.trim()===name),checkbox=i=>u.query('[aria-label="Select profile · Window '+i+'"]');
  await until(()=>checkbox(0));selectOption(u.query('[aria-label="/page"]'),'50');await until(()=>checkbox(22));
  assert(u.query('[aria-label="Select profiles on this page"]').disabled);
  for(let i=0;i<20;i++){checkbox(i).click();await until(()=>checkbox(i).checked)}
  assert(checkbox(20).disabled);assert(button('Move to project (20)'));assert.equal(calls,0);
  button('Move to project (20)').click();await until(()=>u.query('#ob-batch-project'));
  const select=u.query('#ob-batch-project');assert([...select.options].filter(option=>targets.some(target=>target.id===option.value)).every(option=>option.disabled));
  selectOption(select,targets[0].id);await delay(20);assert(button('Confirm move').disabled);assert.equal(calls,0);
  button('Cancel').click();await until(()=>!u.query('[role=dialog]'));selectOption(u.query('[aria-label="/page"]'),'10');await until(()=>!checkbox(20));assert.equal(calls,0);assert(!checkbox(0).checked);
});
