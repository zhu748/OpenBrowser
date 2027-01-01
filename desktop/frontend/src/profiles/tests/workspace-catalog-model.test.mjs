import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

// Compile the real extensionless TypeScript import graph just like Vite, then
// execute exported pure functions without a renderer or native service.
async function load(name){
  const entry=fileURLToPath(new URL('../'+name+'.ts',import.meta.url));
  const output=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry,formats:['es']},rollupOptions:{output:{inlineDynamicImports:true}}}});
  const code=(Array.isArray(output)?output[0]:output).output.find(item=>item.type==='chunk').code;
  return import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
}
const {validTags,readCatalogRow,readCatalog,readTagResult,sameTagView,hasTagReadback,tagQuery,TAG_LIMIT}=await load('workspaceCatalog');
const {parseAtomicSnapshot,readSnapshot,searchProfiles}=await load('data');
const id=c=>c.repeat(32),group={id:id('a'),name:'Synthetic project',revision:1},time='2027-01-01T12:34:56.123456789Z';
const profile=(c,name,groupId=group.id)=>({id:id(c),name,groupId,family:'chromium',version:'158.0.1',kernelDigest:'f'.repeat(64),revision:7,favorite:false,remark:'Local note',archived:false,openBlankPage:false});
const a=profile('b','Alpha'),b=profile('c','Beta','');
const cat=(p,tags=[],tagRevision=0,lastOpenedUTC='')=>({id:p.id,tags,tagRevision,lastOpenedUTC});
const rawCatalog=(rows)=>({source:'workspace-sqlite',rows});
const catalogFixture=()=>rawCatalog([cat(a,['Work','中文标签'],3,time),cat(b)]);
const rawSnapshot=(catalog=catalogFixture())=>({consistency:'atomic',profiles:[a,b],groups:[group],catalog});
const invalid={message:'Unverified local workspace catalog'};

test('Tag validation preserves exact literals and independent UTF-8 byte, Unicode scalar and list bounds',()=>{
  assert.equal(TAG_LIMIT,16);
  for(const valid of [[],['one','ONE'],['中'.repeat(32)],['😀'.repeat(24)],['x'.repeat(48)],['<b>literal</b>'],['a\u200Cb','a\u200Db','👩‍💻'],Array.from({length:16},(_,i)=>'tag '+i)])assert.equal(validTags(valid),true,JSON.stringify(valid));
  for(const invalidTags of [null,{},'text',[null],[''],[' duplicate '],['space '],[' leading'],['x','x'],['bad\nline'],['bad\u0000'],['bad\u0085'],
    ['broken\ud800'],['x'.repeat(49)],['中'.repeat(33)],['😀'.repeat(25)],Array.from({length:17},(_,i)=>'tag '+i),new Array(1),
    ['a\u202Eb'],['a\u200Bb'],['\u200C'],['\u200D'],['\u200Ca'],['a\u200C'],['\u200Da'],['a\u200D'],['a\u2066b'],['a\uFEFFb']])assert.equal(validTags(invalidTags),false,JSON.stringify(invalidTags));
});

test('Catalog rows are exact typed, non-secret metadata and reject malformed revisions, times or tag lists',()=>{
  const row=cat(a,['Local','<b>literal</b>'],2,time);row.privatePath='/private/browser';row.credentials='ignored';
  assert.deepEqual(readCatalogRow(row),cat(a,['Local','<b>literal</b>'],2,time));assert.deepEqual(readCatalogRow(cat(b)),cat(b));
  assert.deepEqual(readCatalogRow(cat(a,[],0,time)),cat(a,[],0,time));
  for(const change of [
    r=>r.id='bad',r=>r.id='A'.repeat(32),r=>r.tags=null,r=>r.tags=['dup','dup'],r=>r.tags=['bad\u202e'],r=>r.tagRevision=0,r=>r.tagRevision=-1,r=>r.tagRevision=1.2,r=>r.tagRevision='2',r=>r.tagRevision=Number.MAX_SAFE_INTEGER+1,
    r=>r.id='a'.repeat(32)+'\n',r=>r.lastOpenedUTC='0001-01-01T00:00:00Z',r=>r.lastOpenedUTC='2027-01-01T12:00:00.100Z',r=>r.lastOpenedUTC='2027-01-01T12:00:00Z\n',r=>r.lastOpenedUTC=null,r=>r.lastOpenedUTC='2027-02-30T12:34:56Z',r=>r.lastOpenedUTC='yesterday',r=>r.lastOpenedUTC='2027-01-01T12:34:56+00:00'
  ]){const value=structuredClone(row);change(value);assert.throws(()=>readCatalogRow(value),invalid,change.toString())}
});

test('Workspace catalog requires one independently valid row per active profile and bad catalogs never erase or replace core inventory',async()=>{
  const parsed=readCatalog(catalogFixture(),[a.id,b.id]);assert.equal(parsed.rows.size,2);assert.deepEqual(parsed.rows.get(b.id),cat(b));
  assert.deepEqual(readCatalog(rawCatalog([]),[]).rows,new Map());
  const invalidCatalogs=[{source:'legacy-json',rows:[]},rawCatalog([cat(a)]),rawCatalog([cat(a),cat(a)]),rawCatalog([cat(a),cat({...b,id:id('d')})]),rawCatalog([cat(a,[],2,'broken'),cat(b)]),rawCatalog(new Array(2)),null];
  for(const bad of invalidCatalogs){
    assert.throws(()=>readCatalog(bad,[a.id,b.id]),invalid);
    const snapshot=parseAtomicSnapshot(rawSnapshot(bad));assert.equal(snapshot.consistency,'atomic');assert.deepEqual(snapshot.profiles,[a,b]);assert.deepEqual(snapshot.groups,[group]);assert.equal(snapshot.catalog,undefined);
  }
  const old=rawSnapshot();delete old.catalog;assert.equal(parseAtomicSnapshot(old).catalog,undefined);
  let fallback=0;const active=await readSnapshot({GetPreviewProfileSnapshot:async()=>rawSnapshot(rawCatalog([cat(a)])),ListProfiles:async()=>{fallback++;return []},ListGroups:async()=>{fallback++;return []}});
  assert.deepEqual(active.profiles,[a,b]);assert.equal(active.catalog,undefined);assert.equal(fallback,0);
  // Optional catalog failure cannot excuse an invalid core snapshot.
  assert.throws(()=>parseAtomicSnapshot({...rawSnapshot(),profiles:[a,a]}));
});

test('Tag compare-and-set receipt and forced readback use independent tag revision, not mutable profile revision or start history',()=>{
  const prior=cat(a,['old'],2,time),next=cat(a,['new'],3,'2027-01-02T00:00:00Z');
  const base={row:next,conflict:false,durabilityUncertain:false};
  assert.deepEqual(readTagResult(base,prior,['new']),{outcome:'saved',row:next});
  assert.equal(readTagResult({...base,durabilityUncertain:true},prior,['new']).outcome,'durability');
  assert.equal(readTagResult({row:cat(a,['changed elsewhere'],5,time),conflict:true,durabilityUncertain:false},prior,['new']).outcome,'conflict');
  assert.equal(readTagResult({row:prior,conflict:false,durabilityUncertain:false},prior,['old']).outcome,'saved');
  for(const change of [r=>r.row.id=b.id,r=>r.row.tagRevision=2,r=>r.row.tagRevision=4,r=>r.row.tags=['different'],r=>r.conflict='false',r=>r.durabilityUncertain='false',r=>{r.conflict=true;r.durabilityUncertain=true},r=>{r.conflict=true;r.row.tagRevision=2}]){
    const wire=structuredClone(base);change(wire);assert.throws(()=>readTagResult(wire,prior,['new']),invalid,change.toString())
  }
  assert.throws(()=>readTagResult(base,prior,['x','x']),invalid);
  const cleared=cat(a,[],3,time);assert.equal(readTagResult({...base,row:cleared},prior,[]).outcome,'saved');
  const result=parseAtomicSnapshot({...rawSnapshot(rawCatalog([next,cat(b)])),profiles:[{...a,revision:8,remark:'Updated elsewhere'},b]});
  assert.equal(hasTagReadback(result,next,a),true);
  const advanced={...next,lastOpenedUTC:'2027-01-03T00:00:00Z'};
  assert.equal(sameTagView(next,advanced),true);assert.equal(hasTagReadback(parseAtomicSnapshot(rawSnapshot(rawCatalog([advanced,cat(b)]))),next,a),true);
  assert.equal(hasTagReadback(parseAtomicSnapshot(rawSnapshot(rawCatalog([cat(a,['new'],4),cat(b)]))),next,a),false);
  assert.equal(hasTagReadback(parseAtomicSnapshot(rawSnapshot(rawCatalog([cat(a,['changed'],3),cat(b)]))),next,a),false);
  assert.equal(hasTagReadback(parseAtomicSnapshot(rawSnapshot(rawCatalog([cat(a)]))),next,a),false);
  assert.equal(hasTagReadback({consistency:'legacy-split',profiles:[a],groups:[group],catalog:result.catalog},next,a),false);
});

test('Explicit tag:: search matches only catalog labels case-insensitively and composes with the existing project/name filters',()=>{
  const snap=parseAtomicSnapshot(rawSnapshot());
  assert.equal(tagQuery(' TAG:: WoRk '),'work');assert.equal(tagQuery(' Alpha '),null);assert.equal(tagQuery('tag:: '),'');
  assert.deepEqual(searchProfiles(snap,'tag::work',null),[a]);
  assert.deepEqual(searchProfiles(snap,'tag::中文',group.id),[a]);
  assert.deepEqual(searchProfiles(snap,'tag::work',''),[]);
  assert.deepEqual(searchProfiles(snap,'tag::',null),[a]);
  assert.deepEqual(searchProfiles(snap,'work',null),[],'ordinary search must not silently change meaning');
  assert.deepEqual(searchProfiles(snap,'alpha',null),[a]);
  assert.deepEqual(searchProfiles(snap,'beta',''),[b]);
  assert.deepEqual(searchProfiles({...snap,catalog:undefined},'tag::work',null),[]);
  assert.deepEqual(searchProfiles({...snap,catalog:undefined},'alpha',null),[a]);
});

test('Table sort honors Unicode/collation, actual UTC nanoseconds and stable ties; never mutates the source or fabricates a last opening',async()=>{
  const {orderRows,knownOpening,nextOrder}=await load('tableOrder');
  const src=[{id:'a',name:'Tag 10'},{id:'b',name:'Tag 2'},{id:'c',name:'tag 2'},{id:'d',name:'Alpha'}];
  const dates={a:'2027-01-01T12:00:00.000000018Z',b:'2027-01-01T12:00:00.000000019Z',c:'2027-01-01T12:00:00.000000018Z'};
  const get=id=>knownOpening(dates[id],undefined)?.key,ids=a=>a.map(p=>p.id).join('');
  assert.equal(knownOpening(undefined,undefined),undefined);assert.equal(knownOpening('wrong',dates.a).source,'observed');
  assert.equal(knownOpening(dates.a,dates.b).source,'observed');assert.equal(knownOpening(dates.b,dates.b).source,'recorded');
  let order=nextOrder(null,'name');assert.equal(ids(orderRows(src,order,'en',get)),'dbca');
  order=nextOrder(order,'name');assert.equal(ids(orderRows(src,order,'en',get)),'abcd');
  assert.equal(nextOrder(order,'name'),null);assert.equal(orderRows(src,null,'en',get),src);
  order=nextOrder(order,'lastOpened');assert.equal(ids(orderRows(src,order,'en',get)),'acbd');assert.equal(ids(orderRows(src,nextOrder(order,'lastOpened'),'en',get)),'bacd');
  assert.equal(ids(src),'abcd');
});

test('Preview numbers are optional server-assigned positive safe integers, unique within each inventory and never guessed from legacy metadata',async()=>{
 const {parseProfile}=await load('data'),{parseArchivedProfiles,coherentArchive}=await load('archive'),{sameObservedProfile,parseFavoriteResult}=await load('favorite');
 for(const invalid of [null,0,-1,1.5,'12',true,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>parseProfile({...a,previewNumber:invalid}));
 assert.equal(parseProfile({...a,number:42}).previewNumber,undefined);
 const numbered={...a,previewNumber:Number.MAX_SAFE_INTEGER};assert.equal(parseProfile(numbered).previewNumber,Number.MAX_SAFE_INTEGER);
 const duplicate={...b,previewNumber:numbered.previewNumber},other={...b,previewNumber:2};
 assert.throws(()=>parseAtomicSnapshot({...rawSnapshot(),profiles:[numbered,duplicate]}));
 assert.equal(parseAtomicSnapshot({...rawSnapshot(),profiles:[a,other]}).profiles[0].previewNumber,undefined);
 await assert.rejects(()=>readSnapshot({ListProfiles:async()=>[numbered,duplicate],ListGroups:async()=>[group]}));
 assert.throws(()=>parseArchivedProfiles([{...numbered,archived:true},{...duplicate,archived:true}]));
 assert.equal(coherentArchive({profiles:[numbered],groups:[]},[{...duplicate,archived:true}]),false);
 assert(!sameObservedProfile(numbered,{...numbered,previewNumber:17}));
 assert.throws(()=>parseFavoriteResult({profile:{...numbered,previewNumber:33,favorite:true,revision:8},durabilityUncertain:false},numbered,true));
});

test('The original id:: search uses only native ids and recorded preview numbers; # chooses an exact number',()=>{
  const numbered={...a,previewNumber:128},older={...b,number:12},s={profiles:[numbered,older],groups:[group]};
  for(const [q,want] of [['id::bbb',[numbered]],[' ID:: 12 ',[numbered]],['id::#128',[numbered]],['id::#12',[]],['id::#0128',[]],['id::#0',[]],['id::#',[]],['id::ccc',[older]],['id::',s.profiles],['128',[]]])
    assert.deepEqual(searchProfiles(s,q,null),want,q);
  assert.deepEqual(searchProfiles(s,'id::#128',''),[]);
});
