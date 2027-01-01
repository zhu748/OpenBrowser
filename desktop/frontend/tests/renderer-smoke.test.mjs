import {evaluateBuiltEntry} from './evaluate-built-entry.mjs';
// Exercises the *built* React UI; this is a DOM interaction test, not a live Wails or pixel test.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
const html = await fs.readFile('dist/index.html','utf8');
const built = new JSDOM(html);
const asset = built.window.document.querySelector('script[type=module]').getAttribute('src');
const js = await fs.readFile(path.join('dist',asset),'utf8');
built.window.close();
const row = (kernel,tag,prerelease=false) => ({kernel,tag,publishedAt:'2026-12-01T12:00:00Z',prerelease,asset:{id:1,name:'build.zip',url:'https://example.invalid/test-only',size:500,sha256:'0'.repeat(64),format:'zip'}});
async function until(predicate){
  for(let i=0;i<100;i++){if (predicate())return; await delay(10);}
  assert.fail('Renderer did not reach expected state');
}
async function open(binding,{locale='zh-CN',dark=false}={}) {
  const dom = new JSDOM(html,{url:'https://fixture.invalid/',runScripts:'outside-only',pretendToBeVisual:true});
  const w=dom.window;
  w.matchMedia=()=>({matches:dark,addEventListener() {},removeEventListener() {}});
  Object.defineProperty(w.navigator,'language',{value:locale});
  if(binding)w.go={main:{App:binding}};
  evaluateBuiltEntry(w,js);
  const root=w.document.getElementById('app').shadowRoot;
  await until(()=>root?.querySelector('#kernel-title'));
  const queryButton=()=>root.querySelector('.km-field-engine + .km-field-action-align button');
  const select=(e,value)=>{e.value=value;e.dispatchEvent(new w.Event('change',{bubbles:true}));};
  return {w,root,queryButton,select,close:()=>dom.window.close()};
}
test('HTML entry reports missing native host; no fabricated catalog or installed counts', async t=>{
  const u=await open(null,{locale:'en-US',dark:true});t.after(u.close);
  assert.equal(u.w.document.documentElement.lang,'en');
  assert.equal(u.w.document.getElementById('app').dataset.theme,'dark');
  assert.match(u.root.querySelector('[role=status]').textContent,/Wails desktop/);
  assert.equal(u.queryButton().disabled,true);
  assert.equal(u.root.querySelector('.km-summary-number').textContent,'—');
});
test('Fetch button, engine change, stale response, beta opt-in, offline error and retry',async t=>{
  const calls=[];let oldResolve;let offline=false;let pendingCount=0;
  const u=await open({ ListKernelVersions(kernel){ calls.push(kernel);
    if (++pendingCount===1)return new Promise(r=>oldResolve=r);
    if(offline)return Promise.reject(new Error('fixture offline'));
    return Promise.resolve([row(kernel,'beta-2',true)]);
  }});t.after(u.close);
  const family=u.root.querySelector('#km-family-select'),version=u.root.querySelector('#km-version-select');
  u.queryButton().click();await until(()=>calls.length===1);
  u.select(family,'camoucat');await until(()=>!u.queryButton().disabled);
  u.queryButton().click();await until(()=>version.options.length===2);
  oldResolve([row('fingerprint-chromium','stale')]);await delay(20);
  assert.equal(version.value,'');assert.deepEqual([...version.options].map(o=>o.value),['','beta-2']);
  u.select(version,'beta-2');await until(()=>version.value==='beta-2');
  offline=true;u.queryButton().click();await until(()=>u.root.querySelector('[role=alert]'));
  assert.match(u.root.querySelector('[role=alert]').textContent,/fixture offline/);assert.equal(version.disabled,true);
  offline=false;u.queryButton().click();await until(()=>version.options.length===2&&!u.root.querySelector('[role=alert]'));
  assert.deepEqual(calls,['fingerprint-chromium','camoucat','camoucat','camoucat']);
});
