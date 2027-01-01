import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';
const entry=fileURLToPath(new URL('./fixture.tsx',import.meta.url));
const result=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry,formats:['iife'],name:'TemplateFixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(result)?result[0]:result).output.find(x=>x.type==='chunk').code;
const id='a'.repeat(32),sha='a'.repeat(64),sha2='b'.repeat(64),firefox='c'.repeat(64);
const time='2027-01-01T00:00:00.123456789Z',later='2027-01-01T01:00:00Z';
const template=(extra={})=>({id,name:'Local reference',remark:'Keep preferences',family:'chromium',version:'150.0.1.2',kernelDigest:sha,
  preferences:{schema:1,uiLanguage:'unchanged',uiTheme:'unchanged'},generationStatus:'not-checked',revision:1,createdAt:time,updatedAt:time,...extra});
const installed=[
  {kernel:'fingerprint-chromium',tag:'150.0.1.2',sha256:sha,state:'verified',prereleaseKnown:true,prerelease:false},
  {kernel:'fingerprint-chromium',tag:'150.0.1.3',sha256:sha2,state:'verified',prereleaseKnown:true,prerelease:false},
  {kernel:'camoucat',tag:'v159.0-beta.54',sha256:firefox,state:'verified',prereleaseKnown:true,prerelease:true},
  {kernel:'fingerprint-chromium',tag:'150.0.1.4',sha256:'d'.repeat(64),state:'corrupt',error:'/private/secret/error'}
];
async function until(fn){for(let i=0;i<200;i++){if(fn())return;await delay(10);}assert.fail('reference page did not reach expected state');}
function setup(t,props){
  const dom=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w=dom.window;w.eval(bundle);const root=w.document.querySelector('#app').shadowRoot;
  const render=p=>w.renderTemplateFixture(p);render(props);
  t.after(()=>{w.unmountTemplateFixture();w.close();});
  const buttons=()=>Array.from(root.querySelectorAll('button'));const button=label=>buttons().find(b=>b.textContent.trim()===label||b.getAttribute('aria-label')===label);
  return {root,w,render,unmount:()=>w.unmountTemplateFixture(),q:s=>root.querySelector(s),button,
    click:label=>{const b=button(label);assert(b,label);assert(!b.disabled,label+' should be enabled');b.click();},
    field:label=>{const lab=Array.from(root.querySelectorAll('label')).find(l=>l.textContent.trim()===label);return lab?root.querySelector('#'+CSSescape(lab.htmlFor)):null;}};
}
function CSSescape(id){return id.replace(/[^a-zA-Z0-9_-]/g,x=>'\\'+x);}
function setField(u,el,value){assert(el);const proto=el.tagName==='TEXTAREA'?u.w.HTMLTextAreaElement.prototype:u.w.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto,'value').set.call(el,value);el.dispatchEvent(new u.w.Event('input',{bubbles:true}));}
function select(u,el,value){assert(el);el.value=value;el.dispatchEvent(new u.w.Event('change',{bubbles:true}));}
const mutation=(r,extra={})=>({template:r,conflict:false,durabilityUncertain:false,...extra});
function binding(rows=[],extra={}){return {ListPreviewTemplates:async()=>rows,GetPreviewTemplate:async()=>rows[0],ListInstalledKernels:async()=>installed,...extra};}
async function openCreate(u){await until(()=>u.button('Create Template')&&!u.button('Create Template').disabled);u.click('Create Template');await until(()=>u.q('[role=dialog] select')?.options.length>1);}
async function openEdit(u){await until(()=>u.button('Edit Reference')&&!u.button('Edit Reference').disabled);u.click('Edit Reference');await until(()=>u.field('Template name'));}
test('No fake template records or active unsupported controls if host is unavailable',async t=>{
  const u=setup(t,{locale:'en'});await until(()=>u.root.textContent.includes('Native template catalog is unavailable'));
  assert.equal(u.q('li'),null);assert(u.button('Create Template').disabled);assert(u.button('Import Window File').disabled);
  u.render({locale:'en',binding:{ListPreviewTemplates:async()=>[template({path:'/private/path',script:'never execute'})]}});
  await until(()=>u.q('li'));assert(u.button('Edit Reference').disabled);assert(u.button('Apply Template').disabled);assert(u.button('Delete').disabled);
  assert.match(u.q('li').textContent,/generation not checked/);assert.doesNotMatch(u.root.innerHTML,/private\/path|never execute/);
});
test('Create requires explicit exact verified installed selection; unchanged prefs and token-free native args',async t=>{
  let rows=[],calls=[],busy=[];
  const b=binding([],{
    ListPreviewTemplates:async()=>rows,
    CreatePreviewTemplate:async(...args)=>{calls.push(args);const r=template({name:args[0],remark:args[1],family:args[2],version:args[3],kernelDigest:args[4]});rows=[r];return mutation(r);}
  });
  const u=setup(t,{locale:'en',binding:b,onMutationBusyChange:v=>busy.push(v)});await openCreate(u);
  assert.deepEqual(busy,[true]);assert.equal(u.q('[role=dialog] select').options.length,4);assert.equal(u.q('[role=dialog] select').value,'');
  assert(u.button('Save Reference').disabled);assert.match(u.q('[role=dialog]').textContent,/Unchanged \(preserve existing preference\)/);assert.match(u.q('[role=dialog]').textContent,/does not write browser settings/);
  setField(u,u.field('Template name'),'  New local template  ');setField(u,u.field('Remark'),'Metadata only');
  await delay(10);assert(u.button('Save Reference').disabled);
  select(u,u.q('[role=dialog] select'),'chromium:'+sha2);await until(()=>!u.button('Save Reference').disabled);
  assert.match(u.q('.ob-tpl-ref-summary').textContent,new RegExp(sha2));
  const save=u.button('Save Reference');save.click();save.click();
  await until(()=>u.q('li')?.textContent.includes('New local template')&&!u.q('[role=dialog]'));
  assert.deepEqual(calls,[['New local template','Metadata only','chromium','150.0.1.3',sha2]]);
  assert.deepEqual(busy,[true,false]);
});
test('Metadata-only edit reads fresh revision, retains stored ref without inventory verification',async t=>{
  let rows=[template()],gets=[],updates=[],checks=0;
  const current=template({name:'Current name',revision:2,updatedAt:later});
  const b=binding(rows,{ListPreviewTemplates:async()=>rows,GetPreviewTemplate:async value=>{gets.push(value);return current;},
    ListInstalledKernels:async()=>{checks++;throw Error('should not verify retained reference');},
    UpdatePreviewTemplate:async(...args)=>{updates.push(args);const r={...current,name:args[2],remark:args[3],revision:3};rows=[r];return mutation(r);}
  });
  const u=setup(t,{locale:'en',binding:b});await openEdit(u);
  assert.equal(u.field('Template name').value,'Current name');assert.deepEqual(gets,[id]);assert.equal(checks,0);
  assert.match(u.q('[role=dialog]').textContent,/availability has not been checked/);assert(u.button('Save Reference').disabled);
  setField(u,u.field('Remark'),'New local note');await until(()=>!u.button('Save Reference').disabled);u.click('Save Reference');
  await until(()=>!u.q('[role=dialog]')&&u.q('li').textContent.includes('New local note'));
  assert.deepEqual(updates,[[id,2,'Current name','New local note','chromium','150.0.1.2',sha]]);assert.equal(checks,0);
});
test('Same-family reference change requires verified inventory; no family change or arbitrary flags',async t=>{
  let rows=[template()],updates=[];
  const b=binding(rows,{ListPreviewTemplates:async()=>rows,UpdatePreviewTemplate:async(...args)=>{updates.push(args);const r=template({version:args[5],kernelDigest:args[6],revision:2,updatedAt:later});rows=[r];return mutation(r);}});
  const u=setup(t,{locale:'en',binding:b});await openEdit(u);u.click('View verified installed generations');
  await until(()=>u.q('[role=dialog] select')?.options.length===3);
  assert.doesNotMatch(u.q('[role=dialog] select').textContent,/Firefox/);
  assert(u.button('Save Reference').disabled);
  select(u,u.q('[role=dialog] select'),'chromium:'+sha2);await until(()=>!u.button('Save Reference').disabled);u.click('Save Reference');
  await until(()=>u.q('li')?.textContent.includes('150.0.1.3')&&!u.q('[role=dialog]'));
  assert.deepEqual(updates,[[id,1,'Local reference','Keep preferences','chromium','150.0.1.3',sha2]]);
});
test('Unavailable or invalid verified inventory never allows selecting a new reference',async t=>{
  for(const rows of [[{...installed[0],state:'corrupt'}],[{...installed[0],sha256:'invalid'}]]){
    let creates=0;
    const u=setup(t,{locale:'en',binding:binding([],{ListInstalledKernels:async()=>rows,CreatePreviewTemplate:async()=>{creates++;}})});
    await until(()=>u.button('Create Template')&&!u.button('Create Template').disabled);u.click('Create Template');
    await until(()=>u.q('[role=dialog]')?.textContent.includes(rows[0].state==='corrupt'?'No verified installed generation':'Installed inventory could not be verified'));
    setField(u,u.field('Template name'),'Valid name');await delay(10);assert(u.button('Save Reference').disabled);assert.equal(creates,0);
    u.click('Cancel');await until(()=>!u.q('[role=dialog]'));
  }
});
test('Stale optimistic revision returns authoritative current row; no mutation replay',async t=>{
  let rows=[template()],calls=[];
  const b=binding(rows,{ListPreviewTemplates:async()=>rows,UpdatePreviewTemplate:async(...args)=>{calls.push(args);const current=template({name:'Modified elsewhere',revision:3,updatedAt:later});rows=[current];return mutation(current,{conflict:true});}});
  const u=setup(t,{locale:'en',binding:b});await openEdit(u);setField(u,u.field('Template name'),'Proposed local name');await until(()=>!u.button('Save Reference').disabled);u.click('Save Reference');
  await until(()=>u.root.textContent.includes('No update was applied')&&u.q('li')?.textContent.includes('Modified elsewhere'));
  assert.equal(calls.length,1);
});
test('Unknown create never replays and blocks until explicit successful refresh',async t=>{
  let rows=[],calls=[],reads=0;
  const b=binding([],{ListPreviewTemplates:async()=>{reads++;return rows;},CreatePreviewTemplate:async(...args)=>{calls.push(args);rows=[template({name:args[0],remark:args[1]})];throw Error('/private/secret path');}});
  const props={locale:'en',binding:b};const u=setup(t,props);await openCreate(u);setField(u,u.field('Template name'),'Uncertain reference');setField(u,u.field('Remark'),'Keep preferences');select(u,u.q('[role=dialog] select'),'chromium:'+sha);
  await until(()=>!u.button('Save Reference').disabled);u.click('Save Reference');
  await until(()=>u.root.textContent.includes('mutation result could not be confirmed')&&u.q('li')?.textContent.includes('Uncertain reference'));
  assert(buttonDisabled(u,'Create Template'));assert.equal(calls.length,1);assert(reads>=2);assert.doesNotMatch(u.root.innerHTML,/private\/secret/);
  u.unmount();u.render(props);await until(()=>u.q('li'));
  assert(buttonDisabled(u,'Create Template'));u.click('Refresh List');await until(()=>!buttonDisabled(u,'Create Template'));
  assert(u.root.textContent.includes('previous mutation was not replayed'));assert.equal(calls.length,1);
});
function buttonDisabled(u,label){return u.button(label)?.disabled;}
test('Durability-uncertain receipt is not retried and displayed as uncertain, not normal save',async t=>{
  let rows=[],count=0;
  const b=binding([],{ListPreviewTemplates:async()=>rows,CreatePreviewTemplate:async(...args)=>{count++;const r=template({name:args[0],remark:args[1]});rows=[r];return mutation(r,{durabilityUncertain:true});}});
  const u=setup(t,{locale:'en',binding:b});await openCreate(u);setField(u,u.field('Template name'),'Durable?');setField(u,u.field('Remark'),'Keep preferences');select(u,u.q('[role=dialog] select'),'chromium:'+sha);
  await until(()=>!buttonDisabled(u,'Save Reference'));u.click('Save Reference');
  await until(()=>u.root.textContent.includes('disk durability is unconfirmed')&&u.q('li'));
  assert.equal(count,1);assert(buttonDisabled(u,'Create Template'));
});
test('Malformed list/get, unsupported prefs, URL labels and mismatched result remain fail closed',async t=>{
  const bad=template({preferences:{schema:1,uiLanguage:'en',uiTheme:'unchanged'}});
  const u=setup(t,{locale:'en',binding:binding([bad],{CreatePreviewTemplate:async()=>{throw Error('unexpected');}})});
  await until(()=>u.root.textContent.includes('Could not read'));assert.equal(u.q('li'),null);assert(buttonDisabled(u,'Create Template'));
  const v=setup(t,{locale:'en',binding:binding([template()],{GetPreviewTemplate:async()=>({...template(),generationStatus:'verified'}),UpdatePreviewTemplate:async()=>{throw Error('unexpected');}})});
  await until(()=>v.button('Edit Reference')&&!buttonDisabled(v,'Edit Reference'));v.click('Edit Reference');await until(()=>v.root.textContent.includes('Could not read the actual reference'));assert.equal(v.q('[role=dialog]'),null);
  let writes=0,rows=[];
  const z=setup(t,{locale:'en',binding:binding([],{ListPreviewTemplates:async()=>rows,CreatePreviewTemplate:async()=>{writes++;return mutation(template({name:'Unexpected receipt'}));}})});
  await openCreate(z);select(z,z.q('[role=dialog] select'),'chromium:'+sha);
  setField(z,z.field('Template name'),'https://private.invalid');await delay(15);assert(buttonDisabled(z,'Save Reference'));
  setField(z,z.field('Template name'),'Allowed');await until(()=>!buttonDisabled(z,'Save Reference'));z.click('Save Reference');
  await until(()=>z.root.textContent.includes('mutation result could not be confirmed'));assert.equal(writes,1);assert.equal(z.q('li'),null);
});
test('zh/en/ru and dark/light preserve local metadata-only scope',async t=>{
  const b=binding([template()]);
  const u=setup(t,{locale:'zh-CN',binding:b});await until(()=>u.q('li'));assert.match(u.q('h1').textContent,/窗口配置参考/);assert.match(u.q('li').textContent,/内核状态未检查/);
  u.w.setTemplateFixtureTheme('dark');assert.equal(u.w.document.getElementById('app').dataset.theme,'dark');
  u.render({locale:'ru-RU',binding:b});await until(()=>u.q('h1').textContent.includes('Справочные конфигурации'));
  assert.match(u.q('li').textContent,/ядро не проверено/);
  u.w.setTemplateFixtureTheme('light');u.render({locale:'en-US',binding:b});await until(()=>u.q('h1').textContent.includes('Window Configuration References'));
});
