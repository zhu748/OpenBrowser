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
