import {errorMessage,parseProfile,isActiveProfile,type Profile,type ProfileBinding,type Snapshot} from './data';
import {sameObservedProfile} from './favorite';
export type BlankPageOutcome='saved'|'durability'|'stale'|'uncertain';
export type BlankPageReceipt={profile:Profile;outcome:'saved'|'durability'};
export function canSetBlankPage(binding:ProfileBinding|undefined,row:Profile):boolean{
  return isActiveProfile(binding,row)&&typeof binding?.SetPreviewProfileOpenBlankPage==='function'&&typeof row.openBlankPage==='boolean'&&typeof row.favorite==='boolean'&&typeof row.remark==='string'&&typeof row.kernelDigest==='string'&&/^[0-9a-f]{64}$/.test(row.kernelDigest)&&Number.isSafeInteger(row.revision)&&row.revision>0&&row.revision<Number.MAX_SAFE_INTEGER;
}
export function parseBlankPageResult(raw:unknown,prior:Profile,wanted:boolean):BlankPageReceipt{
  if(prior.archived===true||typeof prior.openBlankPage!=='boolean'||typeof wanted!=='boolean'||wanted===prior.openBlankPage||typeof prior.favorite!=='boolean'||typeof prior.remark!=='string'||typeof prior.kernelDigest!=='string'||!raw||typeof raw!=='object')throw Error('Unconfirmed startup preference result');
  const wire=raw as Record<string,unknown>;
  if(typeof wire.durabilityUncertain!=='boolean')throw Error('Unconfirmed startup preference durability');
  const profile=parseProfile(wire.profile);
  if(!sameObservedProfile(profile,{...prior,openBlankPage:wanted,revision:prior.revision+1}))throw Error('Unconfirmed startup preference change');
  return {profile,outcome:wire.durabilityUncertain?'durability':'saved'};
}
export function confirmedBlankPageObservation(receipt:BlankPageReceipt,snapshot:Snapshot|undefined):boolean{
  const current=snapshot?.profiles.find(p=>p.id===receipt.profile.id);
  return !!current&&sameObservedProfile(current,receipt.profile);
}
export function blankPageError(error:unknown):BlankPageOutcome{return errorMessage(error)==='preview record revision is stale'?'stale':'uncertain'}
const en={label:'Request blank page at startup',native:'Browser-native startup',blank:'Blank page requested',scope:'Applies on next launch only. Requests about:blank, without changing the browser’s own startup preferences.',saving:'Saving startup page request…',saved:'Startup page request saved and reread; effective from the next launch.',durability:'Startup page request published, but disk durability was not confirmed. Check the current profile before retrying.',stale:'The profile changed. Check its current revision before editing again.',uncertain:'Could not confirm the startup page request. Check the refreshed profile before retrying.'};
const zh:typeof en={label:'启动时请求空白页',native:'浏览器默认启动',blank:'已请求空白页',scope:'仅在下次启动时生效。请求 about:blank，不修改浏览器自己的启动设置。',saving:'正在保存启动页请求…',saved:'启动页请求已保存并重新读取；下次启动时使用。',durability:'启动页请求已发布，但磁盘持久性未确认。请检查当前环境再尝试。',stale:'环境已经改变。再次编辑前请检查当前版本。',uncertain:'无法确认启动页请求。请检查刷新后的环境再尝试。'};
const ru:typeof en={label:'Запрашивать пустую страницу при запуске',native:'Обычный запуск браузера',blank:'Запрошена пустая страница',scope:'Только при следующем запуске. Запрос about:blank не меняет собственные настройки запуска браузера.',saving:'Сохранение запроса стартовой страницы…',saved:'Запрос сохранён и повторно прочитан. Применяется при следующем запуске.',durability:'Запрос опубликован, но сохранность на диске не подтверждена. Проверьте профиль перед повтором.',stale:'Профиль изменился. Проверьте текущую ревизию перед правкой.',uncertain:'Не удалось подтвердить запрос стартовой страницы. Проверьте обновлённый профиль перед повтором.'};
export function blankPageLabels(locale:string){const language=locale.toLowerCase().split('-')[0];return language==='en'?en:language==='ru'?ru:zh;}
