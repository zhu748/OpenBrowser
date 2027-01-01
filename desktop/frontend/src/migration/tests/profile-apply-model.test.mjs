import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {fixturePlan} from './fixture-data.mjs';
async function load(name){
  const entry=fileURLToPath(new URL('../'+name+'.ts',import.meta.url));
  const output=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry,formats:['es']},rollupOptions:{output:{inlineDynamicImports:true}}}});
  const code=(Array.isArray(output)?output[0]:output).output.find(item=>item.type==='chunk').code;
  return import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
}
const {eligibleSources,parseTargetInventory,makeTarget,readProfileInspection,readProfileReview,readReceipt,verifyCreated,verifyPrevious,supportsProfileApply}=await load('profileApply');
const plan=fixturePlan(2),source=eligibleSources(plan)[0],id='d'.repeat(32),group={id:'e'.repeat(32),name:'<b>Local project</b>',revision:4};
const kernel=(tag='158.0.1.2',state='verified',extra={})=>({kernel:'fingerprint-chromium',tag,sha256:'f'.repeat(64),state,prereleaseKnown:true,prerelease:false,...extra});
const gen=parseTargetInventory([group],[kernel()],source).generations[0],target=makeTarget(source,'New name',group,gen,false);
function reviewWire(overrides={}){return {ticket:'reviewed_ticket_1234567890',reviewSHA256:'c'.repeat(64),sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,sourceRow:source.sourceRow,legacyId:source.legacyId,sourceName:source.name,familyHint:source.familyHint,legacyGroupId:source.legacyGroupId,groupLink:source.groupLink,versionRequest:source.versionRequest,versionHint:source.versionHint,target:{...target,groupName:group.name,family:source.familyHint,treeSHA256:'0'.repeat(64),prereleaseKnown:true,prerelease:false},...overrides}}
const receipt=(extra={})=>({sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,sourceRow:source.sourceRow,targetProfileId:id,status:'created',previouslyImported:false,exactSource:true,durabilityUncertain:false,...extra});
const profile=(extra={})=>({id,name:target.name,groupId:target.groupId,family:'chromium',version:target.tag,kernelDigest:target.sha256,revision:1,archived:false,favorite:false,remark:'',openBlankPage:false,...extra});

test('Only eligible active plaintext metadata candidates are selectable; exact installed matching-family generations, explicit group, exact name and channel required',()=>{
  assert.deepEqual(eligibleSources(plan).map(r=>r.sourceRow),['1']);
  for(const issues of [[...source.issues,'invalid_or_unavailable_name'],source.issues.slice(0,2),[source.issues[0],source.issues[0],source.issues[2]],[...source.issues.slice(0,2),'kernel_latest_request_unpinned']])
    assert.deepEqual(eligibleSources({...plan,profiles:[{...source,issues}]}),[]);
  const rows=parseTargetInventory([group],[kernel(),kernel('latest'),kernel('159.0.1.2','corrupt'),kernel('v1.2','verified',{kernel:'camoucat'}),kernel('160.0.1.2','verified',{prereleaseKnown:false}),kernel('161.0.1.2-beta.1')],source);
  assert.deepEqual(rows.generations.map(g=>g.channel),['stable','unknown','prerelease']);
  assert.deepEqual(makeTarget(source,'New name',null,gen,false),{...target,groupId:'',groupRevision:0});
  assert.equal(makeTarget(source,'New name',undefined,gen,false),null);
  for(const bad of ['',' leading','trailing ','x'.repeat(101),'bad\nname','bad\ud800'])assert.equal(makeTarget(source,bad,group,gen,false),null);
  assert.equal(makeTarget(source,'New name',group,undefined,false),null);
  for(const g of rows.generations.slice(1)){assert.equal(makeTarget(source,'New name',group,g,false),null);assert.equal(makeTarget(source,'New name',group,g,true).acceptPrerelease,true)}
  for(const bad of [null,new Array(1),[group,group]])assert.throws(()=>parseTargetInventory(bad,[kernel()],source));
  for(const bad of [null,new Array(1),[kernel(),kernel()]])assert.throws(()=>parseTargetInventory([group],bad,source));
});
test('Native review must agree with exact snapshot, one source row, all selected metadata and pinned tree; invalid or ambiguous reviews cannot be applied',()=>{
  const wire=reviewWire();wire.sourcePath='/private/source';wire.target.identity='ignored';
  const read=readProfileReview({review:wire},plan,source,target,group,gen).review;
  assert.equal(read.source.name,source.name);assert.equal(read.target.treeSHA256,'0'.repeat(64));assert(!('identity' in read.target));assert(!('sourcePath' in read));
  for(const [key,bad] of Object.entries({ticket:'bad',reviewSHA256:'x',sourceSHA256:'f'.repeat(64),planSHA256:'f'.repeat(64),sourceRow:'2',legacyId:'other',sourceName:'different',familyHint:'firefox',versionRequest:'unknown',versionHint:'wrong',legacyGroupId:'wrong',groupLink:'none'}))
    assert.throws(()=>readProfileReview({review:reviewWire({[key]:bad})},plan,source,target,group,gen));
  for(const [key,bad] of Object.entries({name:'other',groupId:'a'.repeat(32),groupName:'other',groupRevision:9,family:'firefox',tag:'other',kernel:'camoucat',sha256:'a'.repeat(64),treeSHA256:'bad',prereleaseKnown:false,prerelease:true,acceptPrerelease:true}))
    assert.throws(()=>readProfileReview({review:reviewWire({target:{...wire.target,[key]:bad}})},plan,source,target,group,gen));
  for(const raw of [{},{review:wire,previous:receipt()},{previous:receipt()}])assert.throws(()=>readProfileReview(raw,plan,source,target,group,gen));
});
test('Fresh receipt and independent readback must prove exact new default metadata; do not equate missing/archived/modified with creation',()=>{
  const r=readReceipt(receipt(),plan,source),v=readProfileReview({review:reviewWire()},plan,source,target,group,gen).review;
  assert.doesNotThrow(()=>verifyCreated([profile()],r,v));
  for(const [key,bad] of Object.entries({id:'a'.repeat(32),name:'other',groupId:'',family:'firefox',version:'other',kernelDigest:'a'.repeat(64),revision:2,archived:true,favorite:true,remark:'old note',openBlankPage:true}))assert.throws(()=>verifyCreated([profile({[key]:bad})],r,v));
  for(const bad of [null,[],new Array(1),[profile(),profile()]])assert.throws(()=>verifyCreated(bad,r,v));
  for(const extra of [{previouslyImported:true},{exactSource:false},{status:'archived'},{targetProfileId:'bad'},{sourceRow:'2'},{durabilityUncertain:'false'}])assert.throws(()=>readReceipt(receipt(extra),plan,source));
  assert.equal(readReceipt(receipt({durabilityUncertain:true}),plan,source).durabilityUncertain,true);
});
test('Historical source receipts may belong to prior snapshots but require independent disjoint active/archive readback and can never create',()=>{
  const previous=(status,extra={})=>receipt({previouslyImported:true,status,...extra});
  for(const status of ['present_unchanged','modified','archived','missing']){
    const r=readProfileReview({previous:previous(status)},plan,source,target,group,gen).previous,active=status==='archived'||status==='missing'?[]:[profile({revision:status==='modified'?2:1})],archived=status==='archived'?[profile({archived:true})]:[];
    assert.doesNotThrow(()=>verifyPrevious(active,archived,r));assert.throws(()=>verifyCreated(active,r,{}));
    assert.throws(()=>verifyPrevious([profile()],[profile({archived:true})],r));
  }
  const prior=previous('missing',{sourceSHA256:'0'.repeat(64),planSHA256:'1'.repeat(64),sourceRow:'25',exactSource:false});
  assert.equal(readProfileReview({previous:prior},plan,source,target,group,gen).previous.exactSource,false);
  assert.throws(()=>readReceipt({...prior,exactSource:true},plan,source));
  assert.throws(()=>readReceipt({...prior,durabilityUncertain:true},plan,source));
  assert.equal(readProfileInspection({found:false},plan,source),null);
  assert.deepEqual(readProfileInspection({found:true,previous:prior},plan,source),prior);
  for(const bad of [{found:true},{found:false,previous:prior},{found:true,previous:receipt()},{found:false,review:reviewWire()},{found:true,previous:{...prior,durabilityUncertain:true}}])assert.throws(()=>readProfileInspection(bad,plan,source));
  assert.throws(()=>verifyPrevious([profile({revision:2})],[],readReceipt(previous('present_unchanged'),plan,source)));
  assert.throws(()=>verifyPrevious([profile()],[],readReceipt(previous('modified'),plan,source)));
  assert.throws(()=>verifyPrevious([profile()],[],readReceipt(prior,plan,source)));
  assert.throws(()=>verifyPrevious([],[],readReceipt(previous('archived'),plan,source)));
});
test('Partial legacy bridge never advertises the write workflow',()=>{
  const names=['InspectPreviewMigrationProfile','ReviewPreviewMigrationProfile','ApplyPreviewMigrationProfile','CancelPreviewMigrationProfile','ListGroups','ListInstalledKernels','ListProfiles','ListArchivedPreviewProfiles'];
  const b=Object.fromEntries(names.map(k=>[k,async()=>{}]));assert.equal(supportsProfileApply(b),true);
  for(const name of names)assert.equal(supportsProfileApply({...b,[name]:undefined}),false);
});

test('Fresh and historical preview numbers must reconcile with the independent target and must not be reused after deletion',()=>{
 const v=readProfileReview({review:reviewWire()},plan,source,target,group,gen).review;
 const checked=(extra={})=>readReceipt(receipt({previewNumber:14,...extra}),plan,source);
 const numbered=profile({previewNumber:14});
 assert.doesNotThrow(()=>verifyCreated([numbered],checked(),v));assert.throws(()=>verifyCreated([profile()],checked(),v));
 for(const n of [0,null,-1,'14',1.5,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>checked({previewNumber:n}));
 const prev=(status)=>checked({previouslyImported:true,status});
 assert.doesNotThrow(()=>verifyPrevious([numbered],[],prev('present_unchanged')));
 assert.doesNotThrow(()=>verifyPrevious([],[{...numbered,archived:true}],prev('archived')));
 assert.throws(()=>verifyPrevious([],[{...numbered,previewNumber:15,archived:true}],prev('archived')));
 assert.doesNotThrow(()=>verifyPrevious([],[],prev('missing')));
 assert.throws(()=>verifyPrevious([{...numbered,id:'e'.repeat(32)}],[],prev('missing')));
});
