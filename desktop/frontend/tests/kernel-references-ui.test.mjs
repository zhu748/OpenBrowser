import {evaluateBuiltEntry} from './evaluate-built-entry.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM} from 'jsdom';
const dist=process.env.OPENBROWSER_REFERENCE_TEST_DIST??'dist';
const html=await fs.readFile(path.join(dist,'index.html'),'utf8');
const boot=new JSDOM(html);
const js=await fs.readFile(path.join(dist,boot.window.document.querySelector('script[type=module]').getAttribute('src')),'utf8');boot.window.close();
const kernel='fingerprint-chromium',tag='150.0.1.0',sha='a'.repeat(64),other='b'.repeat(64);
const ready=(sha256=sha)=>({status:'ready',kernel,tag,sha256,counts:{active:0,archived:2}});
async function until(fn){for(let i=0;i<400;i++){if(fn())return;await delay(10)}assert.fail('Expected state missing')}
test('Production entry reference query is explicit, exact, bounded and discards stale/malformed results',async t=>{
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});t.after(()=>dom.window.close());
  const w=dom.window;w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});Object.defineProperty(w.navigator,'language',{value:'en-US'});
  let reads=0, answer;const calls=[];
  w.go={main:{App:{
    ListKernelVersions:async()=>[],
    ListInstalledKernels:async()=>{reads++;return [{kernel,tag,sha256:sha,state:'verified'},{kernel,tag,sha256:other,state:'verified'},{kernel,tag:'150.0.2.0',sha256:'c'.repeat(64),state:'corrupt'}]},
    BeginKernelInstall(){throw Error('Unexpected install')},GetKernelInstallStatus(){throw Error('Unexpected poll')},CancelKernelInstall(){throw Error('Unexpected cancel')},
    GetPreviewKernelReferences:(...args)=>{calls.push(args);return new Promise(r=>{answer=r})}
  }}};
  evaluateBuiltEntry(w,js);
  const root=w.document.getElementById('app').shadowRoot,find=q=>root.querySelector(q),button=name=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===name);
  const chooser=()=>find('#km-capability-generation'), check=()=>button('Check local window references'), report=()=>find('.km-reference-report')?.textContent??'';
  await until(()=>chooser());
  assert.equal(chooser().options.length,3);assert(check().disabled);assert.equal(calls.length,0);
  function select(digest){const e=chooser();e.value=Array.from(e.options).find(o=>o.value.endsWith(digest)).value;e.dispatchEvent(new w.Event('change',{bubbles:true}))}
  select(sha);await until(()=>!check().disabled);assert.equal(calls.length,0);
  check().click();await until(()=>calls.length===1);assert.deepEqual(calls[0],[kernel,tag,sha]);assert(check().disabled);
  answer(ready());await until(()=>report().includes('Archived metadata: 2'));
  assert.match(report(),/Active metadata: 0/);assert.match(report(),/Zero does not mean safe to remove/);assert.match(report(),/Backups, templates, running processes/);
  check().click();await until(()=>calls.length===2);
  button('Refresh').click();await until(()=>reads>=2&&!button('Refresh').disabled);
  answer(ready());await until(()=>!check().disabled);
  assert.equal(report(),'');
  select(other);await until(()=>!check().disabled);
  check().click();await until(()=>calls.length===3);assert.deepEqual(calls[2],[kernel,tag,other]);
  answer(ready(sha));await until(()=>report().includes('References unavailable'));
  assert.doesNotMatch(report(),/Active metadata: 0/);
  check().click();await until(()=>calls.length===4);
  answer({status:'busy'});await until(()=>report().includes('operation is busy'));
  check().click();await until(()=>calls.length===5);
  answer({status:'ready',kernel,tag,sha256:other,counts:{active:10001,archived:0}});
  await until(()=>report().includes('References unavailable'));
  assert.doesNotMatch(report(),/10001|Active metadata:/);
  check().click();await until(()=>calls.length===6);
  answer({status:'changed'});await until(()=>report().includes('state changed'));
  find('[data-shell-route=profiles]').click();await until(()=>find('.preview-panel').hidden);
  find('[data-shell-route=kernels]').click();await until(()=>!find('.preview-panel').hidden&&!check().disabled);
  assert.equal(report(),'');assert.equal(calls.length,6);
});
