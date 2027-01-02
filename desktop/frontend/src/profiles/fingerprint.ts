// Fingerprint identity model: typed projection of the backend's normalized
// configuration, the kernel capability matrix and the form state used by the
// editor. Pure functions only; no binding calls.

export type Screen = {width:number; height:number; availWidth:number; availHeight:number; devicePixelRatio:number};
export type Fingerprint = {
  schema:number; family:'chromium'|'firefox'; seed:number; platform:string; platformVersion?:string; brand?:string; brandVersion?:string; userAgent?:string;
  hardwareConcurrency?:number; language:string; timezone?:string; webrtc?:''|'proxy_only'|'default'; disableSpoofing?:string[]; screen?:Screen;
};
export type Capabilities = {
  family:string; platforms:string[]; crossOSRendering:boolean; platformVersion:boolean; brand:boolean; brands:string[]; brandVersion:boolean;
  seedDriven:boolean; hardwareConcurrency:boolean; language:boolean; acceptLanguage:boolean; timezone:boolean; webrtcPolicy:boolean;
  disableSpoofing?:string[]; screen:boolean; proxy:boolean; proxyAuth:boolean; arbitraryUserAgent:boolean;
};
export type Locale = {language:string; timezone:string; region:string};
export type CapabilitiesView = {family:string; capabilities:Capabilities; options:{locales:Locale[]; brands:string[]; cores:number[]; platforms:string[]}; hostPlatform:string};
export type FingerprintMutation = {profile:unknown; fingerprint?:Fingerprint|null; durabilityUncertain?:boolean};
export type FingerprintOutcome = 'saved'|'stale'|'invalid'|'unsupported'|'unavailable'|'uncertain';

const rec = (x:unknown):x is Record<string,unknown> => typeof x==='object'&&x!==null;
const str = (x:unknown):x is string => typeof x==='string';
const int = (x:unknown):x is number => typeof x==='number'&&Number.isSafeInteger(x);
const platformPattern = /^(windows|macos|linux)$/;
const languagePattern = /^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|[0-9]{3}))?$/;
const timezonePattern = /^[A-Za-z0-9_+\-]+(\/[A-Za-z0-9_+\-]+){0,3}$/;
const versionPattern = /^[0-9]+(\.[0-9]+){0,3}$/;
const spoofDomains = new Set(['font','audio','canvas','clientrects','gpu']);

export function parseFingerprint(x:unknown):Fingerprint|undefined {
  if (x===undefined||x===null) return undefined;
  if (!rec(x)||!int(x.schema)||x.schema<1||!(x.family==='chromium'||x.family==='firefox')||!int(x.seed)||x.seed<0||!str(x.platform)||!platformPattern.test(x.platform)||!str(x.language)||!languagePattern.test(x.language)) throw new Error('Invalid fingerprint configuration');
  if (x.platformVersion!==undefined&&(!str(x.platformVersion)||!versionPattern.test(x.platformVersion))) throw new Error('Invalid fingerprint configuration');
  if (x.brand!==undefined&&(!str(x.brand)||!/^[A-Za-z][A-Za-z0-9 ]{0,31}$/.test(x.brand))) throw new Error('Invalid fingerprint configuration');
  if (x.brandVersion!==undefined&&(!str(x.brandVersion)||!versionPattern.test(x.brandVersion))) throw new Error('Invalid fingerprint configuration');
  if (x.userAgent!==undefined&&(!str(x.userAgent)||x.userAgent.length>512||x.userAgent.trim()!==x.userAgent||/[^ -~]/.test(x.userAgent))) throw new Error('Invalid fingerprint configuration');
  if (x.hardwareConcurrency!==undefined&&(!int(x.hardwareConcurrency)||x.hardwareConcurrency<1||x.hardwareConcurrency>64)) throw new Error('Invalid fingerprint configuration');
  if (x.timezone!==undefined&&(!str(x.timezone)||!timezonePattern.test(x.timezone))) throw new Error('Invalid fingerprint configuration');
  if (x.webrtc!==undefined&&x.webrtc!==''&&x.webrtc!=='proxy_only'&&x.webrtc!=='default') throw new Error('Invalid fingerprint configuration');
  if (x.disableSpoofing!==undefined&&(!Array.isArray(x.disableSpoofing)||x.disableSpoofing.some(v=>!str(v)||!spoofDomains.has(v)))) throw new Error('Invalid fingerprint configuration');
  let screen:Screen|undefined;
  if (x.screen!==undefined) {
    const s = x.screen;
    if (!rec(s)||!int(s.width)||!int(s.height)||!int(s.availWidth)||!int(s.availHeight)||typeof s.devicePixelRatio!=='number') throw new Error('Invalid fingerprint configuration');
    screen = {width:s.width,height:s.height,availWidth:s.availWidth,availHeight:s.availHeight,devicePixelRatio:s.devicePixelRatio};
  }
  return {schema:x.schema,family:x.family,seed:x.seed,platform:x.platform,language:x.language,...(str(x.platformVersion)?{platformVersion:x.platformVersion}:{}),...(str(x.brand)?{brand:x.brand}:{}),...(str(x.brandVersion)?{brandVersion:x.brandVersion}:{}),...(str(x.userAgent)?{userAgent:x.userAgent}:{}),...(int(x.hardwareConcurrency)?{hardwareConcurrency:x.hardwareConcurrency}:{}),...(str(x.timezone)?{timezone:x.timezone}:{}),...(x.webrtc!==undefined?{webrtc:x.webrtc as Fingerprint['webrtc']}:{}),...(Array.isArray(x.disableSpoofing)?{disableSpoofing:x.disableSpoofing.filter((v):v is string=>typeof v==='string')}:{}),...(screen?{screen}:{})};
}

export function parseCapabilitiesView(x:unknown):CapabilitiesView {
  if (!rec(x)||!str(x.family)||!rec(x.capabilities)||!rec(x.options)||!Array.isArray(x.options.locales)||!Array.isArray(x.options.brands)||!Array.isArray(x.options.cores)||!Array.isArray(x.options.platforms)||!Array.isArray(x.capabilities.platforms)) throw new Error('Invalid fingerprint capabilities');
  const c = x.capabilities;
  return {family:x.family,capabilities:{family:x.family,platforms:x.capabilities.platforms.filter((p):p is string=>typeof p==='string'),crossOSRendering:c.crossOSRendering===true,platformVersion:c.platformVersion===true,brand:c.brand===true,brands:(Array.isArray(c.brands)?c.brands:[]).filter((b):b is string=>typeof b==='string'),brandVersion:c.brandVersion===true,seedDriven:c.seedDriven===true,hardwareConcurrency:c.hardwareConcurrency===true,language:c.language===true,acceptLanguage:c.acceptLanguage===true,timezone:c.timezone===true,webrtcPolicy:c.webrtcPolicy===true,disableSpoofing:Array.isArray(c.disableSpoofing)?c.disableSpoofing.filter((d):d is string=>typeof d==='string'&&spoofDomains.has(d)):[],screen:c.screen===true,proxy:c.proxy===true,proxyAuth:c.proxyAuth===true,arbitraryUserAgent:c.arbitraryUserAgent===true},options:{locales:x.options.locales.flatMap(l=>rec(l)&&str(l.language)&&str(l.timezone)?[{language:l.language,timezone:l.timezone,region:typeof l.region==='string'?l.region:''}]:[]),brands:x.options.brands.filter((b):b is string=>typeof b==='string'),cores:x.options.cores.filter((n):n is number=>int(n)),platforms:x.options.platforms.filter((p):p is string=>typeof p==='string')},hostPlatform:str(x.hostPlatform)?x.hostPlatform:''};
}

export function parseFingerprintMutation(x:unknown):FingerprintMutation {
  if (!rec(x)||!rec(x.profile)) throw new Error('Invalid fingerprint mutation');
  return {profile:x.profile,...(x.fingerprint===null?{fingerprint:null}:parseFingerprint(x.fingerprint)?{fingerprint:parseFingerprint(x.fingerprint)}:{}),...(x.durabilityUncertain===true?{durabilityUncertain:true}:{})};
}

// Field names the backend reports for unsupported/invalid values.
export type FieldReason = 'schema'|'family'|'seed'|'platform'|'platformVersion'|'brand'|'brandVersion'|'userAgent'|'hardwareConcurrency'|'language'|'timezone'|'webrtc'|'disableSpoofing'|'screen'|'unknown';
export type FingerprintFailure = {outcome:'invalid'|'unsupported'; reason:FieldReason};
const reasons:FieldReason[] = ['schema','family','seed','platform','platformVersion','brand','brandVersion','userAgent','hardwareConcurrency','language','timezone','webrtc','disableSpoofing','screen'];

// Classifies a binding error without parsing localized text: the backend
// returns a typed {reason, unsupported} pair through the Wails error chain.
export function classifyFingerprintError(e:unknown):FingerprintFailure|'stale'|'unavailable'|'uncertain' {
  const text = e instanceof Error?e.message:String(e);
  const token = /\[fingerprint reason=([a-zA-Z]+) (unsupported|invalid)\]/.exec(text);
  if (token&&token[1]&&token[2]) return {outcome:token[2] as 'unsupported'|'invalid',reason:(reasons as readonly string[]).includes(token[1])?token[1] as FieldReason:'unknown'};
  if (/stale|revision/i.test(text)) return 'stale';
  if (/not supported by this kernel/i.test(text)) return {outcome:'unsupported',reason:'unknown'};
  if (/unavailable|not connected|no longer/i.test(text)) return 'unavailable';
  return 'uncertain';
}

export const SCREEN_PRESETS:readonly Screen[]=[
  {width:1920,height:1080,availWidth:1920,availHeight:1040,devicePixelRatio:1},
  {width:1440,height:900,availWidth:1440,availHeight:875,devicePixelRatio:2},
  {width:1536,height:864,availWidth:1536,availHeight:824,devicePixelRatio:1.25},
  {width:1366,height:768,availWidth:1366,availHeight:728,devicePixelRatio:1},
  {width:2560,height:1440,availWidth:2560,availHeight:1400,devicePixelRatio:1},
];
export const screenKeyOf=(s:Screen|undefined)=>s?`${s.width}x${s.height}@${s.devicePixelRatio}`:'';
export const screenFromKey=(key:string,current:Screen|undefined):Screen|undefined=>{
  if(current&&screenKeyOf(current)===key)return current;
  return SCREEN_PRESETS.find(s=>screenKeyOf(s)===key)??current;
};

// Form state bound to the editor inputs.
export type FingerprintForm = {platform:string; language:string; timezone:string; cores:string; brand:string; brandVersion:string; userAgent:string; platformVersion:string; webrtc:'proxy_only'|'default'; disableSpoofing:string[]; screenKey:string};
export function formFromConfig(cfg:Fingerprint|undefined, view:CapabilitiesView):FingerprintForm {
  const locale = view.options.locales.find(l=>l.language===cfg?.language);
  return {platform:cfg?.platform??view.hostPlatform,language:cfg?.language??'en-US',timezone:cfg?.timezone??locale?.timezone??'',cores:cfg?.hardwareConcurrency!==undefined?String(cfg.hardwareConcurrency):'',brand:cfg?.brand??'',brandVersion:cfg?.brandVersion??'',userAgent:cfg?.userAgent??'',platformVersion:cfg?.platformVersion??'',webrtc:cfg?.webrtc==='default'?'default':'proxy_only',disableSpoofing:[...(cfg?.disableSpoofing??[])],screenKey:screenKeyOf(cfg?.screen)};
}
export const sameForm = (a:FingerprintForm,b:FingerprintForm)=>a.platform===b.platform&&a.language===b.language&&a.timezone===b.timezone&&a.cores===b.cores&&a.brand===b.brand&&a.brandVersion===b.brandVersion&&a.userAgent===b.userAgent&&a.platformVersion===b.platformVersion&&a.webrtc===b.webrtc&&a.screenKey===b.screenKey&&a.disableSpoofing.length===b.disableSpoofing.length&&a.disableSpoofing.every((v,i)=>v===b.disableSpoofing[i]);

// Builds the submission from the form. Fields the kernel does not support
// are omitted rather than sent. The backend reconciles and validates again.
export function configFromForm(form:FingerprintForm, current:Fingerprint|undefined, view:CapabilitiesView):Fingerprint|null {
  const caps = view.capabilities;
  const locale = view.options.locales.find(l=>l.language===form.language);
  const cfg:Fingerprint = {schema:current?.schema??1,family:view.family as 'chromium'|'firefox',seed:current?.seed??0,platform:form.platform,language:form.language,...(form.timezone||locale?.timezone?{timezone:form.timezone||locale?.timezone}:{})};
  if (caps.brand&&form.brand) cfg.brand = form.brand;
  if (caps.brandVersion&&form.brandVersion) cfg.brandVersion = form.brandVersion;
  if (caps.arbitraryUserAgent&&form.userAgent) cfg.userAgent = form.userAgent;
  if (caps.platformVersion&&form.platformVersion) cfg.platformVersion = form.platformVersion;
  if (caps.hardwareConcurrency&&form.cores) cfg.hardwareConcurrency = Number(form.cores);
  if (caps.webrtcPolicy) cfg.webrtc = form.webrtc;
  if (caps.disableSpoofing&&caps.disableSpoofing.length>0&&form.disableSpoofing.length>0) cfg.disableSpoofing = [...form.disableSpoofing];
  if (caps.screen) cfg.screen = screenFromKey(form.screenKey, current?.screen);
  if (cfg.timezone===undefined) delete cfg.timezone;
  return cfg;
}

export const supportsFingerprintEditor = (binding:{GetKernelFingerprintCapabilities?:unknown;SetPreviewProfileFingerprint?:unknown;RandomizePreviewProfileFingerprint?:unknown}|undefined):boolean=>typeof binding?.GetKernelFingerprintCapabilities==='function'&&typeof binding?.SetPreviewProfileFingerprint==='function'&&typeof binding?.RandomizePreviewProfileFingerprint==='function';
