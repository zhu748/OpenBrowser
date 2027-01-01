import {evaluateBuiltEntry} from './evaluate-built-entry.mjs';
/** Run after npm run build. The real entry point uses only test-injected Wails DTOs here. */
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM} from 'jsdom';
const html=await fs.readFile('dist/index.html','utf8');
const d=new JSDOM(html);
const js=await fs.readFile(path.join('dist',d.window.document.querySelector('script[type=module]').getAttribute('src')),'utf8'); d.window.close();
const sha='a'.repeat(64), kernel='fingerprint-chromium';
const row=(tag='150.0.1.0',prerelease=false)=>({kernel,tag,publishedAt:'2026-12-01T12:00:00Z',prerelease,asset:{id:1,name:'build.zip',url:'https://example.invalid/test-only',size:1048576,sha256:sha,format:'zip'}});
const history=(tag,state)=>({kernel,tag,state,sha256:'b'.repeat(64),error:'/private/sensitive-path'});
const status=(v,state,received=0,id='c'.repeat(32))=>({id,kernel:v.kernel,tag:v.tag,state,received,total:v.asset.size,error:'/private/job-error'});
async function until(fn){for(let i=0;i<400;i++){if(fn())return;await delay(10)}assert.fail('Expected state missing')}
async function open(t,binding,locale='en-US'){
  const dom=new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w=dom.window;w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
  Object.defineProperty(w.navigator,'language',{value:locale});w.go={main:{App:binding}};evaluateBuiltEntry(w,js);
  const root=w.document.getElementById('app').shadowRoot;
  t.after(()=>dom.window.close()); // test ends only after a terminal task (no lingering polling)
  await until(()=>root.querySelector('#kernel-title'));
  return {root,find:(q)=>root.querySelector(q),button:(name)=>({Groups:'groups',Kernels:'kernels',Profiles:'profiles'}[name]?root.querySelector(`[data-shell-route="${{Groups:'groups',Kernels:'kernels',Profiles:'profiles'}[name]}"]`):[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===name)),
    choose:(e,value)=>{e.value=value;e.dispatchEvent(new w.Event('change',{bubbles:true}));}};
}
test('Inventory retains historical versions and distinguishes verified, corrupt, unverified and unknown',async t=>{
  const u=await open(t,{ListKernelVersions:async()=>[],ListInstalledKernels:async()=>[{...history('1','verified'),payloadBytes:1572864},{...history('2','corrupt'),payloadBytes:8388608},history('3','unverified'),history('4','new-state'),{kernel:'',tag:'',sha256:'',state:'unverified',error:'/private/sensitive-path'},{kernel,tag:'',sha256:sha,state:'corrupt'}],BeginKernelInstall(){throw Error('Unexpected')},GetKernelInstallStatus(){throw Error('Unexpected')},CancelKernelInstall(){throw Error('Unexpected')}});
  await until(()=>u.root.querySelectorAll('.km-row').length===6);
  assert.equal(u.find('.km-summary-number').textContent,'1');
  assert.match(u.root.textContent,/Verified extracted files: 1.5 MiB/);
  assert.doesNotMatch(u.root.textContent,/8.0 MiB/);
  assert.match(u.find('.km-list').textContent,/Verified.*Integrity error.*Unverified.*Status unavailable/);
  assert.doesNotMatch(u.root.innerHTML,/private\/sensitive-path/);
});
test('Beta requires confirmation; status survives tab navigation; cancel then explicit resume refreshes inventory',async t=>{
  const v=row('150.0.1.0',true),calls=[],inventory=[];
  let stage='downloading', id=1, inventories=0, pendingPoll;
  const u=await open(t,{ListKernelVersions:async()=>[v],ListInstalledKernels:async()=>{inventories++;return inventory},BeginKernelInstall:async(...args)=>{
    calls.push(args);
    const jobID=String(id++).padStart(32,'a');
    if(calls.length===2){stage='installed';inventory.push({kernel,tag:v.tag,sha256:sha,state:'verified'});return status(v,'installed',v.asset.size,jobID);}
    stage='downloading';return status(v,'downloading',v.asset.size/2,jobID);
  },GetKernelInstallStatus:async(jobID)=>{
    if(stage==='cancelling'){stage='cancelled';return status(v,'cancelled',1,jobID);}
    return new Promise(resolve=>{pendingPoll=()=>resolve(status(v,'downloading',v.asset.size-1,jobID));});
  },CancelKernelInstall:async(jobID)=>{stage='cancelling';return status(v,'cancelling',v.asset.size/2,jobID);}});
  u.button('Get available versions').click();
  await until(()=>u.find('#km-version-select').options.length===2);
  assert.equal(u.find('#km-version-select').value,'');
  u.choose(u.find('#km-version-select'),v.tag);
  await until(()=>!u.button('Install selected version').disabled);
  u.button('Install selected version').click();
  await until(()=>u.button('Confirm prerelease installation'));
  assert.equal(calls.length,0);
  u.button('Confirm prerelease installation').click();
  await until(()=>u.find('[role=progressbar]'));
  assert.deepEqual(calls[0],[kernel,v.tag,sha,true]);
  assert.equal(u.find('[role=progressbar]').getAttribute('aria-valuenow'),'50');
  u.button('Profiles').click();await until(()=>u.find('.preview-panel').hidden);
  u.button('Kernels').click();await until(()=>!u.find('.preview-panel').hidden&&u.button('Cancel download'));
  await until(()=>pendingPoll);
  u.button('Cancel download').click();
  await until(()=>u.button('Resume download'));
  // A stale pre-cancellation response must not revert a terminal cancel.
  pendingPoll();await delay(30);
  assert.equal(u.find('[role=progressbar]'),null);
  assert.match(u.find('.km-banner').textContent,/Cancelled/);
  u.button('Resume download').click();
  await until(()=>u.button('Confirm prerelease installation'));
  assert.equal(calls.length,1);u.button('Confirm prerelease installation').click();
  await until(()=>u.find('.km-list')?.textContent.includes(v.tag));
  assert.deepEqual(calls[1],[kernel,v.tag,sha,true]);assert(u.button('Installed').disabled);
  assert(inventories>=3);
});
test('Published but unconfirmed remains a distinct terminal warning and blocks automatic repeat',async t=>{
  const v=row(),calls=[];let reads=0;
  const u=await open(t,{ListKernelVersions:async()=>[v],ListInstalledKernels:async()=>{reads++;return []},BeginKernelInstall:async(...args)=>{calls.push(args);return status(v,'published_unconfirmed',v.asset.size)},
    GetKernelInstallStatus(){throw Error('Unexpected terminal poll')},CancelKernelInstall(){throw Error('Unexpected terminal cancel')}});
  u.button('Get available versions').click();await until(()=>!u.button('Install selected version').disabled);
  u.button('Install selected version').click();
  await until(()=>u.find('.km-banner')?.textContent.includes('disk durability is unconfirmed'));
  assert.deepEqual(calls,[[kernel,v.tag,sha,false]]);
  assert(u.button('Status unavailable').disabled);
  assert(reads>=2);assert.doesNotMatch(u.root.innerHTML,/private\/job-error/);
});
test('Unknown progress or a failed begin never triggers another automatic begin',async t=>{
  const v=row();let starts=0,polls=0,cancels=0;
  const u=await open(t,{ListKernelVersions:async()=>[v],ListInstalledKernels:async()=>[],BeginKernelInstall:async()=>{starts++;if(starts===2)throw Error('/private/job-error');return status(v,'downloading')},
      GetKernelInstallStatus:async()=>{polls++;return status(v,'unexpected')},CancelKernelInstall:async()=>{cancels++;return status(v,'cancelled',0)}});
  u.button('Get available versions').click();await until(()=>!u.button('Install selected version').disabled);
  u.button('Install selected version').click();await until(()=>u.root.textContent.includes('Installation state unavailable'));
  assert.equal(starts,1);assert(polls>=1);assert(u.button('Install selected version').disabled);
  u.button('Cancel download').click();await until(()=>u.button('Resume download'));
  assert.equal(cancels,1);u.button('Resume download').click();await until(()=>u.root.textContent.includes('Could not confirm whether installation started'));
  assert.equal(starts,2);assert.doesNotMatch(u.root.innerHTML,/private\/job-error/);
});

test('Terminal installation refresh is not replaced by a late initial verification',async t=>{
  const v=row();let firstResolve,reads=0;
  const u=await open(t,{ListKernelVersions:async()=>[v],ListInstalledKernels:()=>{reads++;return reads===1?new Promise(r=>firstResolve=r):Promise.resolve([{kernel,tag:v.tag,sha256:sha,state:'verified'}]);},
    BeginKernelInstall:async()=>status(v,'installed',v.asset.size),GetKernelInstallStatus(){throw Error('Unexpected terminal poll')},CancelKernelInstall(){throw Error('Unexpected terminal cancel')}});
  await until(()=>firstResolve);
  u.button('Get available versions').click();await until(()=>!u.button('Install selected version').disabled);
  u.button('Install selected version').click();
  await until(()=>u.find('.km-list')?.textContent.includes(v.tag));
  firstResolve([]);await delay(30);
  assert.match(u.find('.km-list').textContent,/Verified/);assert.equal(reads,2);
});

test('Unconfirmed publication is distinct and cannot be repeated after selecting another generation',async t=>{
  const v=row('150.0.1.0'), other={...row('150.0.2.0'),asset:{...row().asset,sha256:'e'.repeat(64)}};
  let starts=[], inventory=[], reads=0;
  const u=await open(t,{ListKernelVersions:async()=>[v,other],ListInstalledKernels:async()=>{reads++;return inventory},
    BeginKernelInstall:async(k,tag,digest,beta)=>{starts.push({k,tag,digest,beta});return status(tag===v.tag?v:other,tag===v.tag?'publication_unconfirmed':'failed')},
    GetKernelInstallStatus(){throw Error('Unexpected terminal poll')},CancelKernelInstall(){throw Error('Unexpected terminal cancel')}});
  u.button('Get available versions').click();await until(()=>!u.button('Install selected version').disabled);
  u.choose(u.find('#km-version-select'),v.tag);u.button('Install selected version').click();
  await until(()=>u.find('.km-banner')?.textContent.includes('visible installed generation could not be confirmed'));
  assert(u.button('Status unavailable').disabled);assert.equal(starts.length,1);
  u.choose(u.find('#km-version-select'),other.tag);await until(()=>!u.button('Install selected version').disabled);
  u.button('Install selected version').click();await until(()=>u.find('.km-banner')?.textContent.includes('Installation failed'));
  u.choose(u.find('#km-version-select'),v.tag);await until(()=>u.button('Status unavailable'));
  assert(u.button('Status unavailable').disabled);assert.equal(starts.length,2);
  await until(()=>!u.button('Refresh').disabled);const expectedReads=reads+1;u.button('Refresh').click();await until(()=>reads===expectedReads&&!u.button('Refresh').disabled);
  assert(u.button('Status unavailable').disabled);assert.equal(starts.length,2);
  inventory=[{kernel,tag:v.tag,sha256:sha,state:'verified'}];u.button('Refresh').click();
  await until(()=>u.button('Installed'));assert(u.button('Installed').disabled);
  assert.equal(starts.length,2);assert.doesNotMatch(u.root.innerHTML,/private\/job-error/);
});

test('Compatibility looks up exact selected verified generation only on explicit request; refresh invalidates evidence',async t=>{
  const tag='150.0.1.0',calls=[];let resolveReport,reads=0;
  const staticReport={target:{kernel,tag,archiveSha256:sha,treeSha256:'d'.repeat(64),platform:{os:'linux',arch:'amd64'}},artifactReviewed:true,versionObserved:'/private/raw-version',managedProfileDirectory:{supported:false,evidence:'artifact-help',reason:'/private/raw-reason'},uiLanguage:{supported:false,evidence:'upstream-documentation'},uiTheme:{supported:false,evidence:'unreviewed'}};
  const u=await open(t,{ListKernelVersions:async()=>[],ListInstalledKernels:async()=>{reads++;return [{kernel,tag,sha256:sha,state:'verified'},history('150.0.2.0','corrupt')]},BeginKernelInstall(){throw Error('Unexpected')},GetKernelInstallStatus(){throw Error('Unexpected')},CancelKernelInstall(){throw Error('Unexpected')},GetPreviewKernelCapabilities:(...args)=>{calls.push(args);return new Promise(resolve=>resolveReport=resolve)}});
  await until(()=>u.find('#km-capability-generation'));
  assert.equal(calls.length,0);
  assert.equal(u.find('#km-capability-generation').options.length,2);
  assert(u.button('View compatibility').disabled);
  u.choose(u.find('#km-capability-generation'),u.find('#km-capability-generation').options[1].value);
  await until(()=>!u.button('View compatibility').disabled);
  u.button('View compatibility').click();
  await until(()=>resolveReport);assert.deepEqual(calls,[[kernel,sha]]);
  assert(u.button('View compatibility').disabled);
  resolveReport(staticReport);
  await until(()=>u.find('.km-capability-panel').textContent.includes('Static review exists'));
  assert.match(u.find('.km-capability-panel').textContent,/Not confirmed as supported/);
  assert.doesNotMatch(u.root.innerHTML,/private\/raw-/);
  u.button('Refresh').click();await until(()=>reads===2&&!u.button('Refresh').disabled);
  assert.doesNotMatch(u.find('.km-capability-panel').textContent,/Static review exists/);
  assert.equal(calls.length,1);
  u.button('View compatibility').click();await until(()=>calls.length===2);
  u.button('Refresh').click();await until(()=>reads===3&&!u.button('Refresh').disabled);
  resolveReport(staticReport);await until(()=>!u.button('View compatibility').disabled);
  assert.doesNotMatch(u.find('.km-capability-panel').textContent,/Static review exists/);
  assert.equal(calls.length,2);
});

test('manual update indicator chooses stable over newer-published backport; checking or selecting never installs',async t=>{
  const older=row('149.0.5.0'), newer={...row('151.0.0.0'),asset:{...row().asset,sha256:'e'.repeat(64)}};
  let starts=0,failInventory=false;
  const u=await open(t,{ListKernelVersions:async()=>[older,newer],ListInstalledKernels:async()=>{
    if(failInventory)throw new Error('fixture inventory offline');
    return [history('150.0.0.0','verified')];
  },BeginKernelInstall:async()=>{starts++;throw Error('Unexpected')},GetKernelInstallStatus(){throw Error('Unexpected')},CancelKernelInstall(){throw Error('Unexpected')}});
  await until(()=>u.root.querySelectorAll('.km-row').length===1);
  assert.equal(u.find('[data-kernel-update]'),null);
  u.button('Get available versions').click();
  await until(()=>u.find('[data-kernel-update="available"]'));
  assert.match(u.find('[data-kernel-update]').textContent,/151\.0\.0\.0/);
  assert.equal(u.find('#km-version-select').value,older.tag);
  u.button('Select update').click();
  await until(()=>u.find('#km-version-select').value===newer.tag);
  assert.equal(starts,0);
  failInventory=true;u.button('Refresh').click();
  await until(()=>u.find('.km-inline-alert')&&u.find('[data-kernel-update]')===null);
  assert.equal(starts,0);
});

test('installed content subtotal follows family filter and vanishes on unverified refresh; malformed null is never an empty disk inventory',async t=>{
  let rows=[{...history('1','verified'),payloadBytes:2097152},{kernel:'camoucat',tag:'v150.0',state:'verified',sha256:'d'.repeat(64),payloadBytes:1048576},{state:'unverified'}];
  const u=await open(t,{ListKernelVersions:async()=>[],ListInstalledKernels:async()=>rows});
  const sum=()=>u.find('.km-footprint');
  await until(()=>sum()?.textContent.includes('3.0 MiB'));assert.match(sum().textContent,/2 measured.*1 not measured/);
  assert.match(sum().title,/excludes archives/);u.root.querySelectorAll('.km-segment-btn')[2].click();
  await until(()=>sum()?.textContent.includes('1.0 MiB'));assert.match(sum().textContent,/1 measured.*1 not measured/);
  rows=null;u.button('Refresh').click();await until(()=>u.find('.km-installed-section [role=alert]'));assert.equal(sum(),null);
  assert(!u.find('.km-inventory-empty'));assert(!u.root.textContent.includes('0.0 MiB'));
});

test('partial read-only host cannot turn malformed byte identities into an install or a size',async t=>{
  const u=await open(t,{ListKernelVersions:async()=>[row()],ListInstalledKernels:async()=>[
    {...history('1','verified'),sha256:sha+'\n',payloadBytes:33554432},{...history('2\n','verified'),payloadBytes:33554432}
  ]});
  await until(()=>u.find('.km-footprint'));
  assert.match(u.find('.km-footprint').textContent,/No verified size.*2 not measured/);
  assert(!u.find('.km-list').textContent.includes('32.0 MiB'));
  u.button('Get available versions').click();await until(()=>u.find('#km-version-select').options.length===2);
  assert.equal(u.button('Install selected version').disabled,true);
});

test('cache statistics are read-only and opt-in; stale, malformed or failed scans never become zero',async t=>{
  const fields={archiveCount:1,archiveBytes:2097152,partialCount:1,partialBytes:1048576,lockCount:2,unknownCount:1,unprovenCount:0};
  let call=0,wait,mode='pending';
  const u=await open(t,{ListKernelVersions:async()=>[],ListInstalledKernels:async()=>[history('1','verified')],
    GetKernelCacheStats:()=>{call++;if(mode==='pending')return new Promise(r=>wait=r);if(mode==='throw')throw Error('/private/PATH_CANARY');if(mode==='bad')return {status:'ready',totals:{}};return {status:mode}}});
  const button=()=>u.button('Check download cache'),result=()=>u.find('.km-cache-report');
  await until(()=>button()&&!button().disabled);assert.equal(call,0);
  const first=button();first.click();first.click();await until(()=>wait&&u.button('Checking local cache…')?.disabled);assert.equal(call,1);
  u.button('Refresh').click();await until(()=>button()&&!button().disabled);wait({status:'ready',totals:fields});await delay(30);assert.equal(result(),null);
  wait=undefined;button().click();await until(()=>wait);wait({status:'ready',totals:fields});await until(()=>result());assert.match(result().textContent,/2.0 MiB/);assert.match(result().textContent,/1.0 MiB/);assert.match(result().textContent,/Nothing was removed/);assert(result().querySelector('[title="2097152 B"]'));
  for(const [m,expected] of [['busy','Installation is active'],['changed','cache changed'],['limit','scan limit'],['bad','could not be confirmed'],['throw','could not be confirmed']]){
    mode=m;button().click();await until(()=>u.find('.km-cache-usage [role=status]')?.textContent.includes(expected));assert.equal(result(),null);assert.doesNotMatch(u.root.innerHTML,/PATH_CANARY/);
  }
  assert.equal(call,7);
});

test('A first cache click delivered at inventory commit stays pending through effects, then displays its one exact result',async t=>{
 let releaseInventory,finish,calls=0,clicks=0;
 const rows=new Promise(r=>releaseInventory=r);
 const u=await open(t,{ListKernelVersions:async()=>[],ListInstalledKernels:()=>rows,GetKernelCacheStats:()=>{++calls;return new Promise(r=>finish=r)}});
 const w=u.root.ownerDocument.defaultView;
 const observer=new w.MutationObserver(()=>{
   const b=u.button('Check download cache');if(!b||b.disabled||clicks)return;
   ++clicks;observer.disconnect();b.click();b.click();
 });
 observer.observe(u.root,{childList:true,subtree:true,attributes:true});t.after(()=>observer.disconnect());
 releaseInventory([history('1','verified')]);
 await until(()=>clicks===1&&calls===1&&!!finish&&u.button('Checking local cache…')?.disabled);
 await delay(50);assert(u.button('Checking local cache…')?.disabled);assert.equal(calls,1);
 finish({status:'ready',totals:{archiveCount:1,archiveBytes:1536,partialCount:0,partialBytes:0,lockCount:0,unknownCount:0,unprovenCount:0}});
 await until(()=>u.find('.km-cache-report [title="1536 B"]'));assert.equal(calls,1);
});

test('A failed or pending reread cannot offer an install from stale emptiness or claim a current count',async t=>{
  const v=row();let resolveRead, rejectRead, scans=0, writes=0;
  const u=await open(t,{ListKernelVersions:async()=>[v],ListInstalledKernels:()=>{scans++;return new Promise((ok,no)=>{resolveRead=ok;rejectRead=no})},
    BeginKernelInstall:()=>{writes++;throw Error('unexpected')},GetKernelInstallStatus(){throw Error('unexpected')},CancelKernelInstall(){throw Error('unexpected')}});
  u.button('Get available versions').click();await until(()=>u.find('#km-version-select').options.length===2&&scans===1);
  u.choose(u.find('#km-version-select'),v.tag);await until(()=>u.find('#km-version-select').value===v.tag);
  await delay(0);
  const install=()=>u.button('Install selected version');
  assert.equal(install().disabled,false,'explicit catalog-pinned first install remains independent of an initial scan');
  resolveRead([]);await until(()=>!install().disabled&&u.find('.km-inventory-empty'));
  u.find('.km-header-actions button').click();await until(()=>scans===2);
  assert.equal(install().disabled,true,'refresh cannot turn a stale list into authority');
  rejectRead(Error('unavailable'));await until(()=>u.root.textContent.includes('Refresh failed.'));
  assert.equal(install().disabled,true);
  assert.doesNotMatch(u.find('.km-installed-section').textContent,/No installed kernels\./);
  assert.equal(u.find('.km-summary-number').textContent,'—');
  install().click();assert.equal(writes,0);
  u.find('.km-header-actions button').click();await until(()=>scans===3);
  resolveRead([{kernel,tag:v.tag,sha256:sha,state:'verified'}]);
  await until(()=>u.find('#km-version-select').selectedOptions[0]?.textContent?.includes(' · Installed'));
  assert.equal(writes,0);
});

const jammyArchive='c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963';
const jammyRow={kernel,tag:'158.0.8127.107',sha256:jammyArchive,state:'verified'};
const jammyReport={target:{kernel,tag:jammyRow.tag,archiveSha256:jammyArchive,treeSha256:'c296e527fd6a53647aa75ab3c13acc7d7225f883c63f7265e367e7388b2c750d',platform:{os:'linux',arch:'amd64'}},artifactReviewed:true,managedProfileDirectory:{supported:false,evidence:'native-restart-integrity-rejected',reason:'/private/ignored'},uiLanguage:{supported:false,evidence:'upstream-documentation'},uiTheme:{supported:false,evidence:'upstream-documentation'}};
const riskSelector='[data-kernel-restart-risk=historical]';
for(const [locale,review,expected] of [['en-US','View compatibility',/Historical restart risk.*before the second start/i],['zh-CN','查看兼容性',/历史重启风险.*第二轮尚未启动/],['ru-RU','Совместимость',/Исторический риск.*До второго запуска/]])test('Built entry localized historical restart warning with exact verified selection: '+locale,async t=>{
 let calls=[];
 const u=await open(t,{ListKernelVersions:async()=>[],ListInstalledKernels:async()=>[jammyRow],GetPreviewKernelCapabilities:async(...args)=>{calls.push(args);return jammyReport},BeginKernelInstall(){throw Error('unexpected install')}},locale);
 await until(()=>u.find('#km-capability-generation'));
 assert.equal(u.find(riskSelector),null);assert.deepEqual(calls,[]);
 u.choose(u.find('#km-capability-generation'),u.find('#km-capability-generation').options[1].value);
 await until(()=>!u.button(review).disabled);u.button(review).click();
 await until(()=>u.find(riskSelector));assert.deepEqual(calls,[[kernel,jammyArchive]]);
 assert.match(u.find(riskSelector).textContent,expected);assert.match(u.find(riskSelector).textContent,/53196704696/);assert.doesNotMatch(u.root.innerHTML,/private\/ignored/);
 assert.equal(u.find(riskSelector).querySelectorAll('button').length,0);
});
test('Exact restart risk is hidden for older report, forged target, stale response and failed inventory refresh',async t=>{
 let reads=0,failInvent=false,calls=0,resolveReport;
 let next=async()=>({...jammyReport,managedProfileDirectory:{supported:false,evidence:'upstream-documentation'}});
 const u=await open(t,{ListKernelVersions:async()=>[],ListInstalledKernels:async()=>{reads++;if(failInvent)throw Error('inventory unavailable');return [jammyRow]},GetPreviewKernelCapabilities:async()=>{calls++;return next()}});
 await until(()=>u.find('#km-capability-generation'));
 u.choose(u.find('#km-capability-generation'),u.find('#km-capability-generation').options[1].value);await until(()=>!u.button('View compatibility').disabled);
 u.button('View compatibility').click();await until(()=>u.find('.km-capability-panel').textContent.includes('Static review exists'));assert.equal(u.find(riskSelector),null);
 next=async()=>({...jammyReport,target:{...jammyReport.target,platform:{os:'windows',arch:'amd64'}}});u.button('View compatibility').click();
 await until(()=>u.find('.km-capability-panel [role=alert]'));assert.equal(u.find(riskSelector),null);
 next=async()=>jammyReport;u.button('View compatibility').click();await until(()=>u.find(riskSelector));
 failInvent=true;u.button('Refresh').click();await until(()=>reads===2&&!u.button('Refresh').disabled);
 assert.equal(u.find(riskSelector),null);assert(u.button('View compatibility')?.disabled??true);
 failInvent=false;u.button('Refresh').click();await until(()=>reads===3&&!u.button('Refresh').disabled);
 assert.equal(u.find(riskSelector),null);await until(()=>!u.button('View compatibility').disabled);
 next=()=>new Promise(resolve=>resolveReport=resolve);u.button('View compatibility').click();await until(()=>resolveReport);
 failInvent=true;u.button('Refresh').click();await until(()=>reads===4&&!u.button('Refresh').disabled);resolveReport(jammyReport);await delay(40);
 assert.equal(u.find(riskSelector),null);assert.equal(calls,4);
});
