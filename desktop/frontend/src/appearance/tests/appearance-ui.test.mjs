import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';
const fixture=fileURLToPath(new URL('./fixture.tsx',import.meta.url));
const result=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry:fixture,formats:['iife'],name:'AppearanceFixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(result)?result[0]:result).output.find(x=>x.type==='chunk').code;
async function until(fn){for(let i=0;i<150;i++){if(fn())return;await delay(10);}assert.fail('Expected appearance state missing');}
function setup(t,binding){
 const d=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
 const w=d.window,host=w.document.getElementById('app');let language='en-US',dark=false;const listeners=new Set();
 Object.defineProperty(w.navigator,'language',{get:()=>language});
 const media={get matches(){return dark},addEventListener(name,fn){if(name==='change')listeners.add(fn)},removeEventListener(name,fn){listeners.delete(fn)}};
 w.matchMedia=()=>media;w.eval(bundle);
 const root=host.shadowRoot;
 const render=(binding)=>w.renderAppearanceFixture(binding);
 t.after(()=>{w.unmountAppearanceFixture();assert.equal(listeners.size,0);w.close();});
 render(binding);
 return {host,root,w,render,select:(id,val)=>{const e=root.querySelector(id);e.value=val;e.dispatchEvent(new w.Event('change',{bubbles:true}));},button:(name)=>[...root.querySelectorAll('button')].find(b=>b.textContent===name),
  setOS:(newDark,newLang)=>{dark=newDark;language=newLang;for(const fn of listeners)fn();w.dispatchEvent(new w.Event('languagechange'));}};
}
const initial={theme:'system',locale:'system',revision:1};
test('No writes on load or OS change; explicit saved choices and raw system token survive OS changes',async t=>{
 let p=initial,calls=[],reads=0;
 const u=setup(t,{GetPreviewSettings:async()=>{reads++;return p},UpdatePreviewSettings:async(revision,theme,locale)=>{calls.push([revision,theme,locale]);p={theme,locale,revision:revision+1};return {preferences:p,conflict:false,durabilityUncertain:false}}});
 await until(()=>u.root.querySelector('#ob-ap-theme')?.value==='system');
 assert.equal(calls.length,0);assert.equal(u.host.dataset.theme,'light');assert.equal(u.w.document.documentElement.lang,'en');assert(u.button('Save').disabled);
 u.setOS(true,'ru-RU');await until(()=>u.host.dataset.theme==='dark'&&u.w.document.documentElement.lang==='ru');
 assert.equal(u.root.querySelector('#ob-ap-theme').value,'system');assert.equal(u.root.querySelector('#ob-ap-locale').value,'system');assert.equal(calls.length,0);
 u.select('#ob-ap-theme','light');u.select('#ob-ap-locale','en');
 await until(()=>!u.root.querySelector('button[type=submit]').disabled);assert.equal(calls.length,0);assert.equal(u.host.dataset.theme,'dark');
 u.root.querySelector('button[type=submit]').click();await until(()=>u.host.dataset.theme==='light'&&u.w.document.documentElement.lang==='en');
 assert.deepEqual(calls,[[1,'light','en']]);
 u.setOS(true,'ru-RU');await delay(15);assert.equal(u.host.dataset.theme,'light');assert.equal(u.w.document.documentElement.lang,'en');
 u.select('#ob-ap-theme','system');u.select('#ob-ap-locale','system');await until(()=>!u.button('Save').disabled);u.button('Save').click();
 await until(()=>u.host.dataset.theme==='dark'&&u.w.document.documentElement.lang==='ru');assert.deepEqual(calls[1],[2,'system','system']);
 assert.equal(reads,1);assert.equal(calls.length,2);
});
test('Missing/corrupt or unavailable store does not cause automatic default writes and can be reread',async t=>{
 let corrupt=true,calls=0;
 const b={GetPreviewSettings:async()=>corrupt?{...initial,revision:0}:initial,UpdatePreviewSettings:async()=>{calls++;throw Error('unexpected write')}};
 const u=setup(t,b);await until(()=>u.root.querySelector('[role=alert]')?.textContent.includes('Could not read'));
 assert(u.root.querySelector('#ob-ap-theme').disabled);assert(u.button('Save').disabled);assert.equal(u.root.querySelector('#ob-ap-theme').value,'');assert.equal(calls,0);
 corrupt=false;u.button('Read again').click();await until(()=>u.root.querySelector('#ob-ap-theme').value==='system');
 assert.equal(calls,0);assert(u.button('Save').disabled);
 u.render(undefined);await until(()=>u.root.querySelector('[role=status]')?.textContent.includes('service unavailable'));
 assert(u.root.querySelector('#ob-ap-theme').disabled);assert.equal(calls,0);
});
test('Conflict reloads authoritative settings, then a new deliberate save is required',async t=>{
 let p=initial,calls=[];
 const u=setup(t,{GetPreviewSettings:async()=>p,UpdatePreviewSettings:async(revision,theme,locale)=>{calls.push([revision,theme,locale]);if(calls.length===1){p={theme:'dark',locale:'en',revision:3};return {preferences:p,conflict:true,durabilityUncertain:false};}p={theme,locale,revision:revision+1};return {preferences:p,conflict:false,durabilityUncertain:true}}});
 await until(()=>u.root.querySelector('#ob-ap-theme')?.value==='system');u.select('#ob-ap-theme','light');await until(()=>!u.button('Save').disabled);u.button('Save').click();
 await until(()=>u.root.querySelector('[role=alert]')?.textContent.includes('changed elsewhere')&&u.host.dataset.theme==='dark'&&u.root.querySelector('#ob-ap-theme').value==='dark'&&u.button('Save').disabled);
 assert.equal(u.host.dataset.theme,'dark');assert.equal(u.root.querySelector('#ob-ap-theme').value,'dark');assert(u.button('Save').disabled);assert.equal(calls.length,1);
 u.select('#ob-ap-theme','light');await until(()=>!u.button('Save').disabled);u.button('Save').click();
 await until(()=>u.root.querySelector('[role=alert]')?.textContent.includes('disk durability is unconfirmed')&&u.host.dataset.theme==='light');
 assert.deepEqual(calls,[[1,'light','system'],[3,'light','en']]);assert.equal(u.host.dataset.theme,'light');
 u.button('Read again').click();await until(()=>!u.root.querySelector('#ob-ap-theme').disabled);
 assert.match(u.root.querySelector('[role=alert]').textContent,/durability/);assert.equal(calls.length,2);
});
test('Unconfirmed save freezes writes until a fresh read and never retries the request',async t=>{
 let p=initial,calls=0;
 const u=setup(t,{GetPreviewSettings:async()=>p,UpdatePreviewSettings:async(revision,theme,locale)=>{calls++;p={theme,locale,revision:revision+1};throw Error('/private/settings path')}});
 await until(()=>u.root.querySelector('#ob-ap-theme')?.value==='system');u.select('#ob-ap-theme','dark');await until(()=>!u.button('Save').disabled);u.button('Save').click();
 await until(()=>u.root.querySelector('[role=alert]')?.textContent.includes('Save result unconfirmed'));
 assert(u.button('Save').disabled);assert(u.root.querySelector('#ob-ap-theme').disabled);assert.doesNotMatch(u.root.innerHTML,/private\/settings/);
 u.button('Read again').click();await until(()=>!u.root.querySelector('#ob-ap-theme').disabled&&u.host.dataset.theme==='dark');
 assert(u.button('Save').disabled);assert.equal(calls,1);
});
test('Pending save is exclusive and the exact raw system preference is retained',async t=>{
  let complete,calls=[];
  const u=setup(t,{GetPreviewSettings:async()=>({theme:'light',locale:'en',revision:4}),UpdatePreviewSettings:(...args)=>{calls.push(args);return new Promise(resolve=>{complete=()=>resolve({preferences:{theme:'system',locale:'en',revision:5},conflict:false,durabilityUncertain:false});});}});
  await until(()=>u.root.querySelector('#ob-ap-theme')?.value==='light');u.select('#ob-ap-theme','system');await until(()=>!u.button('Save').disabled);u.button('Save').click();
  await until(()=>complete&&u.button('Saving…'));assert(u.button('Saving…').disabled);assert(u.button('Read again').disabled);assert(u.root.querySelector('#ob-ap-theme').disabled);
  u.setOS(true,'ru-RU');await delay(10);assert.equal(u.host.dataset.theme,'light');assert.deepEqual(calls,[[4,'system','en']]);
  complete();await until(()=>u.host.dataset.theme==='dark'&&u.button('Save')?.disabled);assert.equal(calls.length,1);assert.equal(u.w.document.documentElement.lang,'en');
});
