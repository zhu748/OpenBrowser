import {useEffect,useMemo,useRef,useState} from 'react';
import {MAX_BATCH_MOVE,destinationCounts,destinationNameKey,sameDestination,type BatchMoveResult} from './batchMove';
import type {Group,Profile} from './data';

const zh={select:'选择窗口',selectAll:'选择当前页窗口',move:'移动到项目',selected:'已选',choose:'请选择项目',destination:'目标项目',review:'将所选窗口移动到项目',scope:'只修改项目归属，不启动窗口、不修改浏览器数据。逐项保存；遇到冲突或未确认结果时停止，不会自动重试。',limit:'每次最多选择 20 个当前页窗口。',toMove:'将移动',cancel:'取消',confirm:'确认移动',saving:'正在逐项保存并回读…',moved:'项目归属已保存并回读确认。',changed:'窗口或目标项目已变化，已停止后续操作。',uncertain:'操作结果未完全确认，已停止后续操作。',durability:'磁盘持久化未确认，已停止后续操作。',attempted:'已请求',confirmed:'已确认',planned:'计划',remainder:'未请求',changedReview:'所选窗口或项目已经变化，请取消后重新选择。',duplicate:'名称重复，暂不能选择，请先重命名项目。'};
type Labels=typeof zh;
const en:Labels={select:'Select profile',selectAll:'Select profiles on this page',move:'Move to project',selected:'Selected',choose:'Choose a project',destination:'Destination project',review:'Move selected profiles to project',scope:'Only changes project membership. No browser starts or browser data changes. Saves separately; stops on conflict or unconfirmed result, without automatic retries.',limit:'Select up to 20 profiles on the current page.',toMove:'Will move',cancel:'Cancel',confirm:'Confirm move',saving:'Saving and reading back each change…',moved:'Project membership saved and read back.',changed:'A profile or destination changed. Remaining operations stopped.',uncertain:'The result is not fully confirmed. Remaining operations stopped.',durability:'Disk durability is unconfirmed. Remaining operations stopped.',attempted:'Requested',confirmed:'Confirmed',planned:'Planned',remainder:'Not requested',changedReview:'Selected profiles or projects changed. Cancel and select again.',duplicate:'Duplicate names cannot be selected. Rename a project first.'};
const ru:Labels={select:'Выбрать окно',selectAll:'Выбрать окна на странице',move:'Переместить в проект',selected:'Выбрано',choose:'Выберите проект',destination:'Целевой проект',review:'Переместить выбранные окна в проект',scope:'Меняется только принадлежность к проекту. Браузеры не запускаются, данные не меняются. Операции выполняются отдельно и останавливаются при конфликте или неподтверждённом результате без повторов.',limit:'Не более 20 окон на текущей странице.',toMove:'Будет перемещено',cancel:'Отмена',confirm:'Подтвердить перенос',saving:'Сохранение и проверка каждого изменения…',moved:'Принадлежность к проекту сохранена и подтверждена.',changed:'Окно или проект изменился. Остальные операции остановлены.',uncertain:'Результат не полностью подтверждён. Остальные операции остановлены.',durability:'Запись на диск не подтверждена. Остальные операции остановлены.',attempted:'Запрошено',confirmed:'Подтверждено',planned:'Запланировано',remainder:'Не запрошено',changedReview:'Выбранные окна или проекты изменились. Отмените и выберите заново.',duplicate:'Проекты с одинаковыми именами недоступны. Сначала переименуйте проект.'};
export const batchMoveLabels=(locale:string)=>locale.toLowerCase().startsWith('en')?en:locale.toLowerCase().startsWith('ru')?ru:zh;
export function BatchMoveNotice({result,t}:{result:BatchMoveResult;t:Labels}){
  return <p className={result.reason==='moved'?'ob-rec-notice':'ob-rec-error'} role={result.reason==='moved'?'status':'alert'}>
    {t[result.reason]} {t.confirmed} {result.confirmed} / {result.planned} · {t.attempted} {result.attempted} · {t.remainder} {result.planned-result.attempted}
  </p>;
}
export function BatchMoveDialog({rows,groups,observedGroups,safe,busy,t,onClose,onConfirm}:{rows:readonly Profile[];groups:readonly Group[];observedGroups:readonly Group[];safe:boolean;busy:boolean;t:Labels;onClose:()=>void;onConfirm:(group:Group)=>void}){
  const [selected,setSelected]=useState(''),dialog=useRef<HTMLDivElement>(null),cancel=useRef<HTMLButtonElement>(null);
  useEffect(()=>cancel.current?.focus(),[]);
  const names=useMemo(()=>destinationCounts(groups),[groups]),observedNames=useMemo(()=>destinationCounts(observedGroups),[observedGroups]);
  const duplicate=(group:Group)=>names.get(destinationNameKey(group.name))!==1;
  const target=groups.find(group=>group.id===selected),validTarget=!!target&&!duplicate(target)&&observedNames.get(destinationNameKey(target.name))===1&&observedGroups.some(group=>sameDestination(group,target));
  const moves=target?rows.filter(row=>row.groupId!==target.id).length:0;
  const ready=safe&&!!target&&validTarget&&moves>0&&moves<=MAX_BATCH_MOVE&&!busy;
  return <div className="ob-rec-modal-backdrop"><div className="ob-rec-draft ob-rec-batch-move-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="ob-batch-move-title" aria-describedby="ob-batch-move-scope"
    onKeyDown={e=>{if(e.key==='Escape'&&!busy){e.preventDefault();onClose()}else if(e.key==='Tab'){
      const items=Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),select:not(:disabled)')??[]),first=items[0],last=items.at(-1);
      if(e.shiftKey&&e.target===first&&last){e.preventDefault();last.focus()}else if(!e.shiftKey&&e.target===last&&first){e.preventDefault();first.focus()}
    }}}>
    <h2 id="ob-batch-move-title">{t.review} · {rows.length}</h2><p id="ob-batch-move-scope" className="ob-rec-draft-notice">{t.scope}</p>
    <ul className="ob-rec-batch-names">{rows.map(row=><li key={row.id}><bdi>{row.name}</bdi></li>)}</ul>
    <label htmlFor="ob-batch-project">{t.destination}</label><select id="ob-batch-project" value={selected} disabled={busy||!safe} onChange={event=>setSelected(event.target.value)}><option value="">{t.choose}</option>{groups.map(group=><option key={group.id} value={group.id} disabled={duplicate(group)}>{group.name}</option>)}</select>
    {groups.some(group=>duplicate(group))&&<p className="ob-rec-draft-notice">{t.duplicate}</p>}
    {!!target&&<p className="ob-rec-draft-notice">{t.toMove} {moves} / {rows.length}</p>}
    {busy?<p role="status" className="ob-rec-notice">{t.saving}</p>:(!safe||!!target&&!validTarget)&&<p role="alert" className="ob-rec-error">{t.changedReview}</p>}
    <div className="ob-rec-draft-actions"><button type="button" className="ob-rec-btn" disabled={busy} ref={cancel} onClick={onClose}>{t.cancel}</button><button type="button" className="ob-rec-btn ob-rec-primary" disabled={!ready} onClick={()=>{if(ready&&target)onConfirm(target)}}>{t.confirm}</button></div>
  </div></div>;
}
