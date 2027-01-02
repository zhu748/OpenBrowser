const zh={
  tab:'回收站（归档预览）',title:'已归档窗口',archive:'归档',restore:'恢复到窗口列表',confirmArchive:'确认归档',confirmRestore:'确认恢复',cancel:'取消',purge:'彻底删除',purgeTitle:'永久删除此已归档窗口及其浏览器数据目录，不可恢复。',purgePrompt:'请输入窗口名称以确认：',purgeConfirm:'确认永久删除',purgeMismatch:'名称不匹配。',purgeBusy:'正在删除…',purgeFailed:'未能删除：窗口可能正在运行或记录已更改。',
  scope:'归档只从活动窗口列表移出环境，并保留原配置、内核和数据。可以恢复到列表，但不会启动浏览器。没有永久删除、清空或自动过期功能。',
  archiveScope:'确认将此已停止的环境移到归档列表。原配置、内核、数据和备份保留；不会自动停止、启动或删除浏览器数据。',
  restoreScope:'确认将此归档环境恢复到活动窗口列表。保留原配置、内核和数据，不从备份还原、不切换版本，也不会启动浏览器。',
  unsafe:'当前环境修订、停止或恢复状态尚未确认，暂不能操作。请刷新并重新核对。',
  checking:'正在重新读取活动、归档列表及进程/恢复状态…',saving:'正在执行已确认操作与重新读取…',revision:'修订',
  archived:'已归档并重新读取确认。原配置和数据保留，未删除或启动浏览器。',restored:'已恢复到活动列表并重新读取确认。未启动浏览器，也未还原备份。',
  stale:'环境修订已变更。已尝试重新读取两个列表，请核对后重新操作。',durability:'归档状态变更已发布，但磁盘持久性尚未确认。已尝试读取两个列表，请核对，不要直接重试。',
  uncertain:'无法确认归档状态变更结果。已尝试重新读取活动及归档列表；不会自动重试。请刷新核对后再操作。',
  empty:'没有已归档窗口。',noMatch:'没有匹配的已归档窗口。',search:'搜索归档窗口名称',readError:'无法读取或确认归档列表。请刷新；不依据旧列表执行操作。',inconsistent:'活动和归档记录尚未一致确认。归档、恢复和备份核验暂不可用。',
  noLaunch:'仅归档记录；不会启动浏览器',unknown:'停止/恢复状态未确认',favorite:'收藏（保留）',status:'归档状态',archivedStatus:'已归档',unavailable:'归档功能当前不可用',history:'备份清单',
};
type Labels=typeof zh;
const en:Labels={
  tab:'Recycle Bin (Archive)',title:'Archived Profiles',archive:'Archive',restore:'Restore to List',confirmArchive:'Confirm Archive',confirmRestore:'Confirm Restore',cancel:'Cancel',purge:'Delete permanently',purgeTitle:'Permanently remove this archived profile and its browser data directory. This cannot be undone.',purgePrompt:'Type the profile name to confirm:',purgeConfirm:'Delete permanently',purgeMismatch:'The name does not match.',purgeBusy:'Deleting…',purgeFailed:'Could not delete: the profile may be running or the record changed.',
  scope:'Archive only removes a profile from the active list and retains its configuration, kernel and data. It can return to the list without launching a browser. No permanent deletion, purge or automatic expiry is provided.',
  archiveScope:'Confirm moving this stopped profile to the archive. Its configuration, kernel, data and backups are retained; no browser is stopped or launched automatically and no browser data is deleted.',
  restoreScope:'Confirm returning this archived profile to the active list. Existing configuration, kernel and data are retained; this does not restore a backup, change versions or launch a browser.',
  unsafe:'The current revision, stopped state or recovery state is not confirmed. Refresh and review before operating.',
  checking:'Reading active and archived lists and process/recovery state again…',saving:'Running the confirmed action and refreshed reads…',revision:'Revision',
  archived:'Archived and confirmed by refreshed lists. Configuration and data are retained; nothing was deleted and no browser was launched.',restored:'Restored to the active list and confirmed by refreshed lists. No browser was launched and no backup was restored.',
  stale:'Profile revision changed. Both lists were reread if available; review before operating.',durability:'Archive state change published, but disk durability is unconfirmed. Both lists were reread if available; review and do not retry directly.',
  uncertain:'Archive state change result unconfirmed. Fresh active and archive reads were attempted; no automatic retry. Refresh and review before operating.',
  empty:'No archived profiles.',noMatch:'No matching archived profiles.',search:'Search archived profile names',readError:'Could not read or confirm the archive list. Refresh; actions are not based on stale lists.',inconsistent:'Active and archived records are not coherently confirmed. Archive, restore and backup verification are unavailable.',
  noLaunch:'Archived record only; no browser launch',unknown:'Stopped/recovery state unconfirmed',favorite:'Favorite (retained)',status:'Archive Status',archivedStatus:'Archived',unavailable:'Archive is unavailable on this host',history:'Backup History',
};
const ru:Labels={
  tab:'Корзина (архив)',title:'Архивные профили',archive:'В архив',restore:'Вернуть в список',confirmArchive:'Подтвердить архивирование',confirmRestore:'Подтвердить возврат',cancel:'Отмена',purge:'Удалить навсегда',purgeTitle:'Навсегда удалить этот архивный профиль и его каталог данных браузера. Отменить нельзя.',purgePrompt:'Введите имя окна для подтверждения:',purgeConfirm:'Удалить навсегда',purgeMismatch:'Имя не совпадает.',purgeBusy:'Удаление…',purgeFailed:'Не удалось удалить: окно может быть запущено или запись изменена.',
  scope:'Архив только скрывает профиль из активного списка, сохраняя настройки, ядро и данные. Профиль можно вернуть без запуска браузера. Окончательного удаления, очистки или автоматического срока хранения нет.',
  archiveScope:'Подтвердите перенос остановленного профиля в архив. Настройки, ядро, данные и копии сохранятся; браузер не будет автоматически остановлен или запущен, данные не удаляются.',
  restoreScope:'Подтвердите возврат архивного профиля в активный список. Настройки, ядро и данные сохранятся; копия не восстанавливается, версия не меняется, браузер не запускается.',
  unsafe:'Текущая ревизия, остановка или восстановление не подтверждены. Обновите и проверьте перед действием.',
  checking:'Повторное чтение активного списка, архива и статуса процессов…',saving:'Выполняется подтверждённое действие и повторное чтение…',revision:'Ревизия',
  archived:'Профиль архивирован и подтверждён повторным чтением. Настройки и данные сохранены; удаления или запуска браузера не было.',restored:'Профиль возвращён в активный список и подтверждён повторным чтением. Браузер не запускался, копия не восстанавливалась.',
  stale:'Ревизия профиля изменилась. Выполнена попытка повторного чтения обоих списков; проверьте перед действием.',durability:'Изменение архива опубликовано, но долговечность записи не подтверждена. Проверьте оба списка; не повторяйте сразу.',
  uncertain:'Результат изменения архива не подтверждён. Выполнена попытка повторного чтения обоих списков; автоповтора нет. Обновите и проверьте.',
  empty:'Нет архивных профилей.',noMatch:'Нет подходящих архивных профилей.',search:'Поиск по имени в архиве',readError:'Не удалось прочитать или подтвердить архив. Обновите; действия по старому списку недоступны.',inconsistent:'Активный список и архив не подтверждены согласованно. Архивирование, возврат и проверка копий недоступны.',
  noLaunch:'Только архивная запись; без запуска браузера',unknown:'Остановка или восстановление не подтверждены',favorite:'Избранное (сохранено)',status:'Статус архива',archivedStatus:'В архиве',unavailable:'Архив недоступен на этом устройстве',history:'Список копий',
};
export type ArchiveLabels=typeof zh;
export function archiveLabels(locale:string):ArchiveLabels{const l=locale.toLowerCase().split('-')[0];return l==='en'?en:l==='ru'?ru:zh;}
