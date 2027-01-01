import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';
import {fixturePlan,selected} from './fixture-data.mjs';
const fixture=fileURLToPath(new URL('./fixture.tsx',import.meta.url));
const result=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry:fixture,formats:['iife'],name:'MigrationFixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(result)?result[0]:result).output.find(x=>x.type==='chunk').code;
async function until(fn){for(let i=0;i<150;i++){if(fn())return;await delay(10)}assert.fail('Expected migration state missing')}
function setup(t,props){
 const d=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=d.window;w.eval(bundle);const host=w.document.getElementById('app'),root=host.shadowRoot;
 const render=p=>w.renderMigrationFixture(p);render(props);t.after(()=>{w.unmountMigrationFixture();w.close()});
 const q=s=>root.querySelector(s),button=text=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===text);
 return {host,root,render,q,button,async select(){q('input[type=checkbox]').click();await until(()=>!q('button[type=submit]').disabled);q('button[type=submit]').click()}};
}
test('Absent bridge is explicitly unavailable, without a fictitious empty plan or native picker',async t=>{
 const u=setup(t,{locale:'en'});await until(()=>u.q('[role=status]')?.textContent.includes('service is unavailable'));
 assert(u.q('#ob-mi-confirm').disabled);assert(u.q('button[type=submit]').disabled);assert(!u.q('.ob-mi-result'));assert.equal(u.root.querySelectorAll('input').length,1);
});
test('Explicit acknowledgement and click exclusively invoke native selection with true; review is paged and non-executable',async t=>{
 const calls=[],busy=[];let resolve;const p=fixturePlan();p.sourcePath='/private/snapshot';p.profiles[0].credential='sensitive-text';
 const binding={SelectPreviewMigrationPlan:(...args)=>{calls.push(args);return new Promise(r=>resolve=r)}};
 const u=setup(t,{locale:'en',binding,onBusyChange:x=>busy.push(x)});await until(()=>u.q('button[type=submit]'));
 assert(u.q('button[type=submit]').disabled);assert.equal(calls.length,0);u.q('button[type=submit]').click();assert.equal(calls.length,0);
 u.q('#ob-mi-confirm').click();await until(()=>!u.q('button[type=submit]').disabled);assert.equal(calls.length,0);
 u.q('button[type=submit]').click();u.q('button[type=submit]').click();await until(()=>resolve&&u.q('section[aria-busy=true]'));
 assert.deepEqual(calls,[[true]]);assert.deepEqual(busy,[true]);assert(u.q('button[type=submit]').disabled);assert(u.q('#ob-mi-confirm').disabled);assert(!u.q('#ob-mi-confirm').checked);assert(!u.q('.ob-mi-result'));
 resolve(selected(p));await until(()=>u.q('.ob-mi-result'));assert.deepEqual(busy,[true,false]);assert(u.q('button[type=submit]').disabled);assert.match(u.root.textContent,/Application unavailable/);assert.match(u.root.textContent,/a{64}/);assert.match(u.root.textContent,/b{64}/);assert.match(u.root.textContent,/Archive-only extensions1/);assert.match(u.root.textContent,/Extensions and assignments archive-only5/);
 assert.equal(u.root.querySelectorAll('tbody tr').length,20);assert(u.button('Previous').disabled);u.button('Next').click();await until(()=>u.root.querySelectorAll('tbody tr').length===1);assert.match(u.q('tbody').textContent,/Group 21/);assert(u.button('Next').disabled);
 u.button('Profile records (3)').click();await until(()=>u.root.querySelectorAll('tbody tr').length===3);assert.match(u.q('tbody').textContent,/158\.0\.1\.2Unverified version/);assert.match(u.q('tbody').textContent,/latest \(unpinned\)/);assert.match(u.q('tbody').textContent,/Archive only/);assert.match(u.q('tbody').textContent,/Review required/);assert.match(u.q('tbody').textContent,/<b>Literal label<\/b>/);assert.equal(u.q('tbody b'),null);
 assert.doesNotMatch(u.root.innerHTML,/private\/snapshot|sensitive-text|extension_only|missing_profile/);assert(![...u.root.querySelectorAll('button')].some(b=>/^Apply|^Import/.test(b.textContent)));assert.equal(calls.length,1);
 u.button('Clear review result').click();await until(()=>!u.q('.ob-mi-result'));assert(u.q('button[type=submit]').disabled);assert.equal(calls.length,1);
});
test('A new manual selection clears earlier result; cancellation and malformed result are distinct and never auto-retried',async t=>{
 let n=0,finish;const binding={SelectPreviewMigrationPlan:async()=>{n++;if(n===1)return selected();if(n===2)return new Promise(r=>finish=r);if(n===3)return {cancelled:false,plan:{...fixturePlan(),applyAllowed:true}};throw Error('/private/path/credential')}};
 const u=setup(t,{locale:'en',binding});await until(()=>u.q('button[type=submit]'));await u.select();await until(()=>u.q('.ob-mi-result'));
 await u.select();await until(()=>finish&&u.q('section[aria-busy=true]'));assert(!u.q('.ob-mi-result'));finish({cancelled:true});await until(()=>u.q('[role=status]')?.textContent.includes('Selection cancelled'));assert.equal(n,2);assert(u.q('button[type=submit]').disabled);
 await u.select();await until(()=>u.q('[role=alert]'));assert.match(u.q('[role=alert]').textContent,/Could not confirm/);assert(!u.q('.ob-mi-result'));assert.equal(n,3);
 await delay(30);assert.equal(n,3);assert(u.q('button[type=submit]').disabled);await u.select();await until(()=>u.q('[role=alert]')&&n===4);assert.doesNotMatch(u.root.innerHTML,/private\/path|credential(?=-text)/);assert.equal(n,4);
});
test('Locales and dark host switch without invoking selection; an in-flight replaced bridge cannot publish its old result',async t=>{
 let finish,calls=0;const b={SelectPreviewMigrationPlan:async()=>{calls++;return new Promise(r=>finish=r)}};
 const u=setup(t,{locale:'zh-CN',binding:b});await until(()=>u.q('h1')?.textContent==='旧版数据迁移预检');u.host.dataset.theme='dark';assert.equal(calls,0);await u.select();await until(()=>finish);
 const newBinding={SelectPreviewMigrationPlan:async()=>{calls++;return {cancelled:true}}};u.render({locale:'ru',binding:newBinding});await until(()=>u.q('h1')?.textContent.includes('Предварительная')&&!u.q('section[aria-busy=true]'));
 finish(selected());await delay(30);assert(!u.q('.ob-mi-result'));assert(u.q('button[type=submit]').disabled);assert.equal(calls,1);await u.select();await until(()=>u.q('[role=status]')?.textContent.includes('Выбор отменён'));assert.equal(calls,2);
});
