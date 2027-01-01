import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseMigrationSelection} from '../model.ts';
import {readStage,readApply,verifyReadback,supportsGroupApply} from '../groupApply.ts';
import {fixturePlan,selected} from './fixture-data.mjs';

const id=n=>n.toString(16).padStart(32,'0');
const digest=n=>n.toString(16).repeat(64);
const invalid={message:'Unconfirmed group metadata result'};
function planFixture(){
  const raw=fixturePlan(3);raw.groups[0].name='<b>Literal local name</b>';
  return parseMigrationSelection(selected(raw)).plan;
}
function stageFixture(plan=planFixture()){
  return {cancelled:false,review:{ticket:'review_ticket_1234567890',sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,manifestSHA256:digest(12),groupCount:2,
    groups:[{...plan.groups[1],id:id(1001)},{...plan.groups[0],id:id(1002)}]}};
}
function receiptFixture(stage,previouslyApplied=false){
  return {sourceSHA256:stage.sourceSHA256,planSHA256:stage.planSHA256,manifestSHA256:stage.manifestSHA256,groupCount:stage.groupCount,previouslyApplied,durabilityUncertain:false,created:previouslyApplied?0:stage.groupCount,
    groups:stage.groups.map(row=>({id:row.id,status:previouslyApplied?'present_unchanged':'created'}))};
}
const readbackFixture=stage=>[...stage.groups.map(({id,name})=>({id,name,revision:1})),{id:id(999),name:'Existing unrelated group',revision:17}];

test('Group staging capability requires all exact methods; cancelled stages and valid candidate subsets stay read-only until explicit apply',()=>{
  const plan=planFixture(),raw=stageFixture(plan);raw.review.sourcePath='/private/snapshot';raw.review.groups[0].password='private secret';
  const review=readStage(raw,plan);
  assert.deepEqual(review,{ticket:raw.review.ticket,sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,manifestSHA256:raw.review.manifestSHA256,groupCount:2,
    groups:[{id:id(1001),sourceRow:'2',legacyId:'group_2',name:'Group 2'},{id:id(1002),sourceRow:'1',legacyId:'group_1',name:'<b>Literal local name</b>'}]});
  assert.doesNotMatch(JSON.stringify(review),/private\/snapshot|private secret|payload|disposition|issues/);
  assert.equal(readStage({cancelled:true},plan),null);
  assert.equal(readStage({cancelled:true,review:null},plan),null);
  const full={SelectPreviewMigrationGroupStage:async()=>{},ApplyPreviewMigrationGroupStage:async()=>{},ListGroups:async()=>{}};
  assert.equal(supportsGroupApply(full),true);
  for(const name of Object.keys(full)){const broken={...full};delete broken[name];assert.equal(supportsGroupApply(broken),false);broken[name]=true;assert.equal(supportsGroupApply(broken),false)}
  assert.equal(supportsGroupApply(undefined),false);
});

test('Stage parser rejects contradictory cancellation, invalid digests/ticket/counts, duplicate IDs, blocked rows or changed review names',()=>{
  const plan=planFixture();
  for(const raw of [null,{},[],{cancelled:'true'},{cancelled:false},{cancelled:true,review:stageFixture(plan).review}])assert.throws(()=>readStage(raw,plan),invalid);
  const changes=[
    r=>r.ticket='short', r=>r.ticket='/private/path/file_name',r=>r.ticket='x'.repeat(129),
    r=>r.manifestSHA256='C'.repeat(64),r=>r.manifestSHA256='malformed',r=>r.sourceSHA256=digest(2),r=>r.planSHA256=digest(3),
    r=>r.groupCount=1,r=>r.groupCount='2',r=>{r.groups=[];r.groupCount=0},r=>r.groups=null,
    r=>r.groups[0].id='../../private',r=>r.groups[0].id='F'.repeat(32),r=>r.groups[0].id=r.groups[1].id,
    r=>{r.groups[0]={...r.groups[1],id:id(1001)}},
    r=>r.groups[0].sourceRow='99',r=>r.groups[0].legacyId='different_legacy_id',r=>r.groups[0].name='Changed name',
    r=>{r.groups=new Array(2)}
  ];
  for(const mutate of changes){const wire=stageFixture(plan);mutate(wire.review);assert.throws(()=>readStage(wire,plan),invalid,mutate.toString())}
  const wire=stageFixture(plan),blocked={...plan,groups:plan.groups.map((g,i)=>i===1?{...g,disposition:'blocked',issues:['invalid_or_unavailable_name']}:g)};
  assert.throws(()=>readStage(wire,blocked),invalid);
  for(const changed of [{payload:'opaque_obs1'},{issues:['invalid_or_unavailable_name']},{name:undefined},{legacyId:undefined}]){
    const candidate={...plan,groups:plan.groups.map((g,i)=>i===1?{...g,...changed}:g)};
    assert.throws(()=>readStage(wire,candidate),invalid);
  }
});

test('Apply receipt requires all exact group identities, source/plan/manifest digests and correct status for first apply or prior use',()=>{
  const review=readStage(stageFixture(),planFixture()),fresh=receiptFixture(review);
  fresh.debug='/private/group/database';fresh.groups[0].extra='credential';
  assert.deepEqual(readApply(fresh,review),{previouslyApplied:false,durabilityUncertain:false,created:2,groups:[{id:id(1001),status:'created'},{id:id(1002),status:'created'}]});
  const old=receiptFixture(review,true);old.groups[0].status='modified';old.groups[1].status='missing';
  assert.deepEqual(readApply(old,review),{previouslyApplied:true,durabilityUncertain:false,created:0,groups:[{id:id(1001),status:'modified'},{id:id(1002),status:'missing'}]});
  assert.equal(readApply({...fresh,durabilityUncertain:true},review).durabilityUncertain,true);
  for(const mutate of [
    r=>r.sourceSHA256=digest(8),r=>r.planSHA256=digest(8),r=>r.manifestSHA256=digest(8),r=>r.groupCount=1,r=>r.groupCount='2',
    r=>delete r.previouslyApplied,r=>r.previouslyApplied='false',r=>r.durabilityUncertain=0,
    r=>r.created=1,r=>r.created='2',r=>r.previouslyApplied=true,
    r=>r.groups=null,r=>r.groups.pop(),r=>r.groups[0].id=id(1999),r=>r.groups[0].id=r.groups[1].id,r=>r.groups[0].status='missing',
    r=>{r.groups=new Array(2)}
  ]){const wire=receiptFixture(review);mutate(wire);assert.throws(()=>readApply(wire,review),invalid,mutate.toString())}
  for(const value of ['created','invented_status',null]){const wire=receiptFixture(review,true);wire.groups[0].status=value;assert.throws(()=>readApply(wire,review),invalid)}
});

test('Final readback proves exact fresh or previously applied states without restoring absent or altered records',()=>{
  const review=readStage(stageFixture(),planFixture()),fresh=readApply(receiptFixture(review),review),rows=readbackFixture(review);
  assert.doesNotThrow(()=>verifyReadback(rows.slice().reverse(),review,fresh));
  for(const mutate of [
    a=>a.shift(),a=>a[0].name='wrong name',a=>a[0].revision=2,a=>a[0].revision=0,a=>a[0].revision=1.5,
    a=>a[0].id='bad',a=>a[0].name=null,a=>a.push({...a[0]}),a=>a[2].id=a[0].id,a=>a[2].revision=Number.MAX_SAFE_INTEGER+1
  ]){const changed=readbackFixture(review);mutate(changed);assert.throws(()=>verifyReadback(changed,review,fresh),invalid,mutate.toString())}
  for(const raw of [null,{},new Array(1)])assert.throws(()=>verifyReadback(raw,review,fresh),invalid);
  const old=receiptFixture(review,true);old.groups[0].status='modified';old.groups[1].status='missing';
  const receipt=readApply(old,review),modified=[{id:id(1001),name:'Current user name',revision:4},{id:id(999),name:'Unrelated',revision:1}];
  assert.doesNotThrow(()=>verifyReadback(modified,review,receipt));
  assert.throws(()=>verifyReadback(rows,review,receipt),invalid);
  assert.throws(()=>verifyReadback([...modified,{id:id(1002),name:review.groups[1].name,revision:1}],review,receipt),invalid);
  assert.throws(()=>verifyReadback([{id:id(1001),name:review.groups[0].name,revision:1}],review,receipt),invalid);
  // An unchanged prior record still needs the exact initial name/revision.
  const unchanged=readApply(receiptFixture(review,true),review);
  assert.doesNotThrow(()=>verifyReadback(rows,review,unchanged));
  assert.throws(()=>verifyReadback([{...rows[0],revision:2},...rows.slice(1)],review,unchanged),invalid);
});
