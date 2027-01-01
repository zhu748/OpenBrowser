import type {InstalledKernel} from './kernelInstall';
import {strings,type Strings} from './strings';

export type ReferenceReport={status:'ready';active:number;archived:number}|{status:'invalid'|'unavailable'|'busy'|'changed'};
export function parseKernelReferences(raw:unknown,selected:InstalledKernel):ReferenceReport{
  if(typeof raw!=='object'||raw===null||Array.isArray(raw))return {status:'unavailable'};
  const r=raw as Record<string,unknown>;
  if(r.status!=='ready'){
    // A failure must not carry successful data, even if a stale backend sends it.
    if(r.counts!==undefined||r.kernel!==undefined||r.tag!==undefined||r.sha256!==undefined)return {status:'unavailable'};
    return {status:r.status==='busy'||r.status==='changed'||r.status==='invalid'?r.status:'unavailable'};
  }
  const c=r.counts as Record<string,unknown>|undefined;
  if(!selected.kernel||selected.state!=='verified'||r.kernel!==selected.kernel||r.tag!==selected.tag||r.sha256!==selected.sha256||
    !c||typeof c!=='object'||Array.isArray(c)||typeof c.active!=='number'||typeof c.archived!=='number'||
    !Number.isSafeInteger(c.active)||!Number.isSafeInteger(c.archived)||c.active<0||c.archived<0||c.active+c.archived>10000)return {status:'unavailable'};
  return {status:'ready',active:c.active,archived:c.archived};
}
const copy={
  en:{button:'Check local window references',checking:'Checking local references…',active:'Active metadata',archived:'Archived metadata',scope:'Point-in-time counts for this exact generation in the open preview workspace only. Zero does not mean safe to remove. Backups, templates, running processes and other user data are not checked.',invalid:'Invalid generation selection. Refresh installed versions.',busy:'A local operation is busy. Try again when it finishes.',changed:'Local state changed or could not be confirmed. Refresh and check again.',unavailable:'References unavailable. Open the Profiles page to initialize the preview catalog, then refresh and check again.'},
  zh:{button:'查看本地窗口引用',checking:'正在核对本地引用…',active:'活动窗口元数据',archived:'已归档窗口元数据',scope:'仅统计当前已打开的预览工作区中这一确切安装代的元数据，结果为瞬时观测。零不代表可安全删除；未检查备份、模板、运行中进程及其他用户数据。',invalid:'安装代选择无效，请刷新已安装版本。',busy:'本地操作正在进行，请结束后重试。',changed:'本地状态已变化或无法核对，请刷新后重新查询。',unavailable:'引用不可用，请先打开窗口页初始化预览目录，再刷新并查询。'},
  ru:{button:'Проверить локальные ссылки окон',checking:'Проверка локальных ссылок…',active:'Активные метаданные',archived:'Архивные метаданные',scope:'Моментальный подсчёт для этой точной версии в открытом рабочем пространстве предпросмотра. Ноль не означает, что удаление безопасно. Резервные копии, шаблоны, запущенные процессы и данные других пользователей не проверяются.',invalid:'Неверный выбор версии. Обновите установленные версии.',busy:'Выполняется локальная операция. Повторите после завершения.',changed:'Локальное состояние изменилось или не подтверждено. Обновите и повторите проверку.',unavailable:'Ссылки недоступны. Откройте страницу профилей для инициализации каталога, затем обновите и повторите проверку.'},
};
export const referenceStrings=(t:Strings)=>t===strings('en')[1]?copy.en:t===strings('ru')[1]?copy.ru:copy.zh;
