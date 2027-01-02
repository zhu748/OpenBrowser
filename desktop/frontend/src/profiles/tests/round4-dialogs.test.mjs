import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';

const entry=fileURLToPath(new URL('./round4-fixture.tsx',import.meta.url));
const result=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry,formats:['iife'],name:'Round4Fixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(result)?result[0]:result).output.find(x=>x.type==='chunk').code;
async function until(fn){for(let i=0;i<150;i++){if(fn()){await delay(10);if(fn())return;}else await delay(10);}assert.fail('Expected dialog state missing');}
function setup(t){
  const d=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w=d.window;
  w.eval(bundle);
  t.after(()=>{w.unmountRound4();w.close();});
  return {w,doc:w.document,button:name=>[...w.document.querySelectorAll('button')].find(b=>b.textContent===name)};
}
const setValue=(w,el,value)=>{
  const proto=el.tagName==='SELECT'?w.HTMLSelectElement.prototype:w.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto,'value').set.call(el,value);
  el.dispatchEvent(new w.Event('input',{bubbles:true}));
  el.dispatchEvent(new w.Event('change',{bubbles:true}));
};

const sha='a'.repeat(64);
const sha2='b'.repeat(64);
const baseRow={id:'p1',name:'Profile 1',groupId:'',family:'chromium',version:'158.0.8127.107',kernelDigest:sha,revision:1,archived:false};

test('TabsDialog preserves cookie attributes on import and rejects malformed cookies',async t=>{
  const {w,doc,button}=setup(t);
  let imported=null;
  const binding={
    ListPreviewProfileTabs:async()=>[],
    OpenPreviewProfileTab:async()=>({id:'t1',url:'http://127.0.0.1/',title:'ok'}),
    ClosePreviewProfileTab:async()=>{},
    ExportPreviewProfileCookies:async()=>[],
    ImportPreviewProfileCookies:async(_id,cookies)=>{imported=cookies;}
  };
  w.renderTabs(binding,baseRow,'en');
  await until(()=>button('Import cookies'));
  const input=doc.querySelector('input[type=file]');
  const payload=[{name:'sid',value:'v1',domain:'example.test',path:'/app',expires:1900000000,httpOnly:true,secure:true,session:false,sameSite:'Lax'}];
  const goodFile={size:100,text:async()=>JSON.stringify(payload)};
  Object.defineProperty(input,'files',{configurable:true,value:[goodFile]});
  input.dispatchEvent(new w.Event('change',{bubbles:true}));
  await until(()=>imported!==null);
  assert.equal(JSON.stringify(imported),JSON.stringify(payload));

  const badFile={size:100,text:async()=>JSON.stringify([{name:'x',value:'1',domain:'example.test',sameSite:'Bogus'}])};
  Object.defineProperty(input,'files',{configurable:true,value:[badFile]});
  input.dispatchEvent(new w.Event('change',{bubbles:true}));
  await until(()=>[...doc.querySelectorAll('[role=status]')].some(el=>el.textContent?.includes('malformed')));
  assert.equal(imported.length,1);
});

test('ExtensionsDialog shows close button when empty and renders missing assigned IDs',async t=>{
  const {w,doc,button}=setup(t);
  let saved=null;
  const bindingEmpty={
    ListPreviewExtensions:async()=>[],
    SetPreviewProfileExtensions:async(_id,_rev,ids)=>{saved=ids;}
  };
  w.renderExtensions(bindingEmpty,baseRow,'en');
  await until(()=>button('Close'));
  assert(doc.body.textContent.includes('no imported packages'));

  w.unmountRound4();
  w.renderExtensions(bindingEmpty,{...baseRow,extensionIds:[sha2]},'en');
  await until(()=>doc.querySelector('input[type=checkbox]'));
  assert(doc.body.textContent.includes(sha2.slice(0,12)));
  const cb=doc.querySelector('input[type=checkbox]');
  assert(cb.checked);
  cb.click();
  await until(()=>button('Save')&&!button('Save').disabled);
  button('Save').click();
  await until(()=>saved!==null);
  assert.equal(JSON.stringify(saved),'[]');
});

test('BatchCreateDialog wires proxy, extensions, blank page and reports durability uncertainty',async t=>{
  const {w,doc,button}=setup(t);
  let submitted=null;
  const extRow={id:sha2,sha256:sha2,source:'zip',fileCount:2,sizeBytes:1024,importedAt:'2027-01-01T00:00:00Z',metadata:{name:'Helper',version:'1.0',manifestVersion:3,declaredPermissions:{permissions:[],optionalPermissions:[],hostPermissions:[],optionalHostPermissions:[],contentScriptMatches:[]}}};
  const binding={
    ListInstalledKernels:async()=>[{kernel:'fingerprint-chromium',tag:'158.0.8127.107',sha256:sha,state:'verified'}],
    ListPreviewProxies:async()=>[{id:'pr1',name:'Local Proxy'}],
    ListPreviewExtensions:async()=>[extRow],
    CreatePreviewProfilesBatch:async req=>{submitted=req;return {created:[baseRow],notCreated:0,durabilityUncertain:true};}
  };
  w.renderBatch(binding,[{id:'g1',name:'Group A'}],'g1','en');
  await until(()=>doc.querySelector('select option[value*="'+sha+'"]'));
  const selects=[...doc.querySelectorAll('select')];
  setValue(w,doc.querySelector('input'), 'Shop');
  setValue(w,selects[0], selects[0].querySelector('option[value*="'+sha+'"]').value);
  await until(()=>doc.querySelector('fieldset input[type=checkbox]'));
  const proxySelect=doc.querySelectorAll('select')[2];
  setValue(w,proxySelect,'pr1');
  const checks=[...doc.querySelectorAll('input[type=checkbox]')];
  checks[0].click(); // extension
  checks[1].click(); // blank page
  await until(()=>button('Create')&&!button('Create').disabled);
  button('Create').click();
  await until(()=>doc.querySelector('[role=alert]')?.textContent?.includes('durability is unconfirmed'));
  assert.equal(JSON.stringify(submitted),JSON.stringify({prefix:'Shop',count:5,groupId:'g1',family:'chromium',version:'158.0.8127.107',digest:sha,proxyId:'pr1',extensionIds:[sha2],openBlankPage:true}));
});

test('FingerprintEditor saves a custom UA at the revision returned by proxy editing',async t=>{
  const {w,doc,button}=setup(t);
  let savedRev=null;
  let savedUA=null;
  const caps={family:'chromium',hostPlatform:'linux',capabilities:{family:'chromium',platforms:['windows','macos','linux'],crossOSRendering:true,platformVersion:true,brand:true,brands:['Chrome'],brandVersion:true,seedDriven:true,hardwareConcurrency:true,language:true,acceptLanguage:true,timezone:true,webrtcPolicy:true,disableSpoofing:['gpu'],screen:false,proxy:true,proxyAuth:true,arbitraryUserAgent:true},options:{locales:[{language:'en-US',timezone:'America/New_York',region:'US'}],brands:['Chrome'],cores:[4,8],platforms:['windows','macos','linux']}};
  const binding={
    GetKernelFingerprintCapabilities:async()=>caps,
    ListPreviewProxies:async()=>[{id:'pr1',name:'P1'}],
    SetPreviewProfileProxy:async(_id,rev,proxyId)=>({profile:{...baseRow,revision:rev+1,proxyId}}),
    SetPreviewProfileFingerprint:async(_id,rev,cfg)=>{savedRev=rev;savedUA=cfg.userAgent;return {profile:{...baseRow,revision:rev+1}};},
    RandomizePreviewProfileFingerprint:async(_id,rev)=>({profile:{...baseRow,revision:rev+1},fingerprint:null})
  };
  w.renderFingerprint(binding,baseRow,'en');
  await until(()=>doc.querySelector('#ob-rec-fp-proxy'));
  setValue(w,doc.querySelector('#ob-rec-fp-proxy'),'pr1');
  await until(()=>!doc.querySelector('#ob-rec-fp-proxy').disabled);
  setValue(w,doc.querySelector('#ob-rec-fp-user-agent'),'OpenBrowser-UI-Test/1.0');
  await until(()=>button('Save')&&!button('Save').disabled);
  button('Save').click();
  await until(()=>savedRev!==null);
  assert.equal(savedRev,2);
  assert.equal(savedUA,'OpenBrowser-UI-Test/1.0');
});

test('FingerprintEditor duplicate submits name and keepFingerprint flag',async t=>{
  const {w,doc,button}=setup(t);
  let dupCall=null;
  const caps={family:'chromium',hostPlatform:'linux',capabilities:{family:'chromium',platforms:['linux'],crossOSRendering:true,platformVersion:true,brand:true,brands:['Chrome'],brandVersion:true,seedDriven:true,hardwareConcurrency:true,language:true,acceptLanguage:true,timezone:true,webrtcPolicy:true,disableSpoofing:[],screen:false,proxy:true,proxyAuth:true,arbitraryUserAgent:false},options:{locales:[{language:'en-US',timezone:'UTC',region:'US'}],brands:['Chrome'],cores:[4],platforms:['linux']}};
  const binding={
    GetKernelFingerprintCapabilities:async()=>caps,
    DuplicatePreviewProfile:async(id,rev,name,keep)=>{dupCall={id,rev,name,keep};return {profile:{...baseRow,id:'p2',name,revision:1}};},
    SetPreviewProfileFingerprint:async()=>({profile:baseRow}),
    RandomizePreviewProfileFingerprint:async()=>({profile:baseRow,fingerprint:null})
  };
  w.renderFingerprint(binding,baseRow,'en');
  await until(()=>button('Duplicate'));
  button('Duplicate').click();
  await until(()=>button('Create copy'));
  const cb=doc.querySelector('fieldset input[type=checkbox]');
  cb.click(); // uncheck keepIdentity
  button('Create copy').click();
  await until(()=>dupCall!==null);
  assert.equal(JSON.stringify(dupCall),JSON.stringify({id:'p1',rev:1,name:'Profile 1 Copy',keep:false}));

  w.unmountRound4();
  let dupUncertainCalled=false;
  const bindingUncertain={...binding,DuplicatePreviewProfile:async()=>{dupUncertainCalled=true;return {profile:{...baseRow,id:'p3',name:'Uncertain',revision:1},durabilityUncertain:true};}};
  w.renderFingerprint(bindingUncertain,baseRow,'en');
  await until(()=>button('Duplicate'));
  button('Duplicate').click();
  await until(()=>button('Create copy'));
  button('Create copy').click();
  await until(()=>dupUncertainCalled&&doc.querySelector('[role=alert]')?.textContent?.includes('unconfirmed'));
});

test('ProfileConfigImportDialog filters matching kernel family and reports unsupported fields and warnings',async t=>{
  const {w,doc,button}=setup(t);
  let call=null;
  const binding={
    ListInstalledKernels:async()=>[
      {kernel:'fingerprint-chromium',tag:'158.0.8127.107',sha256:sha,state:'verified'},
      {kernel:'camoucat',tag:'v159.0-beta.54',sha256:sha2,state:'verified'}
    ],
    ImportPreviewProfileConfig:async(raw,name,groupId,digest)=>{
      call={raw,name,groupId,digest};
      return {profile:baseRow,durabilityUncertain:false,unsupportedFields:['deviceMemory'],warnings:['proxy_missing']};
    }
  };
  w.renderImportConfig(binding,[{id:'g1',name:'Group A'}],'g1','en');
  await until(()=>doc.querySelector('#ob-rec-import-json')&&doc.querySelector('#ob-rec-import-kernel')?.options.length===2);
  const ta=doc.querySelector('#ob-rec-import-json');
  Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(ta,JSON.stringify({format:'openbrowser-profile-config',version:1,profile:{name:'Imp',family:'firefox'}}));
  ta.dispatchEvent(new w.Event('input',{bubbles:true}));
  await until(()=>doc.querySelector('#ob-rec-import-kernel').options.length===1);
  assert.equal(doc.querySelector('#ob-rec-import-kernel').value,sha2);
  button('Import & create').click();
  await until(()=>doc.querySelector('[role=status]')?.textContent?.includes('deviceMemory'));
  assert(doc.querySelector('[role=status]').textContent.includes('Missing proxy record'));
  assert.equal(call.digest,sha2);
});
