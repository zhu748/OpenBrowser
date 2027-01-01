import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseAccount,parseAccountList,parseAccountResult,safeDraft,matchesRead} from '../data.ts';
const id=n=>n.toString(16).padStart(32,'0');
const draft={label:' Local label ',platform:'Platform name',remark:'Note\twith\nspacing'};
const row=(n=1,extra={})=>({id:id(n),...draft,revision:1,createdAt:'2026-12-01T00:00:00.000000001Z',updatedAt:'2026-12-01T00:00:00.000000001Z',...extra});
test('Exact display fields preserve safe text and Unicode bounds; obvious URL/login syntax rejected without network parsing',()=>{
 assert.deepEqual(safeDraft(draft),draft);assert.deepEqual(safeDraft({...draft,label:'😀'.repeat(100),remark:'x'.repeat(2000)}),{...draft,label:'😀'.repeat(100),remark:'x'.repeat(2000)});
 for(const d of [{label:''},{platform:'\u2003'},{label:'x'.repeat(101)},{platform:'😀'.repeat(101)},{remark:'x'.repeat(2001)},{label:'a\nb'},{platform:'a\t'},{label:'x\u2028y'},{label:'x\u202ey'},{remark:'x\u200dy'},{remark:'x\u0000y'},{remark:'x\ud800y'},{platform:'https://example.invalid'},{label:'example://anything'},{remark:'file:/private'},{remark:'Open HTTP: text'},{platform:'user@example.invalid'},{label:'user+one@fixture.invalid'}])assert.equal(safeDraft({...draft,...d}),undefined);
});
test('Strict list/row validation, non-null bounded records, nanosecond order and projection',()=>{
 const r=row();assert.deepEqual(parseAccount({...r,credential:'not returned',url:'ignored'}),r);assert.deepEqual(parseAccountList([]),[]);
 for(const bad of [null,{},[r,r],Array(1),[{...r,id:'../x'}],[{...r,revision:0}],[{...r,revision:2**53}],[{...r,revision:1.1}],[{...r,createdAt:'2026-02-30T00:00:00Z'}],[{...r,createdAt:'0001-01-01T00:00:00Z'}],[{...r,createdAt:'2026-12-01T00:00:00.10Z'}],[{...r,updatedAt:'2026-11-30T23:59:59Z'}],[{...r,createdAt:'2026-12-01T00:00:00.000000002Z'}],[{...r,label:'name@example.invalid'}],[{...r,platform:'https://example.invalid'}]])assert.throws(()=>parseAccountList(bad));
});
test('Receipts check exact draft, identity, revisions and independent publication outcomes',()=>{
 const r=row(),created=parseAccountResult({account:r,conflict:false,durabilityUncertain:false},draft,undefined,[]);assert.equal(created.outcome,'saved');assert(matchesRead(created,[r]));assert(!matchesRead(created,[]));
 const wanted={...draft,label:'Updated label'},next=row(1,{...wanted,revision:2,updatedAt:'2026-12-01T00:00:00.000000002Z'});
 const published=parseAccountResult({account:next,conflict:false,durabilityUncertain:true},wanted,r);assert.equal(published.outcome,'durability');assert(matchesRead(published,[next]));assert(!matchesRead(published,[r]));assert(!matchesRead(published,[{...next,label:'Other name'}]));assert(matchesRead(published,[{...next,label:'Later name',revision:3}]));
 const conflict=parseAccountResult({account:next,conflict:true,durabilityUncertain:false},draft,r);assert.equal(conflict.outcome,'conflict');
 for(const [receipt,p] of [[{account:next,conflict:true,durabilityUncertain:true},r],[{account:next,conflict:true,durabilityUncertain:false},undefined],[{account:r,conflict:true,durabilityUncertain:false},r],[{account:{...next,id:id(2)},conflict:false,durabilityUncertain:false},r],[{account:{...next,revision:3},conflict:false,durabilityUncertain:false},r],[{account:{...next,createdAt:'2026-12-01T00:00:00Z'},conflict:false,durabilityUncertain:false},r]])assert.throws(()=>parseAccountResult(receipt,wanted,p));
 assert.throws(()=>parseAccountResult({account:r,conflict:false,durabilityUncertain:false},draft,undefined,[r]));
});
