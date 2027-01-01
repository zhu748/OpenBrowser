import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeHost,normalizeDraft,parseProxy,parseProxyList,parseProxyResult} from '../data.ts';
const p={id:'a'.repeat(32),name:'Fixture',protocol:'https',host:'example.invalid',port:443,remark:'local',revision:1,authenticated:false,createdAt:'2026-12-01T00:00:00Z',updatedAt:'2026-12-01T00:00:00Z'};
test('Canonical host syntax is local only and rejects URLs, scoped/ambiguous addresses and invalid forms',()=>{
 for(const [raw,expected] of [['EXAMPLE.INVALID.','example.invalid.'],['127.0.0.1','127.0.0.1'],['[2001:0DB8:0:0:0:0:0:1]','2001:db8::1'],['::FFFF:192.0.2.1','::ffff:192.0.2.1'],['2001:db8::192.0.2.1','2001:db8::c000:201'],['localhost','localhost']])assert.equal(normalizeHost(raw),expected);
 for(const raw of ['http://example.invalid','name:pw@example.invalid','example.invalid:9999','example.invalid/','  example.invalid','example.invalid ','127.1','0127.0.0.1','0x7f000001','0x7f.0.0.1','0.0.0.0','239.1.2.3','::','ff02::1','::ffff:0.0.0.0','::ffff:239.2.3.4','fe80::1%eth0','2001:::1','2001:db8::1::2','[example.invalid]','[2001:db8::1]:80','example..invalid','日本.invalid','-bad.invalid','a'.repeat(64)+'.invalid'])assert.equal(normalizeHost(raw),undefined,raw);
});
test('Draft and projection refuse credential-like URLs, invalid ports, bad revision and malformed canonical results',()=>{
 assert.deepEqual(normalizeDraft({name:' Fixture ',protocol:'HTTPS',host:'EXAMPLE.INVALID',port:'443',remark:' local '}),{name:'Fixture',protocol:'https',host:'example.invalid',port:443,remark:'local'});
 for(const draft of [{...p,port:'0'}, {...p,port:'65536'}, {...p,port:'1e3'}, {...p,port:'4.5'}, {...p,name:'http://user:secret@host'}, {...p,remark:'bad\nline'}, {...p,name:' '}, {...p,protocol:'ftp'}])assert.equal(normalizeDraft(draft),undefined);
 assert.equal(parseProxy({...p,updatedAt:'2026-12-01T00:00:00.123456789Z'}).updatedAt,'2026-12-01T00:00:00.123456789Z');
 const got=parseProxy({...p,username:'DO_NOT_KEEP',password:'DO_NOT_KEEP',raw:'DO_NOT_KEEP'});assert.deepEqual(got,p);
 for(const raw of [{...p,revision:0},{...p,host:'EXAMPLE.INVALID'},{...p,createdAt:'2026-02-30T00:00:00Z'},{...p,authenticated:1}])assert.throws(()=>parseProxy(raw));
 assert.throws(()=>parseProxyList([p,p]));
});
test('Mutation receipt distinguishes conflict and durability and verifies identity/metadata/revision',()=>{
 const d={name:'Changed',protocol:p.protocol,host:p.host,port:p.port,remark:p.remark},next={...p,...d,revision:2,updatedAt:'2026-12-01T00:00:01Z'};
 assert.equal(parseProxyResult({proxy:next,conflict:false,durabilityUncertain:true},d,p),'durability');
 assert.equal(parseProxyResult({proxy:{...next,name:'Other edit'},conflict:true,durabilityUncertain:false},d,p),'conflict');
 assert.throws(()=>parseProxyResult({proxy:{...next,host:'wrong.invalid'},conflict:false,durabilityUncertain:false},d,p));
 assert.throws(()=>parseProxyResult({proxy:next,conflict:true,durabilityUncertain:true},d,p));
});
