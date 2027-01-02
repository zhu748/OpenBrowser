import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseCapabilitiesView,parseFingerprint,parseFingerprintMutation,classifyFingerprintError,formFromConfig,configFromForm,sameForm,supportsFingerprintEditor} from '../fingerprint.ts';

const chromiumView=()=>parseCapabilitiesView({family:'chromium',hostPlatform:'linux',capabilities:{family:'chromium',platforms:['windows','macos','linux'],crossOSRendering:true,platformVersion:true,brand:true,brands:['Chrome','Edge'],brandVersion:true,seedDriven:true,hardwareConcurrency:true,language:true,acceptLanguage:true,timezone:true,webrtcPolicy:true,disableSpoofing:['font','audio','canvas','clientrects','gpu'],screen:false,proxy:true,proxyAuth:false,arbitraryUserAgent:false},options:{locales:[{language:'en-US',timezone:'America/New_York',region:'US'},{language:'ja-JP',timezone:'Asia/Tokyo',region:'JP'}],brands:['Chrome','Edge'],cores:[4,8],platforms:['windows','macos','linux']}});
const firefoxView=()=>parseCapabilitiesView({family:'firefox',hostPlatform:'linux',capabilities:{family:'firefox',platforms:['windows','macos','linux'],crossOSRendering:false,brand:false,hardwareConcurrency:true,language:true,timezone:true,webrtcPolicy:false,disableSpoofing:[],screen:true},options:{locales:[{language:'en-US',timezone:'America/New_York',region:'US'}],brands:[],cores:[4,8],platforms:['windows','macos','linux']}});

test('parseFingerprint projects a stored identity and rejects malformed ones',()=>{
  const cfg=parseFingerprint({schema:1,family:'chromium',seed:42,platform:'windows',language:'de-DE',timezone:'Europe/Berlin',hardwareConcurrency:8,brand:'Chrome',webrtc:'proxy_only',disableSpoofing:['gpu']});
  assert.deepEqual(cfg,{schema:1,family:'chromium',seed:42,platform:'windows',language:'de-DE',timezone:'Europe/Berlin',brand:'Chrome',hardwareConcurrency:8,webrtc:'proxy_only',disableSpoofing:['gpu']});
  assert.equal(parseFingerprint(undefined),undefined);
  assert.throws(()=>parseFingerprint({schema:1,family:'chromium',seed:-1,platform:'windows',language:'en-US'}));
  assert.throws(()=>parseFingerprint({schema:1,family:'chromium',seed:1,platform:'android',language:'en-US'}));
  assert.throws(()=>parseFingerprint({schema:1,family:'chromium',seed:1,platform:'windows',language:'en-US',disableSpoofing:['battery']}));
});

test('form round trip only includes fields the kernel supports',()=>{
  const view=chromiumView();
  const start=formFromConfig(undefined,view);
  assert.equal(start.platform,'linux');assert.equal(start.webrtc,'proxy_only');assert.equal(start.brand,'');
  const edited={...start,platform:'macos',language:'ja-JP',timezone:'Asia/Tokyo',cores:'8',brand:'Edge',disableSpoofing:['gpu']};
  assert.equal(sameForm(start,edited),false);
  const cfg=configFromForm(edited,undefined,view);
  assert.equal(cfg.platform,'macos');assert.equal(cfg.timezone,'Asia/Tokyo');assert.equal(cfg.brand,'Edge');assert.equal(cfg.hardwareConcurrency,8);assert.deepEqual(cfg.disableSpoofing,['gpu']);assert.equal(cfg.screen,undefined);
  const ff=firefoxView(),ffForm={...formFromConfig(undefined,ff),platform:'windows',brand:'Edge',webrtc:'proxy_only',disableSpoofing:['gpu'],screenKey:'1440x900@2'};
  const ffCfg=configFromForm(ffForm,undefined,ff);
  assert.equal(ffCfg.brand,undefined);assert.equal(ffCfg.webrtc,undefined);assert.equal(ffCfg.disableSpoofing,undefined);
  assert.deepEqual(ffCfg.screen,{width:1440,height:900,availWidth:1440,availHeight:875,devicePixelRatio:2});
});

test('error classification uses the backend token, never localized text',()=>{
  assert.deepEqual(classifyFingerprintError(new Error('[fingerprint reason=platform unsupported] platform: android')),{outcome:'unsupported',reason:'platform'});
  assert.deepEqual(classifyFingerprintError(new Error('[fingerprint reason=language invalid] language: not a language!')),{outcome:'invalid',reason:'language'});
  assert.equal(classifyFingerprintError(new Error('preview record revision is stale')),'stale');
  assert.equal(classifyFingerprintError(new Error('something else')),'uncertain');
  assert.deepEqual(parseFingerprintMutation({profile:{id:'x'},fingerprint:null}),{profile:{id:'x'},fingerprint:null});
  assert.equal(supportsFingerprintEditor({}),false);
  assert.equal(supportsFingerprintEditor({GetKernelFingerprintCapabilities(){},SetPreviewProfileFingerprint(){},RandomizePreviewProfileFingerprint(){}}),true);
});
