import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {build} from 'vite';
const entry=fileURLToPath(new URL('./fixture.tsx',import.meta.url));
const result=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry,formats:['iife'],name:'LocalAPIFixture'},rollupOptions:{output:{inlineDynamicImports:true}}},define:{'process.env.NODE_ENV':JSON.stringify('production')}});
const bundle=(Array.isArray(result)?result[0]:result).output.find(x=>x.type==='chunk').code;
async function until(fn){for(let i=0;i<150;i++){if(fn()){await delay(15);if(fn())return;}else await delay(10);}assert.fail('Expected local API state missing');}
const off={enabled:false,readOnly:true}, on={enabled:true,address:'127.0.0.1:49152',readOnly:true};
const token='A'.repeat(43),token2='B'.repeat(42)+'E';
function setup(t,binding,visible=true,locale='en'){
  const d=new JSDOM('<div id="app"></div>',{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w=d.window,host=w.document.getElementById('app'),network=[],logs=[];
  w.fetch=(...a)=>{network.push(a);throw Error('No network in the synthetic fixture')};
  w.XMLHttpRequest.prototype.open=(...a)=>{network.push(a);throw Error('No network in the synthetic fixture')};
  for(const level of ['log','warn','error','debug','info'])w.console[level]=(...a)=>{logs.push(a.map(String).join(' '))};
  w.eval(bundle);
  const root=host.shadowRoot;
  const render=(b=binding,v=true,l='en')=>w.renderLocalAPIFixture(b,v,l);
  t.after(()=>{
    w.unmountLocalAPIFixture();
    assert.equal(network.length,0);assert.equal(w.localStorage.length,0);assert.equal(w.sessionStorage.length,0);
    for(const message of logs){assert(!message.includes(token));assert(!message.includes(token2));assert(!message.includes('PRIVATE'));}
    w.close();
  });
  render(binding,visible,locale);
  return {w,root,render,button:name=>[...root.querySelectorAll('button')].find(b=>b.textContent===name),
    phase:()=>root.querySelector('[data-localapi-phase]')?.dataset.localapiPhase,
    token:()=>root.querySelector('[data-localapi-token]')?.textContent,
    absent:(secret=token)=>assert(!root.textContent.includes(secret)&&!root.innerHTML.includes(secret))};
}

test('Off by default: status only until explicit click, one activation token, redacted sample, disable clears it',async t=>{
  let status=off,reads=0,enables=0,disables=0,finish;
  const b={
    GetPreviewLocalAPIStatus:async()=>{reads++;return status},
    EnablePreviewLocalAPI:()=>{enables++;return new Promise(resolve=>{finish=()=>{status=on;resolve({status,token})}})},
    DisablePreviewLocalAPI:async()=>{disables++;status=off}
  };
  const u=setup(t,b,false);
  await until(()=>u.phase()==='loading');assert.equal(reads,0);assert.equal(enables,0);
  u.render(b,true);
  await until(()=>u.button('Enable API')&&!u.button('Enable API').disabled);
  assert.equal(reads,1);assert.equal(enables,0);assert.equal(disables,0);assert.equal(u.token(),undefined);
  const enable=u.button('Enable API');enable.click();enable.click();
  await until(()=>finish&&u.button('Enabling…'));assert.equal(enables,1);
  assert(u.button('Enabling…').disabled);assert(u.button('Turn off API').disabled);assert(u.button('Read status again').disabled);u.absent();
  finish();await until(()=>u.token()===token);
  assert.match(u.root.querySelector('[data-localapi-example]').textContent,/Bearer <token>/);
  assert(!u.root.querySelector('[data-localapi-example]').textContent.includes(token));
  assert(![...u.root.querySelectorAll('*')].some(el=>[...el.attributes].some(attr=>attr.value.includes(token))));
  assert(u.button('Enable API').disabled);assert(!u.button('Turn off API').disabled);assert.match(u.root.textContent,/127\.0\.0\.1:49152/);
  u.button('Turn off API').click();await until(()=>u.phase()==='ready'&&!u.button('Enable API').disabled);
  u.absent();assert.equal(disables,1);assert.equal(enables,1);assert.equal(reads,1);
});

test('Status cannot reveal tokens; hiding and refresh never retrieve the secret; another explicit activation rotates it',async t=>{
  let running=false,enables=0,reads=0;
  const b={
    GetPreviewLocalAPIStatus:async()=>{reads++;return running?{...on,token}:{...off,token}},
    EnablePreviewLocalAPI:async()=>{running=true;enables++;return {status:on,token:enables===1?token:token2}},
    DisablePreviewLocalAPI:async()=>{running=false}
  };
  const u=setup(t,b);await until(()=>u.phase()==='ready');u.absent();
  u.button('Enable API').click();await until(()=>u.token()===token);
  u.button('Hide token').click();await until(()=>!u.token());u.absent();
  u.button('Read status again').click();await until(()=>reads===2&&u.phase()==='ready'&&u.root.querySelector('.ob-la-no-token'));u.absent();
  assert(u.button('Enable API').disabled);assert.match(u.root.textContent,/cannot be retrieved/);
  u.button('Turn off API').click();await until(()=>u.phase()==='ready'&&!u.button('Enable API').disabled);
  u.button('Enable API').click();await until(()=>u.token()===token2);u.absent();
  u.button('Read status again').click();await until(()=>reads===3&&u.phase()==='ready'&&u.root.querySelector('.ob-la-no-token'));u.absent(token2);u.absent();assert.equal(enables,2);
});

test('Uncertain activation or shutdown never retries and cannot imply the listener is off',async t=>{
  let status=off,enables=0,disables=0,reads=0;
  const b={
    GetPreviewLocalAPIStatus:async()=>{reads++;return status},
    EnablePreviewLocalAPI:async()=>{enables++;status=on;throw Error('PRIVATE '+token)},
    DisablePreviewLocalAPI:async()=>{disables++;if(disables===1)throw Error('PRIVATE /path');status=off}
  };
  const u=setup(t,b);await until(()=>u.phase()==='ready');u.button('Enable API').click();
  await until(()=>u.phase()==='unknown');assert.match(u.root.querySelector('[role=alert]').textContent,/may be running/);
  assert(u.button('Enable API').disabled);assert(!u.button('Try to turn off API').disabled);u.absent();await delay(30);assert.equal(reads,1);assert.equal(enables,1);
  u.button('Read status again').click();await until(()=>u.phase()==='ready'&&!u.button('Turn off API').disabled);assert.equal(reads,2);u.absent();
  u.button('Turn off API').click();await until(()=>u.phase()==='unknown');assert.match(u.root.querySelector('[role=alert]').textContent,/may still be running/);
  assert(u.button('Enable API').disabled);assert.equal(disables,1);assert.equal(reads,2);
  u.button('Try to turn off API').click();await until(()=>u.phase()==='ready'&&!u.button('Enable API').disabled);
  assert.equal(disables,2);assert.equal(enables,1);assert(!u.root.textContent.includes('PRIVATE'));
});

test('Leaving and returning while activation is pending permanently suppresses the late token',async t=>{
  let finish,reads=0,enables=0;
  const b={
    GetPreviewLocalAPIStatus:async()=>{reads++;return off},
    EnablePreviewLocalAPI:()=>{enables++;return new Promise(resolve=>{finish=()=>resolve({status:on,token})})},
    DisablePreviewLocalAPI:async()=>{}
  };
  const u=setup(t,b);await until(()=>u.phase()==='ready');u.button('Enable API').click();await until(()=>finish&&u.phase()==='enabling');
  u.render(b,false);await until(()=>u.root.querySelector('div[hidden]'));
  u.render(b,true);await until(()=>!u.root.querySelector('div[hidden]'));
  finish();await until(()=>u.phase()==='ready');u.absent();assert.equal(enables,1);assert.equal(reads,1);
  assert(!u.button('Turn off API').disabled);
});

test('Navigation and binding replacement discard the previous visible token and stale replies',async t=>{
  let finish,reads=0;
  const one={GetPreviewLocalAPIStatus:async()=>off,EnablePreviewLocalAPI:async()=>({status:on,token}),DisablePreviewLocalAPI:async()=>{}};
  const two={GetPreviewLocalAPIStatus:async()=>{reads++;return reads===1?off:on},EnablePreviewLocalAPI:()=>new Promise(resolve=>{finish=()=>resolve({status:on,token:token2})}),DisablePreviewLocalAPI:async()=>{}};
  const u=setup(t,one);await until(()=>u.phase()==='ready');u.button('Enable API').click();await until(()=>u.token()===token);
  u.render(one,false);await until(()=>u.root.querySelector('div[hidden]'));u.absent();
  u.render(two,true);await until(()=>reads===1&&u.phase()==='ready');u.absent();u.button('Enable API').click();await until(()=>finish&&u.phase()==='enabling');
  u.render({},true);await until(()=>u.phase()==='unavailable');finish();await delay(30);u.absent(token2);u.absent();assert.equal(u.phase(),'unavailable');
  assert(u.button('Enable API').disabled);assert(u.button('Turn off API').disabled);
});

test('Malformed status and activation never print arbitrary addresses or token/error contents',async t=>{
  let malicious=true,enables=0,reads=0;
  const b={
    GetPreviewLocalAPIStatus:async()=>{reads++;return malicious?{enabled:true,address:'https://PRIVATE.invalid/',readOnly:true,token}:off},
    EnablePreviewLocalAPI:async()=>{enables++;return {status:{...on,address:'0.0.0.0:8675'},token}},
    DisablePreviewLocalAPI:async()=>{}
  };
  const u=setup(t,b);await until(()=>u.phase()==='unknown');assert(u.button('Enable API').disabled);u.absent();assert(!u.root.textContent.includes('PRIVATE'));
  malicious=false;u.button('Read status again').click();await until(()=>u.phase()==='ready');
  u.button('Enable API').click();await until(()=>u.phase()==='unknown');assert.equal(enables,1);assert.equal(reads,2);
  assert(!u.root.textContent.includes('0.0.0.0:8675'));u.absent();
});

test('Chinese, English and Russian panels use the same explicit action and list all safe routes',async t=>{
  const b={GetPreviewLocalAPIStatus:async()=>off,EnablePreviewLocalAPI:async()=>{throw Error('unexpected activation')},DisablePreviewLocalAPI:async()=>{throw Error('unexpected shutdown')}};
  const u=setup(t,b,true,'zh-CN');await until(()=>u.phase()==='ready');
  assert(u.button('启用 API'));assert.match(u.root.textContent,/局域网/);
  u.render(b,true,'ru');await until(()=>u.button('Включить API'));
  assert.match(u.root.textContent,/По умолчанию выключен/);
  u.render(b,true,'en');await until(()=>u.button('Enable API'));
  for(const route of ['status','profiles','groups','processes'])assert.match(u.root.textContent,new RegExp('/preview/v1/'+route));
  assert.match(u.root.textContent,/POST\/GET\/PUT \/preview\/v1\/profiles\/\{id\}\//);
  assert.match(u.root.textContent,/tabs\/close/);
  assert.match(u.root.textContent,/MCP/);u.absent();
});

test('Active status with readOnly=false parses and displays cleanly',async t=>{
  const active={enabled:true,address:'127.0.0.1:49153',readOnly:false};
  const b={GetPreviewLocalAPIStatus:async()=>active,EnablePreviewLocalAPI:async()=>({status:active,token}),DisablePreviewLocalAPI:async()=>{}};
  const u=setup(t,b,true,'en');await until(()=>u.phase()==='ready');
  assert.match(u.root.textContent,/127\.0\.0\.1:49153/);
  assert(u.button('Enable API').disabled);
  assert(!u.button('Turn off API').disabled);
  u.absent();
});
