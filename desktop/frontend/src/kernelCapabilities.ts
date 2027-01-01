import type {InstalledKernel} from './kernelInstall';
import type {Strings} from './strings';
export type Evidence='unreviewed'|'upstream-documentation'|'artifact-help'|'native-profile-lifecycle';
export type KernelCapabilities={reviewed:boolean;platform:string;treeSHA256:string;managedProfileDirectory:Evidence;uiLanguage:Evidence;uiTheme:Evidence};
const obj=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null&&!Array.isArray(x);
const digest=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const evidence=(x:unknown,nativeDirectory=false):Evidence=>{
  if(!obj(x)||x.supported!==false||!(x.evidence==='unreviewed'||x.evidence==='upstream-documentation'||x.evidence==='artifact-help'||nativeDirectory&&x.evidence==='native-profile-lifecycle'))throw new Error('Unconfirmed capability report');
  return x.evidence;
};
// Consume only fixed evidence categories. Free-form diagnostics and version
// strings are not rendered. A future enabled option requires a separate review.
export function parseKernelCapabilities(raw:unknown,row:InstalledKernel):KernelCapabilities{
  if(row.state!=='verified'||!row.kernel||!digest(row.sha256)||!obj(raw)||!obj(raw.target)||!obj(raw.target.platform)
    ||raw.target.kernel!==row.kernel||raw.target.tag!==row.tag||raw.target.archiveSha256!==row.sha256||!digest(raw.target.treeSha256)
    ||typeof raw.artifactReviewed!=='boolean')throw new Error('Unconfirmed capability report');
  const {os,arch}=raw.target.platform;
  if(!(os==='linux'||os==='windows'||os==='darwin')||!(arch==='amd64'||arch==='arm64'||arch==='386'))throw new Error('Unconfirmed capability report');
  const result={reviewed:raw.artifactReviewed,platform:os+'/'+arch,treeSHA256:raw.target.treeSha256,managedProfileDirectory:evidence(raw.managedProfileDirectory,true),uiLanguage:evidence(raw.uiLanguage),uiTheme:evidence(raw.uiTheme)};
  // Native lifecycle observation belongs only to the recorded exact payload.
  // Do not promote other builds or browser preference support from this record.
  if(result.managedProfileDirectory==='native-profile-lifecycle'&&(!result.reviewed||row.kernel!=='camoucat'||row.tag!=='v159.0-beta.54'||row.sha256!=='120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336'||result.treeSHA256!=='714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22'||result.platform!=='linux/amd64'))throw new Error('Unconfirmed native observation');
  if(!result.reviewed&&[result.managedProfileDirectory,result.uiLanguage,result.uiTheme].some(v=>v!=='unreviewed'))throw new Error('Unconfirmed capability report');
  return result;
}
const zh={review:'查看兼容性',checking:'正在校验所选安装版本…',failed:'无法确认所选安装版本的兼容性记录。请刷新库存后手动重试。',reviewed:'该精确版本有静态审查记录',notReviewed:'该精确版本尚未静态审查',note:'显示静态及已记录的历史测试证据，不保证当前启动成功或支持修改设置。',profile:'托管数据目录',language:'浏览器界面语言',theme:'浏览器主题',disabled:'未确认支持','unreviewed':'未审查','upstream-documentation':'上游文档','artifact-help':'该版本帮助信息','native-profile-lifecycle':'隔离环境双环境启停及同目录重启记录',observed:'历史原生运行已观测'};
const en:typeof zh={review:'View compatibility',checking:'Verifying the selected installed generation…',failed:'Compatibility evidence could not be confirmed. Refresh inventory and retry manually.',reviewed:'Static review exists for this exact generation',notReviewed:'This exact generation has not been reviewed',note:'Static and recorded historical test evidence only; not a guarantee of current launch success or permission to change settings.',profile:'Managed data directory',language:'Browser UI language',theme:'Browser theme',disabled:'Not confirmed as supported','unreviewed':'Unreviewed','upstream-documentation':'Upstream documentation','artifact-help':'Artifact help','native-profile-lifecycle':'Recorded isolated two-profile stop/restart and same-directory reuse',observed:'Historical native lifecycle observed'};
const ru:typeof zh={review:'Совместимость',checking:'Проверка выбранной установленной версии…',failed:'Совместимость не подтверждена. Обновите список и повторите вручную.',reviewed:'Есть статическая проверка этой точной версии',notReviewed:'Эта точная версия ещё не проверена',note:'Статические сведения и результаты прошлых тестов; не гарантия текущего запуска или разрешение менять настройки.',profile:'Управляемый каталог данных',language:'Язык интерфейса браузера',theme:'Тема браузера',disabled:'Поддержка не подтверждена','unreviewed':'Не проверено','upstream-documentation':'Документация исходного проекта','artifact-help':'Справка этой версии','native-profile-lifecycle':'Изолированная проверка двух профилей и повторного запуска с тем же каталогом',observed:'Наблюдался цикл запуска в прошлом'};
export const capabilityStrings=(t:Strings)=>t.title==='Kernel Management'?en:t.title==='Управление ядрами'?ru:zh;
