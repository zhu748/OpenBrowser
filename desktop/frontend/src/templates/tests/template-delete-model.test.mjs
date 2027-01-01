import {test} from 'node:test';
import assert from 'node:assert/strict';
import {canDelete,decodeDeletion,decodeTemplate,sameTemplate} from '../data.ts';
const id='a'.repeat(32),time='2027-01-01T00:00:00Z',row={id,revision:4,name:'<b>Literal name</b>',remark:'Reference only',family:'chromium',version:'158.0.1.2',kernelDigest:'b'.repeat(64),createdAt:time,updatedAt:time,generationStatus:'not-checked',preferences:{schema:1,uiLanguage:'unchanged',uiTheme:'unchanged'}};
const result={id,revision:4,name:row.name,deleted:true,conflict:false,durabilityUncertain:false};
test('Template deletion is unavailable on partial bridges; exact known catalog row is required',()=>{
  const b={ListPreviewTemplates:async()=>[],GetPreviewTemplate:async()=>row,DeletePreviewTemplate:async()=>result};
  assert(canDelete(b));for(const k of Object.keys(b))assert(!canDelete({...b,[k]:undefined}));
  const parsed=decodeTemplate(row);assert(parsed);assert(sameTemplate(parsed,parsed));
  for(const [key,bad] of Object.entries({id:'c'.repeat(32),revision:5,name:'Renamed',remark:'Different',family:'firefox',version:'158.0.1.3',kernelDigest:'a'.repeat(64),createdAt:'2026-01-01T00:00:00Z',updatedAt:'2027-01-02T00:00:00Z'}))assert(!sameTemplate(parsed,{...parsed,[key]:bad}));
});
test('Deletion receipt must match the approved id/revision/name exactly; absent, stale and uncertain states are distinct',()=>{
  const parsed=decodeTemplate(row);
  assert.deepEqual(decodeDeletion({...result,privateValue:'/secret/path'},parsed),result);
  assert.deepEqual(decodeDeletion({...result,deleted:false,conflict:true},parsed),{...result,deleted:false,conflict:true});
  assert.equal(decodeDeletion({...result,durabilityUncertain:true},parsed).durabilityUncertain,true);
  for(const patch of [{id:'c'.repeat(32)},{revision:3},{revision:'4'},{name:'wrong'},{deleted:'true'},{conflict:'false'},{durabilityUncertain:null},{deleted:false},{conflict:true},{deleted:false,conflict:true,durabilityUncertain:true}])
    assert.equal(decodeDeletion({...result,...patch},parsed),null);
});
