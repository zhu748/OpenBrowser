/** Actual isolated React page in a synthetic DOM, no native/browser install claims. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';

const fixture=fileURLToPath(new URL('./fixture.tsx',import.meta.url));
const built=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry:fixture,formats:['iife'],name:'ExtensionFixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(built)?built[0]:built).output.find(x=>x.type==='chunk').code;
const token='f'.repeat(32);
const hash=n=>n.toString(16).padStart(64,'0');
const timestamp='2027-01-01T12:00:00.123456789Z';
const pendingTime='0001-01-01T00:00:00Z';
const makeRecord=(n,extra={})=>({id:hash(n),sha256:hash(n),source:'zip',metadata:{name:'Fixture extension '+n,version:'1.2.3',description:'Only a fixture',
  manifestVersion:3,declaredPermissions:{permissions:['storage','tabs'],optionalPermissions:['cookies'],hostPermissions:['https://example.invalid/*'],optionalHostPermissions:[],contentScriptMatches:['https://example.invalid/*']}},fileCount:3,sizeBytes:1024,importedAt:timestamp,...extra});
const candidate=(n,extra={})=>makeRecord(n,{importedAt:pendingTime,...extra});
function setup(t,props){
  const dom=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w=dom.window;w.eval(bundle);
  const root=w.document.querySelector('#app').shadowRoot;
  const render=next=>w.renderExtensionFixture(next);
  t.after(()=>{w.unmountExtensionFixture();w.close()});
  render(props);
  return {root,w,render,unmount:()=>w.unmountExtensionFixture(),q:s=>root.querySelector(s),buttons:()=>Array.from(root.querySelectorAll('button')),
    click:label=>{const b=Array.from(root.querySelectorAll('button')).find(x=>x.textContent.trim()===label||x.getAttribute('aria-label')===label);assert(b,label);assert(!b.disabled,label+' should be enabled');b.click();}};
}
async function until(fn){for(let i=0;i<200;i++){if(fn())return;await delay(10);}assert.fail('extension view failed to reach expected state');}
function button(u,label){return u.buttons().find(x=>x.textContent.trim()===label||x.getAttribute('aria-label')===label);}
const openUpload=async(u)=>{await until(()=>button(u,'Local Upload')&&!button(u,'Local Upload').disabled);u.click('Local Upload');await until(()=>button(u,'Choose ZIP / XPI file'));};
function bindingFor(rows=[],extra={}){
  return {ListPreviewExtensions:async()=>rows,SelectPreviewExtension:async()=>({cancelled:true}),
    CommitPreviewExtensionImport:async()=>{throw Error('unexpected commit')},CancelPreviewExtensionImport:async()=>{throw Error('unexpected cancel')},...extra};
}

test('Unavailable native binding is not a fake installed list; partial import service disabled',async t=>{
  const u=setup(t,{locale:'en'});
  await until(()=>u.root.textContent.includes('Native extension inventory is unavailable.'));
  assert.match(u.q('.ob-ext-footer').textContent,/Total —/);
  assert.equal(u.q('tbody').children.length,0);
  assert(button(u,'Local Upload').disabled);
  assert(!button(u,'Add Google Extension').disabled);
  u.render({locale:'en',binding:{ListPreviewExtensions:async()=>[makeRecord(1)]}});
  await until(()=>u.q('tbody tr'));
  assert(button(u,'Local Upload').disabled);
  assert.match(u.q('tbody').textContent,/Not installed/);
});

test('Validated inventory preserves original columns/pagination with all unsupported operations disabled',async t=>{
  const rows=Array.from({length:12},(_,i)=>makeRecord(i+1,{path:'/private/source/never-display',pluginIcon:'<img src=x>'}));
  const u=setup(t,{locale:'en',binding:bindingFor(rows)});
  await until(()=>u.q('tbody')?.children.length===10);
  assert.match(u.q('h1').textContent,/Local Extension Inventory/);
  assert.equal(u.q('thead tr').children.length,6);
  assert.match(u.q('.ob-ext-footer').textContent,/Total 12/);
  assert(!button(u,'Add Google Extension').disabled);
  assert(!button(u,'Pin to toolbar (unavailable)').disabled);
  for(const label of ['Assign to profiles (unavailable)','Check for updates (unavailable)'])assert(button(u,label).disabled,label);
  assert(u.q('tbody input[type=checkbox]').disabled);
  assert.doesNotMatch(u.root.innerHTML,/private\/source|pluginIcon/);
  u.click('Next page');await until(()=>u.q('tbody')?.children.length===2);
  assert.match(u.q('tbody').textContent,/Fixture extension 12/);
  u.click('Previous page');await until(()=>u.q('tbody')?.children.length===10);
  u.click('Extension details');await until(()=>u.q('[role=dialog]'));
  assert.match(u.q('[role=dialog]').textContent,/Declared permissions/);
  assert.match(u.q('[role=dialog]').textContent,/https:\/\/example.invalid/);
  assert.equal(u.q('[role=dialog] a'),null);
  u.click('Close');await until(()=>!u.q('[role=dialog]'));
});

test('Native select then explicit review; plain text permission declaration, exact token-only commit once',async t=>{
  let rows=[],finishSelect,calls=[],busy=[],reads=0;
  const selected=candidate(7,{metadata:{...candidate(7).metadata,name:'<img src=x onerror=alert(1)>',description:'<script>never execute</script>'}});
  const b=bindingFor([],{
    ListPreviewExtensions:async()=>{reads++;return rows;},
    SelectPreviewExtension:(...args)=>{calls.push(['select',...args]);return new Promise(resolve=>{finishSelect=resolve;});},
    CommitPreviewExtensionImport:async(...args)=>{calls.push(['commit',...args]);const committed={...selected,importedAt:timestamp};rows=[committed];return {extension:committed,duplicate:false,durabilityUncertain:false};},
    CancelPreviewExtensionImport:async(...args)=>{calls.push(['cancel',...args]);}
  });
  const u=setup(t,{locale:'en',binding:b,onMutationBusyChange:value=>busy.push(value)});
  await openUpload(u);
  assert.deepEqual(busy,[true]);assert.deepEqual(calls,[]);
  u.click('Choose ZIP / XPI file');await until(()=>finishSelect);
  assert.deepEqual(calls,[['select','file']]);
  finishSelect({cancelled:false,token,extension:selected});
  await until(()=>button(u,'Import to inventory'));
  const review=u.q('[role=dialog]');
  assert.match(review.textContent,/Declared permissions/);
  assert.match(review.textContent,/not be installed, executed, enabled/);
  assert.match(review.textContent,/<img src=x onerror=alert\(1\)>/);
  assert.equal(review.querySelector('img'),null);assert.equal(review.querySelector('script'),null);
  assert.doesNotMatch(review.innerHTML,new RegExp(token));
  assert.deepEqual(calls,[['select','file']]);
  const confirm=button(u,'Import to inventory');confirm.click();confirm.click();
  await until(()=>u.q('tbody tr')&&u.root.textContent.includes('Imported into the local inventory'));
  assert.deepEqual(calls,[['select','file'],['commit',token]]);
  assert.deepEqual(busy,[true,false]);assert(reads>=2);
});

test('Folder review cancellation uses token once; canceled native chooser does not commit/cancel',async t=>{
  const calls=[],busy=[];let first=true;
  const b=bindingFor([],{
    SelectPreviewExtension:async(...args)=>{calls.push(['select',...args]);if(first){first=false;return {cancelled:false,token,extension:candidate(8,{source:'directory'})};}return {cancelled:true};},
    CancelPreviewExtensionImport:async(...args)=>{calls.push(['cancel',...args]);}
  });
  const u=setup(t,{locale:'en',binding:b,onMutationBusyChange:v=>busy.push(v)});
  await openUpload(u);u.click('Choose extension folder');await until(()=>button(u,'Import to inventory'));
  u.q('[role=dialog]').dispatchEvent(new u.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  await until(()=>!u.q('[role=dialog]'));
  assert.deepEqual(calls,[['select','directory'],['cancel',token]]);
  await openUpload(u);u.click('Choose ZIP / XPI file');await until(()=>!u.q('[role=dialog]'));
  assert.deepEqual(calls,[['select','directory'],['cancel',token],['select','file']]);
  assert.deepEqual(busy,[true,false,true,false]);
});

test('Malformed selected metadata cancels only its known token and never imports',async t=>{
  const calls=[];
  const b=bindingFor([],{
    SelectPreviewExtension:async kind=>{calls.push(['select',kind]);const bad=candidate(9);bad.metadata.declaredPermissions=null;return {cancelled:false,token,extension:bad};},
    CancelPreviewExtensionImport:async value=>{calls.push(['cancel',value]);}
  });
  const u=setup(t,{locale:'en',binding:b});await openUpload(u);u.click('Choose ZIP / XPI file');
  await until(()=>u.q('[role=alert]')?.textContent.includes('could not be verified'));
  assert.deepEqual(calls,[['select','file'],['cancel',token]]);
  assert(!button(u,'Import to inventory'));
  assert(!button(u,'Local Upload').disabled);
});

test('Unknown commit never retries or cancels; re-observes inventory and session block survives navigation',async t=>{
  const calls=[],busy=[];let reads=0,rows=[];
  const selected=candidate(10);
  const b=bindingFor([],{
    ListPreviewExtensions:async()=>{reads++;return rows;},
    SelectPreviewExtension:async kind=>{calls.push(['select',kind]);return {cancelled:false,token,extension:selected};},
    CommitPreviewExtensionImport:async value=>{calls.push(['commit',value]);rows=[{...selected,importedAt:timestamp}];throw Error('/private/secret transport interrupted');},
    CancelPreviewExtensionImport:async value=>{calls.push(['cancel',value]);}
  });
  const props={locale:'en',binding:b,onMutationBusyChange:v=>busy.push(v)};
  const u=setup(t,props);await openUpload(u);u.click('Choose ZIP / XPI file');await until(()=>button(u,'Import to inventory'));u.click('Import to inventory');
  await until(()=>u.q('[role=alert]')?.textContent.includes('import result is unknown')&&u.q('tbody tr'));
  assert.deepEqual(calls,[['select','file'],['commit',token]]);assert(reads>=2);
  assert(button(u,'Local Upload').disabled);assert.doesNotMatch(u.root.innerHTML,/private\/secret/);
  assert.deepEqual(busy,[true,false]);
  u.unmount();u.render(props);await until(()=>u.q('tbody tr'));
  assert(button(u,'Local Upload').disabled);assert.deepEqual(calls,[['select','file'],['commit',token]]);
});

test('Unknown native picker and cancellation do not replay on transport failures',async t=>{
  let picks=0;
  const failed=bindingFor([],{SelectPreviewExtension:async()=>{picks++;throw Error('secret source path');}});
  const u=setup(t,{locale:'en',binding:failed});await openUpload(u);u.click('Choose ZIP / XPI file');
  await until(()=>u.q('[role=alert]')?.textContent.includes('selection result could not be verified'));
  assert.equal(picks,1);assert(button(u,'Local Upload').disabled);assert.doesNotMatch(u.root.innerHTML,/secret source path/);
  const calls=[];
  const v=setup(t,{locale:'en',binding:bindingFor([],{SelectPreviewExtension:async()=>({cancelled:false,token,extension:candidate(11)}),CancelPreviewExtensionImport:async value=>{calls.push(value);throw Error('/private/path');}})});
  await openUpload(v);v.click('Choose extension folder');await until(()=>button(v,'Import to inventory'));
  const cancel=button(v,'Cancel');cancel.click();cancel.click();
  await until(()=>v.q('[role=alert]')?.textContent.includes('cancellation result is unknown'));
  assert.deepEqual(calls,[token]);assert(button(v,'Local Upload').disabled);assert.doesNotMatch(v.root.innerHTML,/private\/path/);
});

test('Durability uncertain result is reported without replay; duplicate reported distinctly',async t=>{
  for(const duplicate of [false,true]){
    let rows=[],commits=0;const selected=candidate(20,{source:'xpi'});
    const u=setup(t,{locale:'en',binding:bindingFor([],{
      ListPreviewExtensions:async()=>rows,
      SelectPreviewExtension:async()=>({cancelled:false,token,extension:selected}),
      CommitPreviewExtensionImport:async value=>{assert.equal(value,token);commits++;const extension={...selected,source:duplicate?'directory':'xpi',importedAt:timestamp};rows=[extension];return {extension,duplicate,durabilityUncertain:!duplicate};}
    })});
    await openUpload(u);u.click('Choose ZIP / XPI file');await until(()=>button(u,'Import to inventory'));u.click('Import to inventory');
    await until(()=>u.q('tbody tr')&&u.root.textContent.includes(duplicate?'No duplicate was created':'disk durability is unconfirmed'));
    assert.equal(commits,1);
  }
});

test('Malformed list invalidates observation and rejects partial rows and private error strings',async t=>{
  let stale=false;const b=bindingFor([],{ListPreviewExtensions:async()=>stale?[makeRecord(1),{id:'bad'}]:[makeRecord(1)]});
  const u=setup(t,{locale:'en',binding:b});await until(()=>u.q('tbody tr'));
  stale=true;u.click('Refresh');await until(()=>u.q('[role=alert]')?.textContent.includes('Previously observed'));
  assert.equal(u.q('tbody').children.length,1);assert(button(u,'Local Upload').disabled);
  const v=setup(t,{locale:'en',binding:bindingFor([],{ListPreviewExtensions:async()=>[makeRecord(2),{id:'/private/path'}]})});
  await until(()=>v.q('[role=alert]')?.textContent.includes('Could not read'));
  assert.equal(v.q('tbody').children.length,0);assert.match(v.q('.ob-ext-footer').textContent,/Total —/);assert.doesNotMatch(v.root.innerHTML,/private\/path/);
});

test('Route destruction cancels a staged candidate once and never imports',async t=>{
  const calls=[];
  const b=bindingFor([],{
    SelectPreviewExtension:async()=>({cancelled:false,token,extension:candidate(21)}),
    CancelPreviewExtensionImport:async value=>{calls.push(value);}
  });
  const u=setup(t,{locale:'en',binding:b});await openUpload(u);u.click('Choose extension folder');await until(()=>button(u,'Import to inventory'));
  u.unmount();await until(()=>calls.length===1);assert.deepEqual(calls,[token]);
});

test('zh/en/ru localized list and dark theme retain local scope',async t=>{
  const b=bindingFor([makeRecord(2)]);
  const u=setup(t,{locale:'zh-CN',binding:b});await until(()=>u.q('tbody tr'));
  assert.match(u.q('h1').textContent,/已安装扩展/);assert.match(u.q('tbody').textContent,/尚未安装/);
  u.w.setExtensionFixtureTheme('dark');assert.equal(u.w.document.getElementById('app').dataset.theme,'dark');
  u.render({locale:'ru-RU',binding:b});await until(()=>u.q('h1').textContent.includes('Локальный каталог'));
  assert.match(u.q('tbody').textContent,/Не установлено/);
  u.render({locale:'en-US',binding:b});await until(()=>u.q('h1').textContent.includes('Local Extension Inventory'));
});

test('Mismatched native committed record is unknown, not accepted or replayed',async t=>{
  let commits=0,cancels=0,reads=0;
  const chosen=candidate(30);
  const u=setup(t,{locale:'en',binding:bindingFor([],{
    ListPreviewExtensions:async()=>{reads++;return [];},
    SelectPreviewExtension:async()=>({cancelled:false,token,extension:chosen}),
    CommitPreviewExtensionImport:async()=>{commits++;return {extension:makeRecord(31),duplicate:false,durabilityUncertain:false};},
    CancelPreviewExtensionImport:async()=>{cancels++;}
  })});
  await openUpload(u);u.click('Choose ZIP / XPI file');await until(()=>button(u,'Import to inventory'));u.click('Import to inventory');
  await until(()=>u.q('[role=alert]')?.textContent.includes('import result is unknown'));
  assert.equal(commits,1);assert.equal(cancels,0);assert(reads>=2);assert.equal(u.q('tbody').children.length,0);assert(button(u,'Local Upload').disabled);
});
