// Production React entry and generated Wails wrappers with synthetic
// native-shaped replies. This intentionally does not call native filesystem,
// create a real profile, launch a browser or inspect any real source.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM,VirtualConsole} from 'jsdom';
import {fixturePlan,selected} from './fixture-data.mjs';
import {profileApplyLabels} from '../profileApplyLabels.ts';
import {groupApplyLabels} from '../groupApplyLabels.ts';
import {evaluateBuiltEntry} from '../../../tests/evaluate-built-entry.mjs';
const copy=profileApplyLabels('en'),groupCopy=groupApplyLabels('en');
const html=await fs.readFile('dist/index.html','utf8'),parsed=new JSDOM(html),asset=parsed.window.document.querySelector('script[type=module]')?.getAttribute('src');
assert(asset);const js=await fs.readFile(path.join('dist',asset),'utf8');parsed.window.close();
const plan=fixturePlan(2),source=plan.profiles[0],id='d'.repeat(32),group={id:'e'.repeat(32),name:'<b>New project</b>',revision:4};
const stable={kernel:'fingerprint-chromium',tag:'158.0.1.2',sha256:'f'.repeat(64),state:'verified',prereleaseKnown:true,prerelease:false};
const beta={...stable,tag:'159.0.1.2-beta.1',sha256:'8'.repeat(64),prerelease:true},unknown={...stable,tag:'160.0.1.2',sha256:'9'.repeat(64),prereleaseKnown:false};
const inventory=[stable,beta,unknown,{...stable,tag:'161.0.1.2',state:'corrupt'}, {...stable,kernel:'camoucat',tag:'v1.2.3'}, {...stable,tag:'latest'}];
const key=g=>g.kernel+':'+g.tag+':'+g.sha256;
const target=(generation=stable,acceptPrerelease=false)=>({name:'New <b>literal name</b>',groupId:group.id,groupRevision:4,kernel:generation.kernel,tag:generation.tag,sha256:generation.sha256,acceptPrerelease});
const review=(choice=target(),overrides={})=>({ticket:'native_ticket_1234567890',reviewSHA256:'c'.repeat(64),sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,sourceRow:source.sourceRow,legacyId:source.legacyId,sourceName:source.name,familyHint:source.familyHint,versionRequest:source.versionRequest,versionHint:source.versionHint,legacyGroupId:source.legacyGroupId,groupLink:source.groupLink,
  target:{...choice,groupName:group.name,family:'chromium',treeSHA256:'0'.repeat(64),prereleaseKnown:choice.tag!==unknown.tag,prerelease:choice.tag===beta.tag},...overrides});
const result=(extra={})=>({sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,sourceRow:source.sourceRow,targetProfileId:id,status:'created',previouslyImported:false,exactSource:true,durabilityUncertain:false,...extra});
const saved=(choice=target(),extra={})=>({id,name:choice.name,groupId:choice.groupId,family:'chromium',version:choice.tag,kernelDigest:choice.sha256,revision:1,archived:false,favorite:false,remark:'',openBlankPage:false,...extra});
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return{promise,resolve,reject}}
async function until(fn,label='Expected empty-profile migration state'){for(let i=0;i<200;i++){if(fn())return;await delay(10)}assert.fail(label)}
function fixture(overrides={},remove=[]){
  const calls=[],unexpected=()=>{throw Error('Unexpected fixture action')};
  const defaults={ListKernelVersions:async()=>[],GetPreviewProfileSnapshot:async()=>({consistency:'atomic',profiles:[],groups:[]}),SelectPreviewMigrationPlan:async()=>selected(plan),
    InspectPreviewMigrationProfile:async()=>({found:false}),ReviewPreviewMigrationProfile:async()=>({review:review()}),ApplyPreviewMigrationProfile:async()=>result(),CancelPreviewMigrationProfile:async()=>{},
    ListInstalledKernels:async()=>inventory,ListGroups:async()=>[group],ListProfiles:async()=>[],ListArchivedPreviewProfiles:async()=>[],
    StartPreviewProfile:unexpected,CreatePreviewProfile:unexpected,BeginKernelInstall:unexpected,SelectPreviewMigrationGroupStage:unexpected,ApplyPreviewMigrationGroupStage:unexpected,CancelPreviewMigrationGroupStage:async()=>{}};
  const binding=Object.fromEntries(Object.entries({...defaults,...overrides}).filter(([k])=>!remove.includes(k)).map(([k,fn])=>[k,(...args)=>{calls.push([k,...JSON.parse(JSON.stringify(args))]);return fn(...args)}]));
  return {binding,only:k=>calls.filter(c=>c[0]===k).map(c=>c.slice(1)),assertNoAlternate(){for(const k of ['StartPreviewProfile','CreatePreviewProfile','BeginKernelInstall','ApplyPreviewMigrationGroupStage'])assert.equal(calls.filter(c=>c[0]===k).length,0)}};
}
async function open(t,binding){
  const errors=[],console=new VirtualConsole();console.on('jsdomError',e=>errors.push(e));
  const dom=new JSDOM(html,{url:'https://fixture.invalid/',runScripts:'outside-only',pretendToBeVisual:true,virtualConsole:console}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  w.go={main:{App:binding}};evaluateBuiltEntry(w,js);
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),panel=()=>q('[aria-labelledby=ob-mi-profile-apply-title]'),groups=()=>q('[aria-labelledby=ob-mi-import-title]');
  t.after(()=>{w.close();assert.deepEqual(errors,[],'Unexpected production-entry DOM error')});
  const button=(label,scope=panel())=>scope&&[...scope.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
  const choose=(selector,value)=>{const el=q(selector);assert(el&&!el.disabled);el.value=value;el.dispatchEvent(new w.Event('change',{bubbles:true}))};
  const input=(selector,value)=>{const el=q(selector);assert(el&&!el.disabled);Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(el,value);el.dispatchEvent(new w.Event('input',{bubbles:true}))};
  const lock=async()=>{await until(()=>q('.ob-shell-menu-trigger')?.disabled&&q('.ob-migration')?.getAttribute('aria-busy')==='true');
    for(const selector of ['.ob-shell-menu-trigger','[data-shell-route=kernels]','[data-shell-route=profiles]','#ob-mi-confirm','.ob-migration form button[type=submit]']){assert(q(selector)?.disabled,selector);q(selector).click()}
    assert(button('Clear review result',q('.ob-migration'))?.disabled);assert(panel());
    assert(button(groupCopy.choose,groups())?.disabled||!button(groupCopy.choose,groups()));
  };
  const unlock=()=>until(()=>!q('.ob-shell-menu-trigger').disabled&&q('.ob-migration')?.getAttribute('aria-busy')==='false');
  const snapshot=async()=>{await until(()=>q('#ob-mi-confirm'));const select=q('.ob-migration form button[type=submit]');assert(select.disabled);q('#ob-mi-confirm').click();await until(()=>!select.disabled);select.click()};
  const sourceChoice=async()=>{await until(()=>q('#ob-mi-profile-row'));assert.deepEqual([...q('#ob-mi-profile-row').options].map(o=>o.value),['',source.sourceRow]);assert(button(copy.choose).disabled);choose('#ob-mi-profile-row',source.sourceRow);await until(()=>!button(copy.choose).disabled);button(copy.choose).click()};
  const map=async(gen=stable)=>{await until(()=>q('#ob-mi-profile-name'));assert(button(copy.recheck).disabled);assert.equal(q('#ob-mi-profile-name').value,'');assert.equal(q('#ob-mi-profile-family').value,'');assert(q('#ob-mi-profile-generation').disabled);
    input('#ob-mi-profile-name',target().name);choose('#ob-mi-profile-group',group.id);choose('#ob-mi-profile-family','chromium');await until(()=>!q('#ob-mi-profile-generation').disabled);
    assert.deepEqual([...q('#ob-mi-profile-generation').options].map(o=>o.value),['',key(stable),key(beta),key(unknown)]);choose('#ob-mi-profile-generation',key(gen));
    if(gen!==stable){await until(()=>q('#ob-mi-profile-prerelease'));assert(button(copy.recheck).disabled);q('#ob-mi-profile-prerelease').click()}
    await until(()=>!button(copy.recheck).disabled);
  };
  const consent=async()=>{await until(()=>q('#ob-mi-profile-consent'));assert(!q('#ob-mi-profile-consent').checked);assert(button(copy.apply).disabled);button(copy.apply).click();q('#ob-mi-profile-consent').click();await until(()=>!button(copy.apply).disabled)};
  await until(()=>q('.ob-shell-menu-trigger')&&q('#kernel-title'));q('.ob-shell-menu-trigger').click();
  await until(()=>q('[data-shell-route=migration]'));q('[data-shell-route=migration]').click();await until(()=>q('#ob-mi-title'));
  return {w,root,q,panel,groups,button,choose,input,lock,unlock,snapshot,sourceChoice,map,consent};
}

test('Actual built migration entry requires exact one-row source and hand-picked stable target, separate consent and independent default metadata readback',async t=>{
  const pendingReview=deferred(),pendingApply=deferred(),pendingRead=deferred();
  const f=fixture({ReviewPreviewMigrationProfile:()=>pendingReview.promise,ApplyPreviewMigrationProfile:()=>pendingApply.promise,ListProfiles:(()=>{let n=0;return()=>++n===1?Promise.resolve([]):pendingRead.promise})()}),u=await open(t,f.binding);
  assert(!u.panel());await u.snapshot();await until(()=>u.panel());assert.deepEqual(f.only('SelectPreviewMigrationPlan'),[[true]]);
  await u.sourceChoice();await u.map();assert.deepEqual(f.only('InspectPreviewMigrationProfile'),[[plan.sourceSHA256,plan.planSHA256,source.sourceRow,source.legacyId]]);assert.equal(f.only('ReviewPreviewMigrationProfile').length,0);assert.equal(f.only('ApplyPreviewMigrationProfile').length,0);
  const stage=u.button(copy.recheck);stage.click();stage.click();await u.lock();
  assert.deepEqual(f.only('ReviewPreviewMigrationProfile'),[[plan.sourceSHA256,plan.planSHA256,source.sourceRow,source.legacyId,target()]]);
  const r=review();r.rawPath='/private/snapshot';r.target.payload='private-browser-data';pendingReview.resolve({review:r});
  await until(()=>u.q('#ob-mi-profile-consent'));await u.unlock();
  assert.match(u.panel().textContent,/Literal label/);assert.match(u.panel().textContent,/New <b>literal name<\/b>/);assert.match(u.panel().textContent,/0{64}/);assert(!u.panel().querySelector('b'));
  assert.doesNotMatch(u.panel().innerHTML,/private\/snapshot|private-browser-data/);assert(u.button(groupCopy.choose,u.groups()).disabled);
  await u.consent();assert.equal(f.only('ApplyPreviewMigrationProfile').length,0);const apply=u.button(copy.apply);apply.click();apply.click();await u.lock();
  assert.deepEqual(f.only('ApplyPreviewMigrationProfile'),[[r.ticket,r.reviewSHA256,true]]);
  assert(!u.panel().textContent.includes(copy.created));pendingApply.resolve(result());await until(()=>f.only('ListProfiles').length===2);await u.lock();
  assert(!u.panel().textContent.includes(copy.created));pendingRead.resolve([saved()]);await until(()=>u.panel().textContent.includes(copy.created));await u.unlock();
  assert.equal(f.only('ApplyPreviewMigrationProfile').length,1);assert.equal(f.only('CancelPreviewMigrationProfile').length,0);assert(!u.button(groupCopy.choose,u.groups()).disabled);f.assertNoAlternate();
});

test('Prerelease and unknown channel require explicit acceptance per chosen generation; cancel consumes only exact ticket without creation',async t=>{
  const f=fixture({ReviewPreviewMigrationProfile:async(_a,_b,_c,_d,choice)=>({review:review(choice)})}),u=await open(t,f.binding);
  await u.snapshot();await u.sourceChoice();await u.map(beta);
  u.choose('#ob-mi-profile-generation',key(unknown));await until(()=>!u.q('#ob-mi-profile-prerelease').checked);
  assert(u.button(copy.recheck).disabled);u.q('#ob-mi-profile-prerelease').click();await until(()=>!u.button(copy.recheck).disabled);
  u.button(copy.recheck).click();await u.consent();u.button(copy.cancel).click();await until(()=>u.panel().textContent.includes(copy.cancelled));
  assert.deepEqual(f.only('ReviewPreviewMigrationProfile'),[[plan.sourceSHA256,plan.planSHA256,source.sourceRow,source.legacyId,target(unknown,true)]]);
  assert.deepEqual(f.only('CancelPreviewMigrationProfile'),[[review().ticket]]);assert.equal(f.only('ApplyPreviewMigrationProfile').length,0);f.assertNoAlternate();
  u.button(copy.newReview).click();await until(()=>u.q('#ob-mi-profile-row'));assert.equal(u.q('#ob-mi-profile-row').value,'');
});

test('Malformed exact review, native conflict, ambiguous transport/readback, and durability uncertainty never retry or become normal success',async t=>{
  for(const mode of ['wrongReview','conflict','transport','wrongReceipt','wrongReadback','durability'])await t.test(mode,async st=>{
    const f=fixture({ReviewPreviewMigrationProfile:async()=>({review:mode==='wrongReview'?review(target(),{legacyId:'wrong-record'}):review()}),
      ApplyPreviewMigrationProfile:async()=>{if(mode==='conflict')throw 'reviewed profile selection expired or changed; review the exact source again';if(mode==='transport')throw Error('/private/metadata');return result(mode==='wrongReceipt'?{sourceRow:'2'}:mode==='durability'?{durabilityUncertain:true}:{})},
      ListProfiles:(()=>{let n=0;return async()=>++n===1?[]:[saved(target(),mode==='wrongReadback'?{favorite:true}:{})]})()});
    const u=await open(st,f.binding);await u.snapshot();await u.sourceChoice();await u.map();u.button(copy.recheck).click();
    if(mode==='wrongReview'){await until(()=>u.panel().textContent.includes(copy.sourceFailed));assert.equal(f.only('ApplyPreviewMigrationProfile').length,0)}
    else {await u.consent();u.button(copy.apply).click();const expected=mode==='conflict'?copy.conflict:mode==='durability'?copy.durability:copy.uncertain;
      await until(()=>[...u.panel().querySelectorAll('[role=alert]')].some(el=>el.textContent.includes(expected)));
      assert.equal(f.only('ApplyPreviewMigrationProfile').length,1);
      if(mode!=='durability')assert(!u.panel().textContent.includes(copy.created));
    }
    assert.doesNotMatch(u.panel().innerHTML,/private\/metadata/);await delay(25);assert.equal(f.only('ReviewPreviewMigrationProfile').length,1);f.assertNoAlternate();
  });
});

test('Historical dedup receipt never grants a new apply and requires independent active/archive partition reconciliation',async t=>{
  for(const mode of ['active','archived','missing','mismatch'])await t.test(mode,async st=>{
    const old=result({status:mode==='active'?'present_unchanged':mode==='archived'?'archived':'missing',previouslyImported:true,exactSource:false,sourceSHA256:'1'.repeat(64),planSHA256:'2'.repeat(64),sourceRow:'42'});
    const f=fixture({InspectPreviewMigrationProfile:async()=>({found:true,previous:old}),ListInstalledKernels:async()=>{throw Error('Must not read installed inventory for prior mapping')},ListProfiles:async()=>mode==='active'||mode==='mismatch'?[saved()]:[],ListArchivedPreviewProfiles:async()=>mode==='archived'?[saved(target(),{archived:true})]:[]});
    const u=await open(st,f.binding);await u.snapshot();const installedBefore=f.only('ListInstalledKernels').length;await u.sourceChoice();
    await until(()=>u.panel().textContent.includes(mode==='mismatch'?copy.uncertain:copy.already));assert(!u.button(copy.apply));assert.equal(f.only('ApplyPreviewMigrationProfile').length,0);
    assert.equal(f.only('ListProfiles').length,2);assert.equal(f.only('ListArchivedPreviewProfiles').length,1);assert.equal(f.only('ListInstalledKernels').length,installedBefore);assert.equal(f.only('ReviewPreviewMigrationProfile').length,0);assert.equal(f.only('CancelPreviewMigrationProfile').length,0);
    if(mode!=='mismatch')assert(u.panel().textContent.includes(copy.differentSource));f.assertNoAlternate();
  });
});

test('A group review ticket blocks sibling profile action; an older incomplete bridge remains read-only for profiles',async t=>{
  const groupRow={id:'a'.repeat(32),sourceRow:plan.groups[0].sourceRow,legacyId:plan.groups[0].legacyId,name:plan.groups[0].name};
  const stage={cancelled:false,review:{ticket:'group_ticket_1234567890',sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,manifestSHA256:'a'.repeat(64),groupCount:1,groups:[groupRow]}};
  const f=fixture({SelectPreviewMigrationGroupStage:async()=>stage}),u=await open(t,f.binding);await u.snapshot();await until(()=>u.panel()&&u.groups());
  u.button(groupCopy.choose,u.groups()).click();await until(()=>u.button(groupCopy.apply,u.groups()));assert(u.q('#ob-mi-profile-row').disabled);assert(u.button(copy.choose).disabled);
  u.button(groupCopy.cancel,u.groups()).click();await until(()=>!u.q('#ob-mi-profile-row').disabled);assert.equal(f.only('ReviewPreviewMigrationProfile').length,0);
  const legacy=fixture({},['ListArchivedPreviewProfiles']),v=await open(t,legacy.binding);await v.snapshot();await until(()=>v.groups());assert(!v.panel());assert.equal(legacy.only('ReviewPreviewMigrationProfile').length,0);
});

test('History lookup with contradictory durability or fabricated ticket fails closed; no matching history and no install keeps target disabled',async t=>{
  for(const mode of ['malformed','noKernel','priorRace','alreadyPresent'])await t.test(mode,async st=>{
    const prior=result({previouslyImported:true,status:'present_unchanged'});
    const f=fixture({
      InspectPreviewMigrationProfile:async()=>mode==='malformed'?{found:true,previous:{...prior,durabilityUncertain:true}}:{found:false},
      ListInstalledKernels:async()=>mode==='noKernel'?[]:inventory,
      ReviewPreviewMigrationProfile:async()=>mode==='priorRace'?{previous:prior}:{review:review()},
      ListProfiles:async()=>mode==='priorRace'||mode==='alreadyPresent'?[saved()]:[]
    });
    const u=await open(st,f.binding);await u.snapshot();await u.sourceChoice();
    if(mode==='malformed'){await until(()=>u.panel().textContent.includes(copy.sourceFailed));assert(!u.q('#ob-mi-profile-name'));assert.equal(f.only('ReviewPreviewMigrationProfile').length,0);}
    if(mode==='noKernel'){await until(()=>u.panel().textContent.includes(copy.noKernels));assert(u.button(copy.recheck).disabled);assert.equal(f.only('ReviewPreviewMigrationProfile').length,0);}
    if(mode==='priorRace'){await u.map();u.button(copy.recheck).click();await until(()=>u.panel().textContent.includes(copy.already));assert(!u.button(copy.apply));}
    if(mode==='alreadyPresent'){await u.map();u.button(copy.recheck).click();await u.consent();u.button(copy.apply).click();await until(()=>u.panel().textContent.includes(copy.uncertain));}
    assert.equal(f.only('ApplyPreviewMigrationProfile').length,mode==='alreadyPresent'?1:0);
    assert.equal(f.only('CancelPreviewMigrationProfile').length,0);f.assertNoAlternate();
  });
});
