import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';
const fixture=fileURLToPath(new URL('./fixture.tsx',import.meta.url));
const result=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry:fixture,formats:['iife'],name:'ShellFixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(result)?result[0]:result).output.find(x=>x.type==='chunk').code;
async function until(fn){for(let i=0;i<140;i++){if(fn())return;await delay(10)}assert.fail('Expected shell state missing');}
function setup(t,props){
 const d=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'}),w=d.window;w.eval(bundle);
 const root=w.document.getElementById('app').shadowRoot;
 const render=(p)=>w.renderShellFixture(p);
 t.after(()=>{w.unmountShellFixture();w.close()});render(props);
 return {root,w,render,button:label=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===label),route:id=>root.querySelector('[data-shell-route="'+id+'"]')};
}
test('Legacy workbench structure, order and safe unavailable entries; absent observations are not zero',async t=>{
 const calls=[],u=setup(t,{locale:'zh-CN',theme:'light',onNavigate:x=>calls.push(x)});
 await until(()=>u.route('kernels'));
 assert.deepEqual([...u.root.querySelectorAll('.ob-shell-primary .ob-shell-navlabel')].map(x=>x.textContent),['窗口管理','项目管理','代理 IP','平台账号','扩展中心','内核管理']);
 assert.deepEqual([...u.root.querySelectorAll('.ob-shell-automation .ob-shell-navlabel')].map(x=>x.textContent),['窗口同步','AI Agent','模板商城','任务管理','我的模板','API & AI MCP','Skill 管理']);
 assert.equal(u.route('kernels').getAttribute('aria-current'),'page');
 const expectedAuto=[['sync','窗口同步'],['agent','AI Agent'],['templates','模板商城'],['tasks','任务管理'],['myTemplates','我的模板'],['localapi','API & AI MCP'],['skills','Skill 管理']];
 for (const [routeId, label] of expectedAuto) {
  const b = u.route(routeId);
  assert(b, 'missing automation route: '+routeId);
  assert.equal(b.disabled, false, 'implemented automation entry should be enabled: '+label);
  assert.equal(b.querySelector('.ob-shell-navlabel').textContent, label);
 }
 u.route('sync').click();u.route('agent').click();u.route('skills').click();
 assert.deepEqual(calls,['sync','agent','skills']);
 assert(!u.route('accounts').disabled);u.route('accounts').click();assert.deepEqual(calls,['sync','agent','skills','accounts']);
 assert(!u.route('proxies').disabled);u.route('proxies').click();assert.deepEqual(calls,['sync','agent','skills','accounts','proxies']);
 assert(!u.route('localapi').disabled);u.route('localapi').click();assert.deepEqual(calls,['sync','agent','skills','accounts','proxies','localapi']);
 assert(!u.route('extensions').disabled);u.route('extensions').click();assert.deepEqual(calls,['sync','agent','skills','accounts','proxies','localapi','extensions']);
 assert(u.root.querySelector('.ob-shell-create').disabled);
 assert(u.root.querySelector('[data-stat=profiles] strong').textContent==='—');
 assert(u.root.querySelector('[data-stat=running] strong').textContent==='—');
 assert(!u.root.textContent.includes('无限制'));
 assert.match(u.root.querySelector('.ob-shell-location').textContent,/未验证/);
 assert.doesNotMatch(u.root.textContent,/\b\d+\.\d+\.\d+\.\d+\b/);
 assert.equal(u.root.querySelector('.ob-shell-logo').getAttribute('alt'),'OpenBrowser');
 // Geometry contract in stylesheet, not a pixel or browser layout assertion.
 assert.match(u.root.querySelector('style').textContent,/grid-template-columns:220px minmax\(0,1fr\);grid-template-rows:54px minmax\(0,1fr\)/);
});
test('Routes preserve mounted child state and user can collapse old sidebar and group',async t=>{
 const u=setup(t,{locale:'en',theme:'dark',stats:{profileCount:0,runningCount:2}});
 await until(()=>u.route('profiles'));
 assert.equal(u.root.querySelector('.ob-shell').dataset.theme,'dark');
 assert.equal(u.root.querySelector('[data-stat=profiles] strong').textContent,'0');assert.equal(u.root.querySelector('[data-stat=running] strong').textContent,'2');
 u.button('fixture progress 0').click();await until(()=>u.button('fixture progress 1'));
 u.route('profiles').click();await until(()=>u.route('profiles').getAttribute('aria-current')==='page');
 assert(u.button('fixture progress 1').parentElement.hidden);
 u.route('kernels').click();await until(()=>!u.button('fixture progress 1').parentElement.hidden);
 assert.equal(u.route('kernels').textContent,'Kernel Management');
 const group=u.root.querySelector('.ob-shell-automation-title');group.click();await until(()=>u.root.querySelector('.ob-shell-automation').hidden);
 group.click();await until(()=>!u.root.querySelector('.ob-shell-automation').hidden);
 u.root.querySelector('.ob-shell-collapse').click();await until(()=>u.root.querySelector('.ob-shell').classList.contains('ob-shell-collapsed'));
 u.root.querySelector('.ob-shell-collapse').click();await until(()=>!u.root.querySelector('.ob-shell').classList.contains('ob-shell-collapsed'));
});
test('Workspace settings menu uses original access path, supports keyboard and honors navigation lock',async t=>{
 let calls=[],creates=0,refreshes=0;
 const props={locale:'en',theme:'light',onNavigate:x=>calls.push(x),onCreateProfile:()=>creates++,onRefresh:()=>refreshes++};
 const u=setup(t,props);await until(()=>u.root.querySelector('.ob-shell-menu-trigger'));
 const trigger=u.root.querySelector('.ob-shell-menu-trigger');
 trigger.click();await until(()=>u.route('appearance'));
 assert.equal(u.root.querySelector('[role=menu]').getAttribute('aria-label'),'Local Workspace');
 assert.equal(u.root.activeElement,u.route('appearance'));
 u.route('appearance').dispatchEvent(new u.w.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));assert.equal(u.root.activeElement,u.route('localapi-menu'));
 u.route('localapi-menu').dispatchEvent(new u.w.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));assert.equal(u.root.activeElement,u.route('appearance-language'));
 u.route('appearance-language').click();await until(()=>!u.root.querySelector('[role=menu]'));
 assert.deepEqual(calls,['appearance']);
 u.root.querySelector('.ob-shell-create').click();u.root.querySelector('[aria-label="Refresh Interface"]').click();assert.equal(creates,1);assert.equal(refreshes,1);
 trigger.click();await until(()=>u.route('migration'));u.route('migration').click();await until(()=>!u.root.querySelector('[role=menu]'));assert.deepEqual(calls,['appearance','migration']);
 trigger.click();await until(()=>u.route('windowtemplates'));u.route('windowtemplates').click();await until(()=>!u.root.querySelector('[role=menu]'));assert.deepEqual(calls,['appearance','migration','windowtemplates']);
 trigger.click();await until(()=>u.root.querySelector('[role=menu]'));u.w.document.dispatchEvent(new u.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await until(()=>!u.root.querySelector('[role=menu]'));
 u.render({...props,navigationDisabled:true});await until(()=>u.route('groups').disabled);
 u.route('groups').click();u.root.querySelector('.ob-shell-create').click();u.root.querySelector('[aria-label="Refresh Interface"]').click();trigger.click();
 assert.equal(creates,1);assert.equal(refreshes,1);assert.deepEqual(calls,['appearance','migration','windowtemplates']);assert(!u.root.querySelector('[role=menu]'));
});
