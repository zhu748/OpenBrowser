// Exercises the built production entry and generated Wails wrappers with
// synthetic native-shaped results. No picker, filesystem, credentials, local
// browser data or native application is touched by this DOM test.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM,VirtualConsole} from 'jsdom';
import {fixturePlan,selected} from './fixture-data.mjs';
import {groupApplyLabels} from '../groupApplyLabels.ts';
import {evaluateBuiltEntry} from '../../../tests/evaluate-built-entry.mjs';

const copy=groupApplyLabels('en');
const html=await fs.readFile('dist/index.html','utf8');
const parsed=new JSDOM(html),asset=parsed.window.document.querySelector('script[type=module]')?.getAttribute('src');
assert(asset);const js=await fs.readFile(path.join('dist',asset),'utf8');parsed.window.close();
const id=n=>n.toString(16).padStart(32,'0');
function planFixture(n=3){const plan=fixturePlan(n);if(n)plan.groups[0].name='<b>Literal group name</b>';return plan}
function stageFixture(plan,count=Math.min(2,plan.groups.length),extra={}){
  return {cancelled:false,review:{ticket:'review_ticket_1234567890',sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,manifestSHA256:'c'.repeat(64),groupCount:count,
    groups:plan.groups.slice(0,count).map((g,i)=>({id:id(501+i),sourceRow:g.sourceRow,legacyId:g.legacyId,name:g.name})),...extra}};
}
function receiptFixture(review,extra={}){
  return {sourceSHA256:review.sourceSHA256,planSHA256:review.planSHA256,manifestSHA256:review.manifestSHA256,groupCount:review.groupCount,previouslyApplied:false,durabilityUncertain:false,created:review.groupCount,
    groups:review.groups.map(g=>({id:g.id,status:'created'})),...extra};
}
const readbackFixture=review=>review.groups.map(({id,name})=>({id,name,revision:1}));
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}}
async function until(pred,label='Expected group import UI state'){
  for(let i=0;i<200;i++){if(pred())return;await delay(10)}
  assert.fail(label);
}
function fixture(overrides={},remove=[]){
  const calls=[],unexpected=()=>{throw Error('Unexpected fixture native request')};
  const defaults={ListKernelVersions:async()=>[],GetPreviewProfileSnapshot:async()=>({consistency:'atomic',profiles:[],groups:[]}),
    SelectPreviewMigrationPlan:unexpected,SelectPreviewMigrationGroupStage:unexpected,ApplyPreviewMigrationGroupStage:unexpected,
    CancelPreviewMigrationGroupStage:async()=>{},ListGroups:async()=>[]};
  const binding=Object.fromEntries(Object.entries({...defaults,...overrides}).filter(([name])=>!remove.includes(name)).map(([name,fn])=>[
    name,(...args)=>{calls.push([name,...args]);return fn(...args)}
  ]));
  return {binding,calls,only:name=>calls.filter(row=>row[0]===name).map(row=>row.slice(1))};
}
async function open(t,binding){
  const errors=[],console=new VirtualConsole();console.on('jsdomError',e=>errors.push(e));
  const dom=new JSDOM(html,{url:'https://fixture.invalid/',runScripts:'outside-only',pretendToBeVisual:true,virtualConsole:console}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
  Object.defineProperty(w.navigator,'language',{value:'en-US'});
  if(binding)w.go={main:{App:binding}};
  evaluateBuiltEntry(w,js);
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),panel=()=>q('[aria-labelledby="ob-mi-import-title"]');
  t.after(()=>{w.close();assert.deepEqual(errors,[],'Unexpected production-entry DOM exceptions')});
  const button=(name,scope=panel())=>scope&&[...scope.querySelectorAll('button')].find(b=>b.textContent.trim()===name);
  const top=name=>button(name,q('.ob-migration'));
  const lock=async()=>{
    await until(()=>q('.ob-shell-menu-trigger')?.disabled&&q('.ob-migration')?.getAttribute('aria-busy')==='true','Workspace navigation was not locked');
    for(const selector of ['.ob-shell-menu-trigger','[data-shell-route=kernels]','[data-shell-route=profiles]','[data-shell-route=groups]','[data-stat=profiles]','#ob-mi-confirm','.ob-migration form button[type=submit]']){
      const element=q(selector);assert(element?.disabled,selector+' must remain disabled during native request');element.click();
    }
    const clear=top('Clear review result');if(clear){assert(clear.disabled);clear.click()}
    assert(q('.ob-migration')&&!q('.ob-migration').closest('[hidden]'));
  };
  const unlocked=()=>until(()=>q('.ob-shell-menu-trigger')&&!q('.ob-shell-menu-trigger').disabled&&q('.ob-migration')?.getAttribute('aria-busy')==='false','Migration navigation lock was not released');
  const chooseSnapshot=async()=>{
    await until(()=>q('#ob-mi-confirm'));const checkbox=q('#ob-mi-confirm'),submit=q('.ob-migration form button[type=submit]');
    assert(!checkbox.checked);assert(submit.disabled);submit.click();checkbox.click();await until(()=>!submit.disabled);submit.click();
  };
  const chooseStage=async()=>{await until(()=>button(copy.choose)&&!button(copy.choose).disabled);button(copy.choose).click()};
  const approve=async()=>{const checkbox=panel().querySelector('input[type=checkbox]'),submit=button(copy.apply);assert(checkbox&&!checkbox.checked);assert(submit.disabled);submit.click();checkbox.click();await until(()=>!button(copy.apply).disabled)};
  await until(()=>q('.ob-shell-menu-trigger')&&q('#kernel-title'));
  q('.ob-shell-menu-trigger').click();await until(()=>q('[data-shell-route=migration]'));q('[data-shell-route=migration]').click();
  await until(()=>q('#ob-mi-title'));
  return {w,root,q,panel,button,top,lock,unlocked,chooseSnapshot,chooseStage,approve};
}

test('Built entry requires read-only snapshot first, exact reviewed subset and separate affirmative consent; keeps lock through native receipt and authoritative readback',async t=>{
  const plan=planFixture(),stage=stageFixture(plan),selection=deferred(),apply=deferred(),readback=deferred();
  stage.review.groups[0].privateValue='/private/ignored-stage-field';stage.review.sourcePath='/private/selection';
  const f=fixture({SelectPreviewMigrationPlan:async()=>selected(plan),SelectPreviewMigrationGroupStage:()=>selection.promise,ApplyPreviewMigrationGroupStage:()=>apply.promise,ListGroups:()=>readback.promise});
  const u=await open(t,f.binding);assert(!u.panel());assert.equal(f.only('SelectPreviewMigrationGroupStage').length,0);
  await u.chooseSnapshot();await until(()=>u.panel());assert.deepEqual(f.only('SelectPreviewMigrationPlan'),[[true]]);
  assert.match(u.root.textContent,/Snapshot review is read-only/);assert.match(u.root.textContent,/The plan itself cannot be applied/);
  assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
  const choose=u.button(copy.choose);choose.click();choose.click();await u.lock();
  assert.deepEqual(f.only('SelectPreviewMigrationGroupStage'),[[plan.sourceSHA256,plan.planSHA256]]);
  assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
  selection.resolve(stage);await until(()=>u.button(copy.apply));await u.unlocked();
  assert.equal(u.panel().querySelectorAll('tbody tr').length,2);assert.match(u.panel().textContent,/Literal group name/);
  assert.equal(u.panel().querySelector('tbody b'),null,'literal group name must not become HTML');
  assert.match(u.panel().textContent,/c{64}/);assert.doesNotMatch(u.panel().innerHTML,/private\/selection|private\/ignored-stage-field/);
  await u.approve();assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
  const submit=u.button(copy.apply);submit.click();submit.click();await u.lock();
  assert.deepEqual(f.only('ApplyPreviewMigrationGroupStage'),[[stage.review.ticket,stage.review.manifestSHA256,true]]);
  assert.equal(f.only('ListGroups').length,0);assert(!u.panel().textContent.includes(copy.added));
  apply.resolve(receiptFixture(stage.review));await until(()=>f.only('ListGroups').length===1);await u.lock();
  assert(!u.panel().textContent.includes(copy.added));
  readback.resolve([...readbackFixture(stage.review),{id:id(900),name:'Pre-existing group',revision:4}]);
  await until(()=>u.panel().textContent.includes(copy.added+': 2'));await u.unlocked();
  assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,1);assert.equal(f.only('ListGroups').length,1);assert.equal(f.only('CancelPreviewMigrationGroupStage').length,0);
  await delay(30);assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,1);
});

test('Valid 21-name review cannot be consented to until every review page was visited; discard revokes exact ticket and does not apply',async t=>{
  const plan=planFixture(21),stage=stageFixture(plan,21),f=fixture({SelectPreviewMigrationPlan:async()=>selected(plan),SelectPreviewMigrationGroupStage:async()=>stage});
  const u=await open(t,f.binding);await u.chooseSnapshot();await u.chooseStage();await until(()=>u.button(copy.apply));
  assert.equal(u.panel().querySelectorAll('tbody tr').length,20);assert(u.panel().querySelector('input[type=checkbox]').disabled);assert(u.button(copy.apply).disabled);
  u.panel().querySelector('input[type=checkbox]').click();u.button(copy.apply).click();assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
  u.button('Next').click();await until(()=>u.panel().querySelectorAll('tbody tr').length===1);
  assert.match(u.panel().querySelector('tbody').textContent,/Group 21/);
  assert(!u.panel().querySelector('input[type=checkbox]').disabled);
  await u.approve();assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
  u.button(copy.cancel).click();await until(()=>u.button(copy.choose));
  assert.deepEqual(f.only('CancelPreviewMigrationGroupStage'),[[stage.review.ticket]]);assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
  await u.chooseStage();await until(()=>u.button(copy.apply));
  assert(u.panel().querySelector('input[type=checkbox]').disabled);assert(!u.panel().querySelector('input[type=checkbox]').checked);
  assert(u.button(copy.apply).disabled,'discarded consent and page visits cannot carry over');
});

test('Native stage chooser cancellation, invalid receipt and transport failure never make an apply action or silently replay selection',async t=>{
  const plan=planFixture(),stage=stageFixture(plan);let n=0;
  const f=fixture({SelectPreviewMigrationPlan:async()=>selected(plan),SelectPreviewMigrationGroupStage:async()=>{n++;if(n===1)return {cancelled:true};if(n===2)return {...stage,review:{...stage.review,planSHA256:'d'.repeat(64)}};throw Error('/private/snapshot-picker diagnostic')}});
  const u=await open(t,f.binding);await u.chooseSnapshot();await u.chooseStage();await until(()=>n===1&&u.button(copy.choose));
  assert(!u.button(copy.apply));assert(!u.panel().querySelector('input[type=checkbox]'));assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
  await u.chooseStage();await until(()=>u.panel().querySelector('[role=alert]')?.textContent===copy.failed);
  assert.equal(n,2);assert(!u.button(copy.apply));assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
  await u.chooseStage();await until(()=>n===3&&u.panel().querySelector('[role=alert]')?.textContent===copy.failed);
  assert.doesNotMatch(u.panel().innerHTML,/private\/snapshot-picker/);assert(!u.button(copy.apply));
  await delay(30);assert.equal(n,3);assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);assert.equal(f.only('ListGroups').length,0);
});

test('Stale ticket, interrupted write, malformed apply response and mismatched or unavailable readback never claim success or retry automatically',async t=>{
  for(const mode of ['expired','transport','wrongDigest','wrongStatus','readbackChanged','readbackMissing','readbackFailure'])await t.test(mode,async st=>{
    const plan=planFixture(),stage=stageFixture(plan);
    const f=fixture({SelectPreviewMigrationPlan:async()=>selected(plan),SelectPreviewMigrationGroupStage:async()=>stage,
      ApplyPreviewMigrationGroupStage:async()=>{
        if(mode==='expired')throw Error('reviewed group selection expired or changed; perform native review again');
        if(mode==='transport')throw Error('/private/native transport failure');
        if(mode==='wrongDigest')return receiptFixture(stage.review,{manifestSHA256:'d'.repeat(64)});
        if(mode==='wrongStatus')return receiptFixture(stage.review,{groups:[{id:stage.review.groups[0].id,status:'created'},{id:stage.review.groups[1].id,status:'missing'}]});
        return receiptFixture(stage.review);
      },ListGroups:async()=>{
        if(mode==='readbackFailure')throw Error('/private/metadata readback');
        if(mode==='readbackMissing')return [readbackFixture(stage.review)[0]];
        if(mode==='readbackChanged')return readbackFixture(stage.review).map((g,i)=>i===0?{...g,revision:2}:g);
        throw Error('Unexpected readback');
      }});
    const u=await open(st,f.binding);await u.chooseSnapshot();await u.chooseStage();await until(()=>u.button(copy.apply));await u.approve();u.button(copy.apply).click();
    await until(()=>u.panel().querySelector('[role=alert]')?.textContent===copy.uncertain);await u.unlocked();
    assert(!u.panel().textContent.includes(copy.added));assert(!u.panel().textContent.includes(copy.old));assert(!u.button(copy.apply));
    assert.doesNotMatch(u.panel().innerHTML,/private\/native|private\/metadata/);
    assert.deepEqual(f.only('ApplyPreviewMigrationGroupStage'),[[stage.review.ticket,stage.review.manifestSHA256,true]]);
    assert.equal(f.only('ListGroups').length,mode.startsWith('readback')?1:0);
    await delay(30);assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,1);assert.equal(f.only('SelectPreviewMigrationGroupStage').length,1);
  });
});

test('Previously applied receipt reports missing and modified outcomes without claiming groups were restored; durability warning is never ordinary success status',async t=>{
  for(const mode of ['previouslyApplied','durability'])await t.test(mode,async st=>{
    const plan=planFixture(),stage=stageFixture(plan),previous=mode==='previouslyApplied';
    const f=fixture({SelectPreviewMigrationPlan:async()=>selected(plan),SelectPreviewMigrationGroupStage:async()=>stage,
      ApplyPreviewMigrationGroupStage:async()=>receiptFixture(stage.review,previous
        ?{previouslyApplied:true,created:0,groups:[{id:stage.review.groups[0].id,status:'modified'},{id:stage.review.groups[1].id,status:'missing'}]}
        :{durabilityUncertain:true}),
      ListGroups:async()=>previous?[{id:stage.review.groups[0].id,name:'User modified name',revision:3}]:readbackFixture(stage.review)});
    const u=await open(st,f.binding);await u.chooseSnapshot();await u.chooseStage();await until(()=>u.button(copy.apply));await u.approve();u.button(copy.apply).click();
    if(previous){
      await until(()=>u.panel().querySelector('[role=status]')?.textContent.includes(copy.old));
      assert(!u.panel().textContent.includes(copy.added));const counts=[...u.panel().querySelectorAll('[role=status] dl div')].map(row=>[row.querySelector('dt').textContent,row.querySelector('dd').textContent]);
      assert.deepEqual(counts,[[copy.unchanged,'0'],[copy.modified,'1'],[copy.missing,'1']]);
    }else{
      await until(()=>u.panel().querySelector('[role=alert]')?.textContent.includes(copy.durability));assert(![...u.panel().querySelectorAll('[role=status]')].some(el=>el.textContent.includes(copy.added)));
    }
    await u.unlocked();assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,1);assert.equal(f.only('ListGroups').length,1);
  });
});

test('Replacing or clearing a reviewed snapshot discards its old stage; the next picker gets only fresh snapshot digests',async t=>{
  const oldPlan=planFixture(),nextPlan={...planFixture(),sourceSHA256:'d'.repeat(64),planSHA256:'e'.repeat(64)},oldStage=stageFixture(oldPlan),nextStage=stageFixture(nextPlan,2,{ticket:'review_ticket_abcdefghijk',manifestSHA256:'f'.repeat(64)});let choices=0;
  const f=fixture({SelectPreviewMigrationPlan:async()=>selected(++choices===1?oldPlan:nextPlan),SelectPreviewMigrationGroupStage:async source=>source===oldPlan.sourceSHA256?oldStage:nextStage});
  const u=await open(t,f.binding);await u.chooseSnapshot();await u.chooseStage();await until(()=>u.button(copy.apply));await u.approve();
  u.top('Clear review result').click();await until(()=>!u.panel());assert.deepEqual(f.only('CancelPreviewMigrationGroupStage'),[[oldStage.review.ticket]]);
  assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
  await u.chooseSnapshot();await u.chooseStage();await until(()=>u.button(copy.apply));
  assert.deepEqual(f.only('SelectPreviewMigrationGroupStage'),[[oldPlan.sourceSHA256,oldPlan.planSHA256],[nextPlan.sourceSHA256,nextPlan.planSHA256]]);
  assert(u.button(copy.apply).disabled);assert(!u.panel().querySelector('input[type=checkbox]').checked);
  assert.match(u.panel().textContent,/f{64}/);assert.doesNotMatch(u.panel().textContent,/c{64}/);
  assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
});

test('Old hosts with a partial group-stage bridge, or valid snapshots with no eligible candidates, remain read-only',async t=>{
  for(const missing of ['SelectPreviewMigrationGroupStage','ApplyPreviewMigrationGroupStage','ListGroups','zeroCandidates'])await t.test(missing,async st=>{
    const plan=planFixture(missing==='zeroCandidates'?0:3),f=fixture({SelectPreviewMigrationPlan:async()=>selected(plan)},missing==='zeroCandidates'?[]:[missing]);
    const u=await open(st,f.binding);assert(!u.panel());await u.chooseSnapshot();await until(()=>u.q('.ob-mi-result'));await u.unlocked();
    assert(!u.panel());assert(!u.top(copy.choose));assert(!u.top(copy.apply));assert.equal(f.only('SelectPreviewMigrationGroupStage').length,0);assert.equal(f.only('ApplyPreviewMigrationGroupStage').length,0);
    if(missing!=='zeroCandidates')assert.match(u.root.textContent,/Application unavailable/);
  });
});
