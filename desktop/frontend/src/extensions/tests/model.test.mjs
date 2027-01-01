import {test} from 'node:test';
import assert from 'node:assert/strict';
import {decodeRecord,decodeList,decodeSelection,decodeImportResult} from '../data.ts';
const sha='a'.repeat(64),token='b'.repeat(32);
const valid=()=>({id:sha,sha256:sha,source:'directory',metadata:{name:'Test',version:'1.2',manifestVersion:3,declaredPermissions:{permissions:[],optionalPermissions:[],hostPermissions:[],optionalHostPermissions:[],contentScriptMatches:[]}},fileCount:1,sizeBytes:300,importedAt:'2027-01-01T00:00:00Z'});
test('Native DTO defensively validates known identity, schema and bounds',()=>{
  assert(decodeRecord(valid()));
  for(const edits of [{id:'wrong'},{source:'store'},{fileCount:0},{sizeBytes:300000000},{importedAt:'2027-02-31T00:00:00Z'}])assert.equal(decodeRecord({...valid(),...edits}),null);
  for(const edits of [{version:'01'},{manifestVersion:1},{name:'\u0000bad'},{declaredPermissions:null}])assert.equal(decodeRecord({...valid(),metadata:{...valid().metadata,...edits}}),null);
  const list=[valid(),valid()];assert.equal(decodeList(list),null);
  const oversized=valid();oversized.metadata.declaredPermissions.permissions=Array(513).fill('tabs');assert.equal(decodeRecord(oversized),null);
  const projected=decodeRecord({...valid(),sourcePath:'/private/file'});assert(!('sourcePath' in projected));
});
test('Selection token and imported generation response must match reviewed identity',()=>{
  const pending={...valid(),importedAt:'0001-01-01T00:00:00Z'};
  assert(decodeSelection({cancelled:false,token,extension:pending}));
  assert.equal(decodeSelection({cancelled:true,token}),null);
  assert.equal(decodeSelection({cancelled:false,token:'../path',extension:pending}),null);
  assert.equal(decodeSelection({cancelled:false,token,extension:valid()}),null);
  assert(decodeImportResult({extension:valid(),duplicate:false,durabilityUncertain:false},pending));
  assert(decodeImportResult({extension:{...valid(),source:'zip'},duplicate:true,durabilityUncertain:false},pending));
  assert.equal(decodeImportResult({extension:{...valid(),metadata:{...valid().metadata,name:'unreviewed'}},duplicate:false,durabilityUncertain:false},pending),null);
  assert.equal(decodeImportResult({extension:valid(),duplicate:false,durabilityUncertain:'false'},pending),null);
});
