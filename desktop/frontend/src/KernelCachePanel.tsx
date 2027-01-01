import {useLayoutEffect,useRef,useState} from 'react';
import type {KernelBinding,InstalledKernel} from './kernelInstall';
import {readCacheReport,type CacheReport} from './kernelCacheStats';
import {formatMiB} from './kernelFootprint';
import {strings,type Strings} from './strings';
const copy={
  en:{button:'Check download cache',counting:'Checking local cache…',scope:'Logical sizes of stable cache entries only. Content hashes, occupied disk space and reclaimable space were not checked. Nothing was removed.',archives:'Archive entries (contents unchecked)',part:'Partial download entries',locks:'Lock entries (not lock ownership)',unknown:'Unrecognized entries',unproven:'Unmeasurable entries',busy:'Installation is active. Check again when finished.',unavailable:'Cache usage could not be confirmed.',changed:'The cache changed during the check. Read it again.',limit:'The scan limit was reached. No partial total is shown.'},
  zh:{button:'查看下载缓存',counting:'正在核对本地缓存…',scope:'仅统计两次读取一致的缓存条目的逻辑大小。本次不验证文件内容，不代表磁盘实际占用或可回收空间，也不会删除内容。',archives:'归档文件（未验证内容）',part:'部分下载条目',locks:'锁文件条目（不代表锁被占用）',unknown:'未识别条目',unproven:'不可计量条目',busy:'有安装正在进行，请稍后重新查看。',unavailable:'未能确认下载缓存用量。',changed:'缓存读取期间发生变化，请重新查看。',limit:'达到扫描上限，不显示不完整的总计。'},
  ru:{button:'Проверить кэш загрузок',counting:'Проверка локального кэша…',scope:'Логический размер стабильных записей кэша. Содержимое, выделенное и освобождаемое место не проверялись. Ничего не удалено.',archives:'Архивы (содержимое не проверено)',part:'Частичные загрузки',locks:'Файлы блокировок (не состояние блокировки)',unknown:'Неизвестные записи',unproven:'Неизмеренные записи',busy:'Идёт установка. Повторите после её завершения.',unavailable:'Не удалось подтвердить размер кэша.',changed:'Кэш изменился. Повторите чтение.',limit:'Достигнут предел проверки. Частичный итог не показан.'}
};
export function KernelCachePanel({binding,rows,available,t}:{binding?:KernelBinding;rows:InstalledKernel[];available:boolean;t:Strings}){
  const words=t===strings('en')[1]?copy.en:t===strings('ru')[1]?copy.ru:copy.zh;
  type View={binding:KernelBinding;rows:InstalledKernel[];report?:CacheReport;waiting?:true};
  const [view,setView]=useState<View>();
  const epoch=useRef(0),pending=useRef(false);
  // Install the observation epoch during commit, before this newly enabled
  // button can receive its first interaction. A late passive reset could
  // otherwise abandon that real request and erase its pending feedback.
  useLayoutEffect(()=>{++epoch.current;pending.current=false;setView(undefined);return()=>{++epoch.current;pending.current=false}},[binding,available,rows]);
  if(typeof binding?.GetKernelCacheStats!=='function')return null;
  const shown=available&&view?.binding===binding&&view.rows===rows?view:undefined;
  const check=async()=>{
    if(!available||!binding.GetKernelCacheStats||pending.current)return;
    const token=++epoch.current;pending.current=true;setView({binding,rows,waiting:true});
    let report:CacheReport;try{report=readCacheReport(await binding.GetKernelCacheStats())}catch{report={status:'unavailable'}}
    if(epoch.current===token){pending.current=false;setView({binding,rows,report})}
  };
  const report=shown?.report;
  return <div className="km-cache-usage">
    <button type="button" className="km-btn km-btn-secondary km-btn-sm" disabled={!available||!!shown?.waiting} onClick={()=>void check()}>{shown?.waiting?words.counting:words.button}</button>
    {report&&(report.status==='ready'?<div className="km-card-desc km-cache-report" role="status">
      <p>{words.archives}: {report.totals.archiveCount} · <span title={String(report.totals.archiveBytes)+' B'}>{formatMiB(BigInt(report.totals.archiveBytes))}</span><br/>{words.part}: {report.totals.partialCount} · <span title={String(report.totals.partialBytes)+' B'}>{formatMiB(BigInt(report.totals.partialBytes))}</span></p>
      <p>{words.locks}: {report.totals.lockCount} · {words.unknown}: {report.totals.unknownCount} · {words.unproven}: {report.totals.unprovenCount}</p><p>{words.scope}</p>
    </div>:<p className="km-card-desc" role="status">{words[report.status]}</p>)}
  </div>;
}
