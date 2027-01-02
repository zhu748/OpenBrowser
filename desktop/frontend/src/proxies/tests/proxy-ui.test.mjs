import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';
const fixture=fileURLToPath(new URL('./fixture.tsx',import.meta.url));
const result=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry:fixture,formats:['iife'],name:'ProxyFixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(result)?result[0]:result).output.find(x=>x.type==='chunk').code;
async function until(fn){for(let i=0;i<150;i++){if(fn())return;await delay(10);}assert.fail('Expected proxy view state missing');}
const id=n=>n.toString(16).padStart(32,'0');
const row=(n,extra={})=>({id:id(n),name:'Fixture '+n,protocol:'https',host:'example'+n+'.invalid',port:443,remark:'notes',revision:1,authenticated:false,createdAt:'2026-12-01T00:00:00Z',updatedAt:'2026-12-01T00:00:00Z',...extra});
const setInput=(e,value)=>{const w=e.ownerDocument.defaultView,proto=e.tagName==='TEXTAREA'?w.HTMLTextAreaElement.prototype:w.HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(e,value);e.dispatchEvent(new w.Event('input',{bubbles:true}));};
const select=(e,value)=>{e.value=value;e.dispatchEvent(new e.ownerDocument.defaultView.Event('change',{bubbles:true}));};
function setup(t,props){
 const d=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
 const w=d.window;w.eval(bundle);const root=w.document.getElementById('app').shadowRoot;
 const render=p=>w.renderProxyFixture(p);render(props);t.after(()=>{w.unmountProxyFixture();w.close()});
 return {root,render,q:q=>root.querySelector(q),buttons:()=>[...root.querySelectorAll('button')],button:text=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===text)};
}
test('Unavailable service does not invent an empty inventory or status',async t=>{
 const u=setup(t,{locale:'en'});await until(()=>u.root.textContent.includes('service unavailable'));
 assert.equal(u.q('tbody').children.length,0);assert(!u.q('.ob-proxy-empty-card'));
 assert(u.button('Add').disabled);assert(u.button('Test all').disabled);assert.match(u.q('.ob-proxy-footer').textContent,/Total —/);
});
test('Single add is metadata only, invalid URL blocked, canonical address saved only after explicit click',async t=>{
 let rows=[],calls=[],finish;const busy=[];
 const b={ListPreviewProxies:async()=>rows,CreatePreviewProxy(...args){calls.push(args);return new Promise(resolve=>{finish=()=>{rows=[row(1,{name:args[0],protocol:args[1],host:args[2],port:args[3],remark:args[4]})];resolve({proxy:rows[0],conflict:false,durabilityUncertain:false});};});}};
 const u=setup(t,{locale:'en',binding:b,onMutationBusyChange:value=>busy.push(value)});
 await until(()=>u.q('.ob-proxy-empty-card'));assert.match(u.q('.ob-proxy-illustration').textContent,/Illustration/);assert.doesNotMatch(u.q('.ob-proxy-illustration').textContent,/\b\d+\.\d+\.\d+\.\d+\b/);
 u.button('Add').click();await until(()=>u.q('#ob-proxy-name'));
 for(const field of ['#ob-proxy-user','#ob-proxy-pass','#ob-proxy-url','#ob-proxy-detect'])assert(u.q(field).disabled);
 assert(!u.q('#ob-proxy-recognition').disabled);assert(!u.button('Batch Add').disabled);assert(u.button('Test Proxy').disabled);
 setInput(u.q('#ob-proxy-name'),' Local example ');setInput(u.q('#ob-proxy-host'),'http://user:pw@example.invalid');setInput(u.q('#ob-proxy-port'),'443');
 await delay(10);u.button('Save').click();await until(()=>u.q('[role=alert]'));assert.equal(calls.length,0);
 select(u.q('[aria-label="Protocol"]'),'https');setInput(u.q('#ob-proxy-host'),'[2001:0DB8::1]');u.button('Notes').click();
 await until(()=>u.q('#ob-proxy-remark'));setInput(u.q('#ob-proxy-remark'),' local note ');
 await delay(10);assert.equal(calls.length,0);u.button('Save').click();await until(()=>finish);assert.deepEqual(calls,[['Local example','https','2001:db8::1',443,'local note']]);assert.deepEqual(busy,[true]);assert(u.button('Saving…').disabled);
 finish();await until(()=>u.q('tbody')?.textContent.includes('Local example'));assert.deepEqual(busy,[true,false]);assert.match(u.q('tbody').textContent,/\[2001:db8::1\]:443/);
 assert.equal(u.q('tbody tr td:nth-child(2)').textContent,'—');assert.equal(u.q('tbody tr td:nth-child(5)').textContent,'—');assert.equal(calls.length,1);
});
test('Authenticated row locks endpoint; conflict refreshes authoritative metadata without retry',async t=>{
 let rows=[row(2,{authenticated:true})],calls=[];
 const b={ListPreviewProxies:async()=>rows,UpdatePreviewProxy:async(...args)=>{calls.push(args);rows=[{...rows[0],name:'Changed elsewhere',revision:2}];return {proxy:rows[0],conflict:true,durabilityUncertain:false};}};
 const u=setup(t,{locale:'en',binding:b});
 await until(()=>u.button('Edit')&&!u.button('Edit').disabled);u.button('Edit').click();await until(()=>u.q('#ob-proxy-name'));
 assert(u.q('#ob-proxy-host').disabled);assert(u.q('#ob-proxy-port').disabled);assert(u.q('[aria-label="Protocol"]').disabled);assert(u.button('Save').disabled);
 assert.match(u.root.textContent,/stored credentials/);setInput(u.q('#ob-proxy-name'),'Changed here');await until(()=>!u.button('Save').disabled);u.button('Save').click();
 await until(()=>u.q('tbody')?.textContent.includes('Changed elsewhere'));assert.match(u.q('[role=alert]').textContent,/changed elsewhere/);
 assert.deepEqual(calls,[[rows[0].id,1,'Changed here','https','example2.invalid',443,'notes']]);
});
test('Published but unconfirmed and unknown transport results are distinct and not retried',async t=>{
 let rows=[row(3)],calls=0;
 const b={ListPreviewProxies:async()=>rows,UpdatePreviewProxy:async(id,revision,name,protocol,host,port,remark)=>{calls++;rows=[{...rows[0],name,protocol,host,port,remark,revision:revision+1}];if(calls===1)return {proxy:rows[0],conflict:false,durabilityUncertain:true};throw Error('/private/secret');}};
 const u=setup(t,{locale:'en',binding:b});
 await until(()=>u.button('Edit')&&!u.button('Edit').disabled);u.button('Edit').click();await until(()=>u.q('#ob-proxy-name'));setInput(u.q('#ob-proxy-name'),'Durability record');await until(()=>!u.button('Save').disabled);u.button('Save').click();
 await until(()=>u.root.textContent.includes('disk durability is unconfirmed'));assert.equal(calls,1);
 u.button('Edit').click();await until(()=>u.q('#ob-proxy-name'));setInput(u.q('#ob-proxy-name'),'Maybe published');await until(()=>!u.button('Save').disabled);u.button('Save').click();
 await until(()=>u.root.textContent.includes('Could not confirm save outcome'));assert.equal(calls,2);assert.doesNotMatch(u.root.innerHTML,/private\/secret/);
 assert.match(u.q('tbody').textContent,/Maybe published/);
});
test('Local search, protocol filter, pagination and stale list read preserve data without networking',async t=>{
 let fail=false,reads=0;const rows=Array.from({length:12},(_,i)=>row(i+1,{protocol:i===11?'socks5':'https'}));const b={ListPreviewProxies:async()=>{reads++;if(fail)throw Error('fixture');return rows},UpdatePreviewProxy:async()=>{throw Error('unexpected')}};
 const u=setup(t,{locale:'en',binding:b});await until(()=>u.q('tbody')?.children.length===10);
 u.q('[aria-label="Next"]').click();await until(()=>u.q('tbody').children.length===2);
 u.button('Filter').click();await until(()=>u.q('select[aria-label="Filter"]'));select(u.q('select[aria-label="Filter"]'),'socks5');await until(()=>u.q('tbody').children.length===1);
 assert.match(u.q('tbody').textContent,/Fixture 12/);
 select(u.q('select[aria-label="Filter"]'),'');setInput(u.q('input[aria-label="Search"]'),'example2.invalid');await until(()=>u.q('tbody').children.length===1&&u.q('tbody').textContent.includes('Fixture 2'));
 fail=true;u.q('[aria-label="Refresh list"]').click();await until(()=>u.root.textContent.includes('Refresh failed'));
 assert.match(u.q('tbody').textContent,/Fixture 2/);assert(u.button('Edit').disabled);assert.equal(reads,2);
});
test('Test all checks every filtered proxy with bounded concurrency and shows outcomes',async t=>{
 const rows=[row(1),row(2),row(3)];const called=[];let active=0,maxActive=0;
 const b={ListPreviewProxies:async()=>rows,CheckPreviewProxy:async(id)=>{called.push(id);active++;maxActive=Math.max(maxActive,active);await delay(15);active--;return id===rows[1].id?{ok:false,error:'unreachable'}:{ok:true,statusCode:204,latencyMs:42};}};
 const u=setup(t,{locale:'en',binding:b});await until(()=>u.button('Test all')&&!u.button('Test all').disabled);
 u.button('Test all').click();await until(()=>called.length===3&&u.q('tbody')?.textContent.includes('HTTP 204')&&u.q('tbody')?.textContent.includes('Unreachable')&&u.button('Test all')&&!u.button('Test all').disabled);
 assert(maxActive>=1&&maxActive<=4);
});
