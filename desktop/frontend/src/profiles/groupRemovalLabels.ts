const zh={
  review:'检查空项目删除',title:'删除空项目',confirm:'确认删除空项目',cancel:'取消',nameConfirm:'请输入这里显示的完整项目名称以确认',
  scope:'此操作仅永久删除该空项目的元数据记录，不删除任何窗口、浏览器数据或备份，不转移或重新分配窗口。活动或已归档窗口仍引用的项目不能删除。',
  unavailable:'当前宿主无法核对全部活动及归档窗口，空项目删除不可用。',activeReference:'仍有活动窗口引用此项目，不能删除。',
  checking:'正在重新读取活动项目、窗口及已归档窗口…',revision:'修订',activeCount:'活动窗口引用',archivedCount:'已归档窗口引用',
  eligible:'本次读取未发现窗口引用。仅在确认后尝试删除，后端会再次原子核对。',
  inUse:'项目仍被活动或已归档窗口引用，未删除。',stale:'项目已变更或不存在。请核对新的项目列表后再操作。',
  unconfirmed:'无法完整确认活动及归档窗口引用或项目修订，不能删除。',
  saving:'正在重新核对、执行已确认的元数据操作及回读…',deleted:'空项目元数据已删除，并重新读取确认。未删除或转移任何窗口或浏览器数据。',
  durability:'空项目元数据删除已发布，但磁盘持久性尚未确认。已尝试重新读取两个列表，请核对，不要直接重试。',
  uncertain:'无法确认空项目删除结果。已尝试重新读取活动与归档列表；不会自动重试。请刷新并核对。',
  notChecked:'无法再次确认项目为空，未发送删除请求。请刷新并核对。',
};
type Labels=typeof zh;
const en:Labels={
  review:'Review Removal',title:'Remove Empty Project',confirm:'Confirm Removal',cancel:'Cancel',nameConfirm:'Type the full project name shown above to confirm',
  scope:'This permanently removes only the empty project metadata record. It does not delete any profile, browser data or backup, or move or reassign profiles. Projects referenced by active or archived profiles cannot be removed.',
  unavailable:'This host cannot confirm all active and archived profile references; empty project removal is unavailable.',activeReference:'An active profile still references this project. Removal is unavailable.',
  checking:'Reading active projects, profiles and archived profiles again…',revision:'Revision',activeCount:'Active profile references',archivedCount:'Archived profile references',
  eligible:'No profile references were found in this read. Removal is attempted only after confirmation, and the backend checks atomically again.',
  inUse:'The project is still referenced by an active or archived profile and was not removed.',stale:'The project has changed or is no longer present. Review the refreshed project list before operating.',
  unconfirmed:'The project revision or all active and archived references could not be confirmed. Removal is unavailable.',
  saving:'Rechecking, running the confirmed metadata operation and reading back…',deleted:'Empty project metadata removed and confirmed by refreshed lists. No profiles or browser data were removed or reassigned.',
  durability:'Empty project removal was published, but disk durability is unconfirmed. Fresh reads were attempted; review before any further action, do not retry directly.',
  uncertain:'Empty project removal result unconfirmed. Fresh active and archive reads were attempted; no automatic retry. Refresh and review.',
  notChecked:'Could not confirm again that the project is empty; no removal request was sent. Refresh and review.',
};
const ru:Labels={
  review:'Проверить удаление',title:'Удалить пустой проект',confirm:'Подтвердить удаление',cancel:'Отмена',nameConfirm:'Введите полное имя проекта, показанное выше',
  scope:'Безвозвратно удаляется только запись метаданных пустого проекта. Профили, данные браузера и копии не удаляются; профили не перемещаются и не переназначаются. Проекты со ссылками активных или архивных профилей удалить нельзя.',
  unavailable:'Нельзя подтвердить все ссылки активных и архивных профилей; удаление пустого проекта недоступно.',activeReference:'На проект ссылается активный профиль. Удаление недоступно.',
  checking:'Повторное чтение активных проектов, профилей и архива…',revision:'Ревизия',activeCount:'Ссылки активных профилей',archivedCount:'Ссылки архивных профилей',
  eligible:'При этом чтении ссылки профилей не обнаружены. Удаление выполняется только после подтверждения; сервер повторно проверит ссылки атомарно.',
  inUse:'На проект всё ещё ссылается активный или архивный профиль; проект не удалён.',stale:'Проект изменился или больше не существует. Проверьте обновлённый список перед действием.',
  unconfirmed:'Не удалось подтвердить ревизию проекта или все ссылки активных и архивных профилей. Удаление недоступно.',
  saving:'Повторная проверка, подтверждённая операция с метаданными и чтение результата…',deleted:'Метаданные пустого проекта удалены и подтверждены повторным чтением. Профили и данные браузера не удалялись и не переназначались.',
  durability:'Удаление пустого проекта опубликовано, но долговечность записи не подтверждена. Выполнена попытка повторного чтения; проверьте, не повторяйте сразу.',
  uncertain:'Результат удаления пустого проекта не подтверждён. Выполнена попытка повторного чтения активного списка и архива; автоповтора нет. Обновите и проверьте.',
  notChecked:'Не удалось повторно подтвердить, что проект пуст; запрос удаления не отправлен. Обновите и проверьте.',
};
export type GroupRemovalLabels=typeof zh;
export function groupRemovalLabels(locale:string):GroupRemovalLabels{const l=locale.toLowerCase().split('-')[0];return l==='en'?en:l==='ru'?ru:zh;}
