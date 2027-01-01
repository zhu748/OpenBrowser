import {evaluateBuiltEntry} from '../../../tests/evaluate-built-entry.mjs';
// The built React/Wails entry is the caller's actual UI. Native responses here
// are controlled fixtures, not a real-browser page or a native desktop test.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM} from 'jsdom';
const html=await fs.readFile('dist/index.html','utf8');
const d=new JSDOM(html);const js=await fs.readFile(path.join('dist',d.window.document.querySelector('script[type=module]').getAttribute('src')),'utf8');d.window.close();
async function until(check){for(let i=0;i<150;i++){if(check())return;await delay(10)}assert.fail('Expected view missing')}
const fixture=(id,name,openBlankPage=false)=>({id:id.repeat(32),name,groupId:'',family:'chromium',version:'158.0.0.1',kernelDigest:'d'.repeat(64),revision:7,archived:false,favorite:false,remark:'Local note',openBlankPage});
function open(t,App){
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  w.go={main:{App:{ListKernelVersions:async()=>[],...App}}};evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s);
  const blank=name=>[...root.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='Request blank page at startup · '+name);
  return {root,q,blank};
}
test('per-profile startup request uses exact CAS, locks re-read and resets on explicit next edit',async t=>{
  const profile=fixture('a','First'),peer=fixture('b','Second',true);let rows=[profile,peer],calls=[],finishWrite,finishRead,hold=false;
  const u=open(t,{GetPreviewProfileSnapshot:async()=>hold?new Promise(resolve=>{finishRead=()=>resolve({consistency:'atomic',profiles:rows,groups:[]})}):{consistency:'atomic',profiles:rows,groups:[]},
    SetPreviewProfileOpenBlankPage(id,revision,wanted){calls.push([id,revision,wanted]);return new Promise(resolve=>{finishWrite=()=>{rows=rows.map(p=>p.id===id?{...p,revision:revision+1,openBlankPage:wanted}:p);hold=true;resolve({profile:{...rows[0],dataDirId:'/private/fixture'},durabilityUncertain:false})}})},
    StartPreviewProfile(){throw Error('must not launch while saving')},StopPreviewProfile(){throw Error('must not stop')}
  });
  await until(()=>u.q('[data-shell-route=profiles]'));u.q('[data-shell-route=profiles]').click();await until(()=>u.blank('First')&&!u.blank('First').disabled);
  assert.equal(u.blank('First').getAttribute('aria-pressed'),'false');assert.equal(u.blank('Second').getAttribute('aria-pressed'),'true');assert.match(u.blank('First').title,/next launch only/);
  u.blank('First').click();u.blank('First').click();await until(()=>finishWrite&&u.q('[data-shell-route=kernels]').disabled);assert.deepEqual(calls,[[profile.id,7,true]]);assert.equal(u.blank('First').getAttribute('aria-pressed'),'false');assert(u.blank('Second').disabled);
  finishWrite();await until(()=>finishRead);assert(u.q('[data-shell-route=kernels]').disabled);assert.equal(u.blank('First').getAttribute('aria-pressed'),'false');hold=false;finishRead();await until(()=>u.blank('First')?.getAttribute('aria-pressed')==='true'&&!u.q('[data-shell-route=kernels]').disabled);
  assert.match(u.root.textContent,/Startup page request saved and reread/);assert.doesNotMatch(u.root.innerHTML,/private\/fixture/);assert.deepEqual(rows[1],peer);
  finishWrite=finishRead=undefined;u.blank('First').click();await until(()=>finishWrite&&calls.length===2);assert.deepEqual(calls[1],[profile.id,8,false]);finishWrite();await until(()=>finishRead);hold=false;finishRead();await until(()=>u.blank('First')?.getAttribute('aria-pressed')==='false'&&!u.q('[data-shell-route=kernels]').disabled);assert.deepEqual(rows[0],{...profile,revision:9});assert.deepEqual(rows[1],peer);
});
test('malformed or missing startup preference does not become a default or an available mutation',async t=>{
  let writes=0;const row=fixture('c','Unknown');delete row.openBlankPage;
  const u=open(t,{GetPreviewProfileSnapshot:async()=>({consistency:'atomic',profiles:[row],groups:[]}),SetPreviewProfileOpenBlankPage(){writes++}});
  await until(()=>u.q('[data-shell-route=profiles]'));u.q('[data-shell-route=profiles]').click();await until(()=>u.q('.ob-records')&&u.root.textContent.match(/unavailable|could not|not available/i));assert.equal(u.blank('Unknown'),undefined);assert.equal(writes,0);
});
