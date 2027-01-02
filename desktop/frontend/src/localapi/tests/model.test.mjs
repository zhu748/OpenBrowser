import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseStatus,parseEnabled,hasLocalAPIBinding} from '../model.ts';
test('Status responses are projected and cannot carry a token',()=>{
  assert.deepEqual(parseStatus({enabled:false,readOnly:true,token:'private'}),{enabled:false,readOnly:true});
  assert.deepEqual(parseStatus({enabled:true,readOnly:true,address:'127.0.0.1:65535',token:'private'}),{enabled:true,readOnly:true,address:'127.0.0.1:65535'});
  assert.deepEqual(parseStatus({enabled:false,readOnly:true,address:''}),{enabled:false,readOnly:true});
});
test('Only canonical loopback addresses and read-only mode pass validation',()=>{
  for(const address of ['127.0.0.1:0','127.0.0.1:01','127.0.0.1:65536','127.0.0.1:5\n','0.0.0.0:80','localhost:80','[::1]:80','http://127.0.0.1:80','127.0.0.1:80/a','127.0.0.1:81?secret','',undefined,null,42]){
    assert.throws(()=>parseStatus({enabled:true,readOnly:true,address}));
  }
  assert.deepEqual(parseStatus({enabled:true,readOnly:false,address:'127.0.0.1:1'}),{enabled:true,readOnly:false,address:'127.0.0.1:1'});
  for(const data of [null,[],{}, {enabled:1,readOnly:true},{enabled:true,address:'127.0.0.1:1'},{enabled:false,readOnly:false},{enabled:false,readOnly:true,address:'127.0.0.1:1'}])assert.throws(()=>parseStatus(data));
});
test('Only successful activation returns a well-formed token',()=>{
  const status={enabled:true,readOnly:true,address:'127.0.0.1:1'},token='A'.repeat(43);
  assert.deepEqual(parseEnabled({status,token}),{status,token});
  for(const invalid of [null,1,'A'.repeat(42),'A'.repeat(42)+'B','/'.repeat(43),'A'.repeat(43)+'\n','A'.repeat(42)+'=','secret/path'])assert.throws(()=>parseEnabled({status,token:invalid}));
  assert.throws(()=>parseEnabled({status:{enabled:false,readOnly:true},token}));
  assert.equal(hasLocalAPIBinding(undefined),false);
  assert.equal(hasLocalAPIBinding({GetPreviewLocalAPIStatus(){},EnablePreviewLocalAPI(){}}),false);
  assert.equal(hasLocalAPIBinding({GetPreviewLocalAPIStatus(){},EnablePreviewLocalAPI(){},DisablePreviewLocalAPI(){}}),true);
});
