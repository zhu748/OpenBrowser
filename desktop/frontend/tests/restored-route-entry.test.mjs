import {evaluateBuiltEntry} from './evaluate-built-entry.mjs';
// Exercise the actual production entry, Wails JS wrappers and workbench routing
// with synthetic in-memory native methods. No external services, file chooser,
// local data, browser processes, credentials or native runtime are involved.
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM,VirtualConsole} from 'jsdom';
import {selected as migrationSelection} from '../src/migration/tests/fixture-data.mjs';

const html=await fs.readFile('dist/index.html','utf8');
const parsed=new JSDOM(html);
const asset=parsed.window.document.querySelector('script[type=module]')?.getAttribute('src');
assert(asset,'Production entry must contain the built module');
const js=await fs.readFile(path.join('dist',asset),'utf8');
parsed.window.close();

const time='2027-01-01T00:00:00Z',nextTime='2027-01-01T00:01:00Z';
const digest='a'.repeat(64),extensionToken='e'.repeat(32),accountID='b'.repeat(32),templateID='c'.repeat(32);
const installed=[{kernel:'fingerprint-chromium',tag:'150.0.1.2',sha256:digest,state:'verified',prereleaseKnown:true,prerelease:false}];
const extension=(importedAt='0001-01-01T00:00:00Z',source='zip')=>({id:digest,sha256:digest,source,
  metadata:{name:'Synthetic extension',version:'1.2.3',manifestVersion:3,declaredPermissions:{permissions:['storage'],optionalPermissions:[],hostPermissions:[],optionalHostPermissions:[],contentScriptMatches:[]}},
  fileCount:3,sizeBytes:1024,importedAt});
const account=(extra={})=>({id:accountID,label:'Display label',platform:'Platform name',remark:'Local note',revision:1,createdAt:time,updatedAt:time,...extra});
const template=(extra={})=>({id:templateID,name:'Local reference',remark:'Reference note',family:'chromium',version:'150.0.1.2',kernelDigest:digest,
  preferences:{schema:1,uiLanguage:'unchanged',uiTheme:'unchanged'},generationStatus:'not-checked',revision:1,createdAt:time,updatedAt:time,...extra});
const receipt=(recordName,record)=>({[recordName]:record,conflict:false,durabilityUncertain:false});

function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};}
async function until(pred,label='Expected renderer state'){
  for(let i=0;i<200;i++){if(pred())return;await delay(10);}
  assert.fail(label);
}
function fixture(overrides={}){
  const calls=[];
  const unexpected=()=>{throw Error('Unexpected native method in synthetic fixture')};
  const defaults={
    ListProfiles:async()=>[],ListGroups:async()=>[],CreatePreviewProfile:unexpected,ListInstalledKernels:async()=>installed,
    ListPreviewExtensions:async()=>[],SelectPreviewExtension:unexpected,CommitPreviewExtensionImport:unexpected,CancelPreviewExtensionImport:unexpected,
    SelectPreviewMigrationPlan:unexpected,ListPreviewAccounts:async()=>[],CreatePreviewAccount:unexpected,UpdatePreviewAccount:unexpected,
    ListPreviewTemplates:async()=>[],GetPreviewTemplate:unexpected,CreatePreviewTemplate:unexpected,UpdatePreviewTemplate:unexpected
  };
  const binding=Object.fromEntries(Object.entries({...defaults,...overrides}).map(([name,fn])=>[
    name,(...args)=>{calls.push([name,...args]);return fn(...args);}
  ]));
  return {binding,calls,writes:()=>calls.filter(([name])=>!name.startsWith('List')&&!name.startsWith('Get'))};
}
async function open(t,binding,{locale='en-US',dark=false}={}){
  const errors=[];
  const console=new VirtualConsole();console.on('jsdomError',e=>errors.push(e));
  const dom=new JSDOM(html,{url:'https://fixture.invalid/',runScripts:'outside-only',pretendToBeVisual:true,virtualConsole:console});
  const w=dom.window;
  w.matchMedia=()=>({matches:dark,addEventListener(){},removeEventListener(){}});
  Object.defineProperty(w.navigator,'language',{value:locale});
  if(binding)w.go={main:{App:binding}};
  evaluateBuiltEntry(w,js);
  const root=w.document.getElementById('app').shadowRoot,q=s=>root.querySelector(s);
  await until(()=>q('#kernel-title')&&q('[data-shell-route=kernels]')?.getAttribute('aria-current')==='page','Kernel entry did not mount');
  t.after(()=>{w.close();assert.deepEqual(errors,[],'Unexpected production-entry runtime errors')});
  function click(button){assert(button,'Button missing');assert(!button.disabled,'Disabled action: '+button.textContent);button.click();}
  function button(scope,label){return [...q(scope).querySelectorAll('button')].find(b=>b.textContent.trim()===label||b.getAttribute('aria-label')===label);}
  function setInput(selector,value){
    const input=q(selector);assert(input,selector);
    const proto=input.tagName==='TEXTAREA'?w.HTMLTextAreaElement.prototype:w.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,'value').set.call(input,value);
    input.dispatchEvent(new w.Event('input',{bubbles:true}));
  }
  const route=async(name,page)=>{
    const routeButton=q('[data-shell-route='+name+']');
    click(routeButton);
    await until(()=>q(page)&&!q(page).closest('[hidden]')&&routeButton.getAttribute('aria-current')==='page','Sidebar did not show '+name);
  };
  const menu=async(name,page)=>{
    click(q('.ob-shell-menu-trigger'));
    await until(()=>q('[data-shell-route='+name+']'));
    click(q('[data-shell-route='+name+']'));
    await until(()=>q(page)&&!q(page).closest('[hidden]')&&q('.ob-shell-menu-trigger').getAttribute('aria-current')==='page'&&!q('[role=menu]'),'Workspace menu did not show '+name);
  };
  const locked=async(page)=>{
    await until(()=>q('.ob-shell-menu-trigger').disabled,'Navigation was not locked');
    assert(q(page),page+' should remain mounted');
    const controls=[...root.querySelectorAll('button[data-shell-route],.ob-shell-menu-trigger,.ob-shell-create,[data-stat=profiles]')];
    assert(controls.length>7);
    for(const b of controls){
      assert(b.disabled,'Navigation action enabled while busy: '+b.textContent);
      b.click(); // The normal DOM action must not navigate away or open a draft.
    }
    await delay(25);assert(q(page),page+' was left while busy');
    assert(!q('[role=menu]'));
  };
  const unlocked=async()=>{await until(()=>!q('.ob-shell-menu-trigger').disabled&&![...root.querySelectorAll('button[data-shell-route]')].some(b=>b.disabled)&&!q('[data-stat=profiles]').disabled&&(!binding?.CreatePreviewProfile||!binding?.ListInstalledKernels||!q('.ob-shell-create').disabled),'Navigation stayed locked after native work concluded');};
  return {w,root,q,click,button,setInput,route,menu,locked,unlocked};
}
function automationDisabled(u){
  const items=[...u.root.querySelectorAll('.ob-shell-automation .ob-shell-navitem')];
  assert.equal(items.length,7);
  for(const name of ['Synchronizer','AI Agent','Template Hub','Task Management','My Templates','Skills']){
    const b=items.find(x=>x.getAttribute('aria-label')?.startsWith(name+' ·'));
    assert(b,name+' is not in the legacy automation navigation');
    assert(b.disabled,name+' must remain unavailable');
    assert.equal(b.getAttribute('data-shell-route'),null,name+' must not alias a restored metadata route');
    b.click();
  }
  // The safe loopback API status page is an independent already-restored route,
  // not a substitute automation engine.
  assert(items.find(b=>b.getAttribute('data-shell-route')==='localapi'));
}
// Page selectors resolve the actual mounted workspace panels.
const page={ext:'.ob-ext',migration:'.ob-migration',account:'.ob-account-page',template:'.ob-tpl-page'};

test('Production shell routes mount only their intended metadata page; automation templates never alias window references',async t=>{
  const f=fixture(),u=await open(t,f.binding,{dark:true});
  const routeCalls=()=>f.calls.filter(([name])=>['ListPreviewExtensions','ListPreviewAccounts','ListPreviewTemplates','ListInstalledKernels'].includes(name));
  assert.equal(u.w.document.getElementById('app').dataset.theme,'dark');
  assert.deepEqual(routeCalls(),[],'Opening the entry must not read unvisited route metadata');
  automationDisabled(u);assert.equal(u.q('[data-shell-route=kernels]').getAttribute('aria-current'),'page');
  await u.route('extensions',page.ext);
  await until(()=>u.button(page.ext,'Local Upload')&&!u.button(page.ext,'Local Upload').disabled);
  assert.match(u.q(page.ext+' h1').textContent,/Local Extension Inventory/);
  assert.deepEqual(routeCalls(),[['ListPreviewExtensions']]);assert.deepEqual(f.writes(),[]);
  await u.route('accounts',page.account);
  await until(()=>u.q('.ob-ac-empty-card'));
  assert.match(u.q(page.account+' h1').textContent,/Platform Accounts/i);
  assert(!u.q(page.ext));
  assert.deepEqual(routeCalls(),[['ListPreviewExtensions'],['ListPreviewAccounts']]);assert.deepEqual(f.writes(),[]);
  await u.menu('migration',page.migration);
  assert.match(u.q('#ob-mi-title').textContent,/Legacy data migration dry-run/);
  assert(!u.q(page.account));assert.deepEqual(f.writes(),[]);
  await u.menu('windowtemplates',page.template);
  await until(()=>u.button(page.template,'Create Template')&&!u.button(page.template,'Create Template').disabled);
  assert.match(u.q(page.template+' h1').textContent,/Window Configuration References/);
  assert.deepEqual(routeCalls(),[['ListPreviewExtensions'],['ListPreviewAccounts'],['ListPreviewTemplates']]);
  assert(!u.q(page.migration));automationDisabled(u);assert(u.q(page.template));assert.deepEqual(f.writes(),[]);
});

test('Extension native staged chooser, review, commit and cancellation each lock all workbench navigation',async t=>{
  let rows=[],pick=deferred(),commit=deferred(),cancel=deferred(),read=deferred(),awaitRead=false;
  const f=fixture({ListPreviewExtensions:()=>awaitRead?read.promise:Promise.resolve(rows),SelectPreviewExtension:()=>pick.promise,CommitPreviewExtensionImport:()=>commit.promise,CancelPreviewExtensionImport:()=>cancel.promise});
  const u=await open(t,f.binding);
  await u.route('extensions',page.ext);
  await until(()=>u.button(page.ext,'Local Upload')&&!u.button(page.ext,'Local Upload').disabled);
  u.click(u.button(page.ext,'Local Upload'));await until(()=>u.button(page.ext,'Choose ZIP / XPI file'));
  await u.locked(page.ext);assert.deepEqual(f.writes(),[]);
  u.click(u.button(page.ext,'Choose ZIP / XPI file'));
  await until(()=>f.writes().length===1);
  assert.deepEqual(f.writes(),[['SelectPreviewExtension','file']]);await u.locked(page.ext);
  pick.resolve({cancelled:false,token:extensionToken,extension:extension()});
  await until(()=>u.button(page.ext,'Import to inventory'));
  await u.locked(page.ext);
  assert.match(u.q('[role=dialog]').textContent,/Declared permissions/);
  assert.match(u.q('[role=dialog]').textContent,/storage/);assert.deepEqual(f.writes(),[['SelectPreviewExtension','file']]);
  const confirm=u.button(page.ext,'Import to inventory');u.click(confirm);confirm.click();
  await until(()=>f.writes().length===2);await u.locked(page.ext);
  rows=[extension(time)];awaitRead=true;commit.resolve({extension:rows[0],duplicate:false,durabilityUncertain:false});
  await until(()=>f.calls.filter(c=>c[0]==='ListPreviewExtensions').length>=2);await u.locked(page.ext);
  awaitRead=false;read.resolve(rows);
  await until(()=>u.q(page.ext+' tbody tr')&&u.q(page.ext).textContent.includes('Imported into the local inventory'));
  await u.unlocked();assert.deepEqual(f.writes(),[['SelectPreviewExtension','file'],['CommitPreviewExtensionImport',extensionToken]]);
  // A second explicit directory selection is canceled, not committed.
  pick=deferred();u.click(u.button(page.ext,'Local Upload'));await until(()=>u.button(page.ext,'Choose extension folder'));
  u.click(u.button(page.ext,'Choose extension folder'));await u.locked(page.ext);
  const token2='f'.repeat(32);pick.resolve({cancelled:false,token:token2,extension:extension(undefined,'directory')});
  await until(()=>u.button(page.ext,'Import to inventory'));u.click(u.button(page.ext,'Cancel'));
  await until(()=>f.writes().length===4);await u.locked(page.ext);cancel.resolve();
  await until(()=>!u.q('[role=dialog]'));await u.unlocked();
  assert.deepEqual(f.writes(),[['SelectPreviewExtension','file'],['CommitPreviewExtensionImport',extensionToken],['SelectPreviewExtension','directory'],['CancelPreviewExtensionImport',token2]]);
  await u.route('accounts',page.account);assert(!u.q(page.ext));
});

test('Migration route requires explicit offline-snapshot acknowledgment and yields read-only review',async t=>{
  const scan=deferred();
  const f=fixture({SelectPreviewMigrationPlan:()=>scan.promise});
  const u=await open(t,f.binding);
  await u.menu('migration',page.migration);
  const confirm=u.q('#ob-mi-confirm'),submit=u.q(page.migration+' button[type=submit]');
  assert(submit.disabled);submit.click();assert.deepEqual(f.writes(),[]);
  confirm.click();await until(()=>!submit.disabled);assert.deepEqual(f.writes(),[]);
  u.click(submit);submit.click();await until(()=>f.writes().length===1);
  assert.deepEqual(f.writes(),[['SelectPreviewMigrationPlan',true]]);await u.locked(page.migration);
  scan.resolve(migrationSelection());
  await until(()=>u.q('.ob-mi-result'));await u.unlocked();
  assert.match(u.q('.ob-mi-result').textContent,/Read-only review plan returned · Application unavailable/);
  assert.match(u.q('.ob-mi-result').textContent,/Group 1/);
  assert.equal(u.q('#ob-mi-confirm').checked,false);
  assert(u.q(page.migration+' button[type=submit]').disabled);
  assert(![...u.q(page.migration).querySelectorAll('button')].some(b=>/^(Apply|Import)/.test(b.textContent.trim())&&!b.disabled));
  await u.route('accounts',page.account);assert(!u.q(page.migration));
  await u.menu('migration',page.migration);assert(!u.q('.ob-mi-result'));assert.deepEqual(f.writes(),[['SelectPreviewMigrationPlan',true]]);
});

test('Account route creates and updates only metadata through explicit saves and locks navigation through read-back',async t=>{
  let rows=[],write=deferred(),read=deferred(),awaitRead=false;
  const f=fixture({ListPreviewAccounts:()=>awaitRead?read.promise:Promise.resolve(rows),CreatePreviewAccount:()=>write.promise,UpdatePreviewAccount:()=>write.promise});
  const u=await open(t,f.binding);
  await u.route('accounts',page.account);await until(()=>u.q('.ob-ac-empty-card'));
  u.click(u.button(page.account,'Add Account'));await until(()=>u.q('#ob-ac-label'));
  assert.equal(u.root.querySelectorAll('.ob-ac-fields input,.ob-ac-fields textarea').length,3);
  assert(!u.q('.ob-ac-fields input[type=password]'));
  assert.deepEqual(f.writes(),[]);
  u.setInput('#ob-ac-platform','Platform name');u.setInput('#ob-ac-label','Display label');u.setInput('#ob-ac-remark','Local note');
  const save=u.button('.ob-account-editor','Save');assert.deepEqual(f.writes(),[]);
  u.click(save);save.click();await until(()=>f.writes().length===1);await u.locked('.ob-account-editor');
  assert.deepEqual(f.writes(),[['CreatePreviewAccount','Display label','Platform name','Local note']]);
  rows=[account()];awaitRead=true;write.resolve(receipt('account',rows[0]));
  await until(()=>f.calls.filter(c=>c[0]==='ListPreviewAccounts').length>=2);await u.locked('.ob-account-editor');
  awaitRead=false;read.resolve(rows);
  await until(()=>u.q(page.account+' tbody tr'));await u.unlocked();
  assert.match(u.q(page.account+' tbody').textContent,/Display label/);
  write=deferred();read=deferred();
  u.click(u.button(page.account,'Edit'));await until(()=>u.q('#ob-ac-label')?.value==='Display label');
  u.setInput('#ob-ac-remark','Updated note');
  await until(()=>!u.button('.ob-account-editor','Save').disabled);u.click(u.button('.ob-account-editor','Save'));
  await until(()=>f.writes().length===2);await u.locked('.ob-account-editor');
  assert.deepEqual(f.writes(),[['CreatePreviewAccount','Display label','Platform name','Local note'],['UpdatePreviewAccount',accountID,1,'Display label','Platform name','Updated note']]);
  rows=[account({remark:'Updated note',revision:2,updatedAt:nextTime})];awaitRead=true;write.resolve(receipt('account',rows[0]));
  await until(()=>f.calls.filter(c=>c[0]==='ListPreviewAccounts').length>=3);await u.locked('.ob-account-editor');
  awaitRead=false;read.resolve(rows);await until(()=>u.q(page.account+' tbody')?.textContent.includes('Updated note'));await u.unlocked();
  await u.route('extensions',page.ext);assert(!u.q(page.account));
});

test('Window template route explicit verified reference selection and revision-specific update never enable automation',async t=>{
  let rows=[],inventory=deferred(),write=deferred(),details=deferred(),read=deferred(),awaitRead=false;
  const f=fixture({ListPreviewTemplates:()=>awaitRead?read.promise:Promise.resolve(rows),ListInstalledKernels:()=>inventory.promise,CreatePreviewTemplate:()=>write.promise,GetPreviewTemplate:()=>details.promise,UpdatePreviewTemplate:()=>write.promise});
  const u=await open(t,f.binding);
  await u.menu('windowtemplates',page.template);
  await until(()=>u.button(page.template,'Create Template')&&!u.button(page.template,'Create Template').disabled);
  assert.deepEqual(f.writes(),[]);
  u.click(u.button(page.template,'Create Template'));
  await until(()=>f.calls.some(([n])=>n==='ListInstalledKernels'));await u.locked(page.template);
  inventory.resolve(installed);await until(()=>u.q('[role=dialog] select')?.options.length===2);
  const selector=u.q('[role=dialog] select');
  assert.equal(selector.value,'');assert(u.button(page.template,'Save Reference').disabled);
  const fields=[...u.q('[role=dialog]').querySelectorAll('input,textarea')];assert.equal(fields.length,2);
  u.setInput('#'+fields[0].id,'Local reference');u.setInput('#'+fields[1].id,'Reference note');
  await delay(20);assert(u.button(page.template,'Save Reference').disabled);assert.deepEqual(f.writes(),[]);
  selector.value='chromium:'+digest;selector.dispatchEvent(new u.w.Event('change',{bubbles:true}));
  await until(()=>!u.button(page.template,'Save Reference').disabled);
  const save=u.button(page.template,'Save Reference');u.click(save);save.click();
  await until(()=>f.writes().length===1);await u.locked(page.template);
  assert.deepEqual(f.writes(),[['CreatePreviewTemplate','Local reference','Reference note','chromium','150.0.1.2',digest]]);
  rows=[template()];awaitRead=true;write.resolve(receipt('template',rows[0]));
  await until(()=>f.calls.filter(c=>c[0]==='ListPreviewTemplates').length>=2);await u.locked(page.template);
  awaitRead=false;read.resolve(rows);
  await until(()=>u.q(page.template+' li')&&!u.q('[role=dialog]'));await u.unlocked();
  assert(!u.button(page.template,'Open New Window Draft').disabled);assert(u.button(page.template,'Delete').disabled);assert(u.button(page.template,'Import Window File').disabled);
  automationDisabled(u);assert(u.q(page.template));
  write=deferred();read=deferred();u.click(u.button(page.template,'Edit Reference'));
  await until(()=>f.calls.some(([n])=>n==='GetPreviewTemplate'));await u.locked(page.template);
  assert.deepEqual(f.calls.filter(([n])=>n==='GetPreviewTemplate'),[['GetPreviewTemplate',templateID]]);
  details.resolve(rows[0]);await until(()=>u.q('[role=dialog] input'));
  const note=u.q('[role=dialog] textarea');u.setInput('#'+note.id,'Updated reference');
  await until(()=>!u.button(page.template,'Save Reference').disabled);u.click(u.button(page.template,'Save Reference'));
  await until(()=>f.writes().length===2);await u.locked(page.template);
  assert.deepEqual(f.writes(),[['CreatePreviewTemplate','Local reference','Reference note','chromium','150.0.1.2',digest],['UpdatePreviewTemplate',templateID,1,'Local reference','Updated reference','chromium','150.0.1.2',digest]]);
  assert.equal(f.calls.filter(([n])=>n==='ListInstalledKernels').length,1,'Keeping a stored reference must not claim installed availability');
  rows=[template({remark:'Updated reference',revision:2,updatedAt:nextTime})];awaitRead=true;write.resolve(receipt('template',rows[0]));
  await until(()=>f.calls.filter(c=>c[0]==='ListPreviewTemplates').length>=3);await u.locked(page.template);
  awaitRead=false;read.resolve(rows);
  await until(()=>u.q(page.template+' li')?.textContent.includes('Updated reference')&&!u.q('[role=dialog]'));await u.unlocked();
  assert.match(u.q(page.template+' li').textContent,/generation not checked/);
  await u.route('accounts',page.account);assert(!u.q(page.template));
});

test('Absent and partial native bridge cannot fabricate records or invoke incomplete mutation services',async t=>{
  for(const binding of [undefined,{
    // A stray mutation method or incomplete select/commit service must not
    // activate a control when the rest of its native contract is missing.
    SelectPreviewExtension:()=>assert.fail('unexpected native chooser'),
    CommitPreviewExtensionImport:()=>assert.fail('unexpected native commit'),
    CreatePreviewAccount:()=>assert.fail('unexpected account mutation'),
    CreatePreviewTemplate:()=>assert.fail('unexpected template mutation')
  }]){
    const u=await open(t,binding);
    await u.route('extensions',page.ext);await until(()=>u.q(page.ext).textContent.includes('Native extension inventory is unavailable'));
    assert(u.button(page.ext,'Local Upload').disabled);assert(u.button(page.ext,'Add Google Extension').disabled);assert.match(u.q('.ob-ext-footer').textContent,/Total —/);
    await u.route('accounts',page.account);await until(()=>u.q(page.account).textContent.includes('service unavailable'));
    assert(u.button(page.account,'Add Account').disabled);assert(u.button(page.account,'Export Data').disabled);assert.match(u.q('.ob-ac-footer').textContent,/Total —/);assert(!u.q('.ob-ac-empty-card'));
    await u.menu('migration',page.migration);assert(u.q('#ob-mi-confirm').disabled);assert(u.q(page.migration+' button[type=submit]').disabled);
    assert.match(u.q(page.migration).textContent,/Desktop snapshot selection service is unavailable/);
    await u.menu('windowtemplates',page.template);await until(()=>u.q(page.template).textContent.includes('Native template catalog is unavailable'));
    assert(u.button(page.template,'Create Template').disabled);assert(u.button(page.template,'Import Window File').disabled);
    assert(!u.q(page.template+' li'));automationDisabled(u);
  }
});

test('Read-only native route methods remain independently available without enabling incomplete mutations',async t=>{
  const calls=[];
  const unavailable=()=>{calls.push('unexpected');throw Error('Incomplete native service must not be invoked')};
  const u=await open(t,{
    ListPreviewExtensions:async()=>{calls.push('extension list');return [extension(time)]},
    SelectPreviewExtension:unavailable,CommitPreviewExtensionImport:unavailable, // No cancel service
    ListPreviewAccounts:async()=>{calls.push('account list');return [account()]},
    ListPreviewTemplates:async()=>{calls.push('template list');return [template()]},
    CreatePreviewTemplate:unavailable,UpdatePreviewTemplate:unavailable // No installed inventory or detail service
  });
  await u.route('extensions',page.ext);await until(()=>u.q(page.ext+' tbody tr'));
  assert(u.button(page.ext,'Local Upload').disabled);
  assert.match(u.q(page.ext+' tbody').textContent,/Not installed/);
  u.click(u.button(page.ext,'Extension details'));await until(()=>u.q('[role=dialog]'));
  assert.match(u.q('[role=dialog]').textContent,/Synthetic extension/);
  u.click(u.button(page.ext,'Close'));await until(()=>!u.q('[role=dialog]'));
  await u.route('accounts',page.account);await until(()=>u.q(page.account+' tbody tr'));
  assert(u.button(page.account,'Add Account').disabled);assert(u.button(page.account,'Edit').disabled);
  await u.menu('windowtemplates',page.template);await until(()=>u.q(page.template+' li'));
  assert(u.button(page.template,'Create Template').disabled);assert(u.button(page.template,'Edit Reference').disabled);
  await u.menu('migration',page.migration);assert(u.q('#ob-mi-confirm').disabled);
  assert.deepEqual(calls,['extension list','account list','template list']);
});
