import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';
const fixture=fileURLToPath(new URL('./fixture.tsx',import.meta.url));
const r=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry:fixture,formats:['iife'],name:'EmptyProfileFixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(r)?r[0]:r).output.find(x=>x.type==='chunk').code;
async function until(fn){for(let i=0;i<120;i++){if(fn())return;await delay(10)}assert.fail('Expected view not reached')}
test('Empty profile illustration appears only for observed empty data and does not fabricate rows or write',async t=>{
 const d=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
 const w=d.window;w.eval(bundle);t.after(()=>{w.unmountProfileFixture();w.close()});
 const root=w.document.querySelector('#app').shadowRoot;let calls=0;
 const props={section:'profiles',locale:'en',binding:{ListProfiles:async()=>[],ListGroups:async()=>[],ListInstalledKernels:async()=>[],CreatePreviewProfile(){calls++;throw Error('No writes on opening draft')}}};
 w.renderProfileFixture(props);
 await until(()=>root.querySelector('.ob-rec-empty-card'));
 assert.equal(root.querySelector('tbody').children.length,0);
 assert.equal(root.querySelector('.ob-rec-empty-diagram').getAttribute('aria-hidden'),'true');
 const button=root.querySelector('.ob-rec-empty-create');assert(!button.disabled);button.click();
 await until(()=>root.querySelector('[role=dialog]'));assert.equal(calls,0);
});
