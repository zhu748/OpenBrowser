import assert from 'node:assert/strict';
import {test} from 'node:test';
import {decodeTemplate,decodeTemplates,decodeVerifiedGenerations,decodeMutation,normalizeDraft,sameRef} from '../data.ts';
const sha='a'.repeat(64),id='b'.repeat(32),time='2027-01-01T00:00:00.123456789Z';
const ref={family:'chromium',version:'150.0.1.2',kernelDigest:sha};
const draft={...ref,name:'Example',remark:''};
const row={...draft,id,revision:1,createdAt:time,updatedAt:time,generationStatus:'not-checked',preferences:{schema:1,uiLanguage:'unchanged',uiTheme:'unchanged'}};
test('Strict metadata, preferences, optimistic revision and exact generation constraints',()=>{
  assert(decodeTemplate(row));
  for(const change of [{name:'  Example '},{remark:'x://private'},{name:'x\u0000'},{revision:0},{version:'v150.0'},{kernelDigest:'not-digest'},{generationStatus:'verified'},{updatedAt:'2027-01-01T00:00:00.123456788Z'},{preferences:{...row.preferences,unknown:true}},{preferences:{...row.preferences,uiLanguage:'en'}}])assert.equal(decodeTemplate({...row,...change}),null);
  assert.equal(decodeTemplates([row,row]),null);
  assert.equal(decodeTemplates(null),null);
  assert.equal(normalizeDraft('https://example.invalid','',ref),null);
  assert.deepEqual(normalizeDraft('  Example  ','',ref),draft);
  assert.deepEqual(normalizeDraft('\u0085Example\u0085','\u0085',ref),draft);
  assert.equal(normalizeDraft('\ufeffExample','',ref),null);
  assert.equal(normalizeDraft('Exam\u202eple','',ref),null);
  assert.equal(decodeTemplate({...row,name:'\ufeffExample'}),null);
  assert(!('dataDir' in decodeTemplate({...row,dataDir:'/private'})));
});
test('Only exact native verified refs enter generation choices; duplicate and malformed verified rows rejected',()=>{
  const base={kernel:'fingerprint-chromium',tag:ref.version,sha256:sha,state:'verified',prereleaseKnown:true,prerelease:false};
  const parsed=decodeVerifiedGenerations([base,{...base,tag:'bad',state:'corrupt'}]);assert.equal(parsed.length,1);assert(sameRef(parsed[0],ref));
  assert.equal(decodeVerifiedGenerations([base,{...base,tag:'150.0.1.3'}]),null);
  assert.equal(decodeVerifiedGenerations([{...base,sha256:'x'}]),null);
  assert.equal(decodeVerifiedGenerations([{...base,state:'not-real'}]),null);
});
test('Receipt verifies proposed metadata, exact generation, incremented revision or authoritative conflict',()=>{
  assert(decodeMutation({template:row,conflict:false,durabilityUncertain:false},draft));
  const edited={...draft,remark:'Changed'};
  const next={...row,remark:'Changed',revision:2,updatedAt:'2027-01-01T01:00:00Z'};
  assert(decodeMutation({template:next,conflict:false,durabilityUncertain:true},edited,row));
  assert.equal(decodeMutation({template:{...next,kernelDigest:'c'.repeat(64)},conflict:false,durabilityUncertain:false},edited,row),null);
  assert(decodeMutation({template:{...next,name:'Other author'},conflict:true,durabilityUncertain:false},edited,row));
  assert.equal(decodeMutation({template:row,conflict:true,durabilityUncertain:false},edited,row),null);
});
