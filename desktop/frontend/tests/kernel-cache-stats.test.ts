import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readCacheReport} from '../src/kernelCacheStats.ts';
const fields={archiveCount:0,archiveBytes:0,partialCount:0,partialBytes:0,lockCount:0,unknownCount:0,unprovenCount:0};
test('separates confirmed empty from busy, uninitialized, changed, capacity or bad input',()=>{
  assert.deepEqual(readCacheReport({status:'ready',totals:fields}),{status:'ready',totals:fields});
  for(const s of ['busy','unavailable','changed','limit']){
    assert.deepEqual(readCacheReport({status:s}),{status:s});assert.throws(()=>readCacheReport({status:s,totals:fields}));
  }
  for(const item of [null,[],{status:'ready'},{status:'finished',totals:fields},{status:'ready',totals:[]},...[
    {unknownCount:4097},{unprovenCount:3000,lockCount:1097},{archiveCount:1,archiveBytes:0},{partialBytes:1},
    {partialCount:1,partialBytes:4*1024**3+1},{archiveCount:1,archiveBytes:4*1024**3+1},{lockCount:NaN},{unknownCount:-1},{foo:1,archiveCount:undefined}
  ].map(change=>({status:'ready',totals:{...fields,...change}}))])assert.throws(()=>readCacheReport(item));
});
test('only stable aggregate values cross to the renderer and a partial download may be zero bytes',()=>{
 const values={...fields,archiveCount:2,archiveBytes:8*1024**3,partialCount:1,unknownCount:2,lockCount:1};
 assert.deepEqual(readCacheReport({status:'ready',totals:{...values,path:'/private/canary'},diagnostic:'not public'}),{status:'ready',totals:values});
});
