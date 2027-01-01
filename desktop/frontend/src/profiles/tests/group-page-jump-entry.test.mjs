// Exercises the production Vite/Wails entry, not a replacement table.
import {evaluateBuiltEntry} from '../../../tests/evaluate-built-entry.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM} from 'jsdom';

const html=await fs.readFile('dist/index.html','utf8'),loader=new JSDOM(html);
const js=await fs.readFile(path.join('dist',loader.window.document.querySelector('script[type=module]').getAttribute('src')),'utf8');
loader.window.close();
async function until(fn){for(let i=0;i<200;i++){if(fn())return;await delay(10)}assert.fail('Expected view missing')}
const gid=n=>n.toString(16).padStart(32,'0');
const fixtures=n=>Array.from({length:n},(_,i)=>({id:gid(i+1),name:'Project '+String(i+1).padStart(2,'0'),revision:1}));
const windowFor=(id,groupId)=>({id:gid(1000+id),groupId,name:'Window '+id,revision:1,family:'chromium',version:'158.0.0.1',kernelDigest:'a'.repeat(64),favorite:false,remark:'',archived:false});
function open(t,language='en-US'){
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=dom.window;
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
  Object.defineProperty(w.navigator,'language',{value:language});
  let groups=fixtures(27),profiles=[windowFor(1,gid(21)),windowFor(2,gid(21)),windowFor(3,gid(22))],pending,fail=false,reads=0,writes=0,hold=false;
  const read=()=>({groups:[...groups],profiles:[...profiles],consistency:'atomic'});
  w.go={main:{App:{ListKernelVersions:async()=>[],
    GetPreviewProfileSnapshot:async()=>{reads++;if(fail)throw Error('PRIVATE synthetic read failure');if(hold)return new Promise(r=>pending=()=>r(read()));return read();},
    CreatePreviewGroup(){writes++;throw Error('unexpected write');},RenamePreviewGroup(){writes++;throw Error('unexpected write');},
    CreatePreviewProfile(){writes++;throw Error('unexpected write');}}}};
  evaluateBuiltEntry(w,js);t.after(()=>dom.window.close());
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s),qa=s=>[...root.querySelectorAll(s)];
  const input=()=>q('.ob-rec-group-jump input'),form=()=>q('.ob-rec-group-jump');
  const set=(field,value)=>{Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(field,value);field.dispatchEvent(new w.Event('input',{bubbles:true}))};
  const submit=()=>form().dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
  const go=async(value)=>{set(input(),value);await delay(0);submit();await delay(0)};
  return {w,root,q,qa,input,form,set,submit,go,
    names:()=>qa('tbody tr th').map(n=>n.textContent.trim()),
    counts:()=>qa('tbody tr').map(row=>row.querySelectorAll('td')[1]?.textContent.trim()),
    setRows:n=>{groups=fixtures(n);profiles=profiles.filter(p=>groups.some(g=>g.id===p.groupId))},
    setFail:v=>{fail=v},setHold:v=>{hold=v},pending:()=>pending,release:()=>{const p=pending;pending=undefined;hold=false;p();},
    readCount:()=>reads,writeCount:()=>writes};
}

test('Old project paginator direct jump: real groups, stable counts/order, exact local page, filtering, refresh and clamp',async t=>{
  const u=open(t);
  await until(()=>u.q('[data-shell-route=groups]'));u.q('[data-shell-route=groups]').click();
  await until(()=>u.input()&&!u.input().disabled&&u.names().length===10);
  assert.equal(u.input().value,'1');assert.equal(u.input().getAttribute('inputmode'),'numeric');
  assert.match(u.form().textContent,/Jump to page/);
  assert.deepEqual(u.names(),fixtures(10).map(g=>g.name));const initialReads=u.readCount();
  // Invalid submissions never change the current visible rows or ask native
  // services for another "page". Field remains correctable and announced.
  for(const value of ['0','4','-1','1.2','1e0','9007199254740992','x','']){
    await u.go(value);await until(()=>u.input().getAttribute('aria-invalid')==='true');
    assert.equal(u.names()[0],'Project 01');assert.match(u.q('.ob-rec-group-jump-error').textContent,/Enter a valid page number/);
  }
  await u.go('3');await until(()=>u.names()[0]==='Project 21');
  assert.deepEqual(u.names(),fixtures(27).slice(20).map(g=>g.name));
  assert.deepEqual(u.counts(),['2','1','0','0','0','0','0']);assert.equal(u.input().value,'3');
  assert.equal(u.input().hasAttribute('aria-invalid'),false);
  assert.equal(u.readCount(),initialReads);assert.equal(u.writeCount(),0);
  // Explicit refresh holds existing page while the new count is unconfirmed;
  // the direct page control must not accept an old/stale requested page.
  u.setHold(true);u.q('[aria-label=Refresh]').click();await until(()=>u.pending()&&u.input().disabled);
  assert.equal(u.input().value,'');assert.equal(u.input().placeholder,'—');
  u.release();await until(()=>!u.input().disabled&&u.input().value==='3');
  assert.equal(u.names()[0],'Project 21');
  // A shrink is clamped to the last valid page of the fresh data.
  u.setRows(15);u.q('[aria-label=Refresh]').click();await until(()=>!u.input().disabled&&u.names()[0]==='Project 11');
  assert.equal(u.input().value,'2');assert.equal(u.names().length,5);assert.match(u.q('.ob-rec-footer').textContent,/Page 2 \/ 2/);
  // Existing page-size changes reset the jump target and page bounds.
  const size=u.q('.ob-rec-footer select');size.value='20';size.dispatchEvent(new u.w.Event('change',{bubbles:true}));
  await until(()=>u.names().length===15&&u.input().value==='1');
  await u.go('2');await until(()=>u.input().getAttribute('aria-invalid')==='true');
  size.value='10';size.dispatchEvent(new u.w.Event('change',{bubbles:true}));
  await until(()=>u.names().length===10&&u.input().value==='1'&&!u.input().hasAttribute('aria-invalid'));
  await u.go('2');await until(()=>u.names()[0]==='Project 11');
  // Search resets to page 1 and invalidates any unsubmitted text even if
  // the new filtered list has the same page count.
  u.set(u.input(),'2');const search=u.q('.ob-rec-group-search input');u.set(search,'Project 1');await until(()=>u.names()[0]==='Project 10');
  assert.equal(u.input().value,'1');assert.deepEqual(u.names(),fixtures(15).slice(9).map(g=>g.name));
  u.set(search,'no match');await until(()=>u.names().length===0&&u.input().disabled);assert.equal(u.input().value,'');
  assert.match(u.q('.ob-rec-footer').textContent,/Total 0/);assert.equal(u.writeCount(),0);
});

test('No fresh project inventory means no jump; group details do not reuse project-list coordinates',async t=>{
  const u=open(t);
  await until(()=>u.q('[data-shell-route=groups]'));u.q('[data-shell-route=groups]').click();
  await until(()=>u.input()&&!u.input().disabled);
  await u.go('3');await until(()=>u.names()[0]==='Project 21');
  u.setFail(true);u.q('[aria-label=Refresh]').click();await until(()=>u.root.textContent.includes('Refresh failed')&&u.input().disabled);
  assert.equal(u.input().value,'');assert.equal(u.input().placeholder,'—');assert.doesNotMatch(u.root.innerHTML,/PRIVATE synthetic/);
  u.submit();assert.equal(u.names()[0],'Project 21');u.setFail(false);
  u.q('[aria-label=Refresh]').click();await until(()=>!u.input().disabled&&u.input().value==='3');
  const detail=[...u.q('tbody tr').querySelectorAll('button')].find(b=>b.textContent==='View details');detail.click();
  await until(()=>u.root.textContent.includes('Project 21')&&u.q('.ob-rec-tabs')&&u.names().length===2);
  assert.equal(u.input(),null);assert.deepEqual(u.names().map(n=>n.match(/Window \d+/)?.[0]),['Window 1','Window 2']);assert.equal(u.writeCount(),0);
});

for(const [locale,label,go] of [['zh-CN','跳转页数至','跳转'],['ru-RU','Перейти к странице','Перейти']]){
  test('Project jump keyboard-reachable form and pointer submit localized '+locale,async t=>{
    const u=open(t,locale);await until(()=>u.q('[data-shell-route=groups]'));u.q('[data-shell-route=groups]').click();
    await until(()=>u.input()&&!u.input().disabled);
    assert.equal(u.form().querySelector('label').textContent,label);
    assert.equal(u.form().querySelector('button').textContent,go);
    assert.equal(u.form().querySelector('label').htmlFor,u.input().id);assert.equal(u.input().getAttribute('aria-label'),label);
    assert.equal(u.form().querySelector('button').type,'submit');
    u.input().focus();assert.equal(u.root.activeElement,u.input());
    u.set(u.input(),'2');await delay(0);u.form().querySelector('button').click();await until(()=>u.names()[0]==='Project 11');assert.equal(u.input().value,'2');assert.equal(u.writeCount(),0);
  });
}
