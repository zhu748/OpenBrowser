const zh={
  title:'内核版本管理',current:'当前锁定版本',scope:'仅限已停止且状态明确的迁移预览环境。后端会再次验证租约、版本和备份。原有及当前浏览器数据通过独立代际和备份保留，不会启动浏览器。',
  unsafe:'窗口停止/恢复状态尚未确认，暂不允许更改内核版本。',loading:'正在核验本地安装版本和备份…',readError:'无法读取本地版本或备份。请重新读取。',
  refresh:'重新读取',update:'版本更新',rollback:'版本回滚',chooseUpdate:'选择已验证的更新版本',chooseBackup:'选择历史备份',
  select:'请选择',stable:'正式版',prerelease:'预发布版',unknown:'发行渠道未知',notUsable:'不可用于回滚',missingCurrent:'当前锁定内核未通过完整性验证。不能更改版本。',
  noUpdate:'没有已验证且严格更新的同系列版本。',noBackup:'没有可用的历史备份及匹配的已验证内核。',unrecognized:'备份目录中无法识别的记录',
  prereleaseConsent:'我确认此版本为预发布版或发行渠道未知，仍继续操作。',confirmUpdate:'更新所选内核版本',stage:'准备回滚副本',
  apply:'应用已准备的回滚',stageReady:'回滚副本已准备，但尚未应用；当前环境未切换。请独立确认应用。',
  stageDurability:'回滚副本已发布，但磁盘持久性尚未确认。没有应用回滚；请刷新并重新检查。',applyConsent:'我确认应用上述历史备份；当前代际将另外备份并保留。',
  published:'版本切换已发布，原有浏览器数据和本次备份仍保留；未启动浏览器。',durability:'版本切换已发布，但磁盘持久性尚未确认。已请求刷新，不要直接重试。',
  uncertain:'无法确认操作结果。已请求刷新环境，请核对后重新打开管理窗口。不会自动重试。',stale:'环境修订已变更。已请求刷新；请重新打开并核对后操作。',
  busy:'正在执行已确认操作…',close:'关闭',backup:'备份',size:'大小',created:'创建时间',revision:'修订',result:'当前锁定版本（发布回执）',
};
type Labels=typeof zh;
const en:Labels={
  title:'Manage Kernel Version',current:'Current pinned version',scope:'Migration preview only: the profile must be stopped with known status. The backend rechecks its lease, versions and backup. Original and current browser data are preserved in separate generations and backups; the browser is not launched.',
  unsafe:'Stopped/recovery status is not confirmed. Version changes are unavailable.',loading:'Verifying local installs and backups…',readError:'Could not read versions or backups. Read again.',
  refresh:'Read again',update:'Update Version',rollback:'Rollback Version',chooseUpdate:'Select a verified newer version',chooseBackup:'Select a historical backup',
  select:'Select',stable:'Stable',prerelease:'Prerelease',unknown:'Publication channel unknown',notUsable:'Unavailable for rollback',missingCurrent:'Current pinned kernel is not verified. Version changes are unavailable.',
  noUpdate:'No strictly newer verified version of the same family.',noBackup:'No eligible historical backup with an exact verified kernel.',unrecognized:'Unrecognized entries in the backup store',
  prereleaseConsent:'I confirm this is a prerelease or an unknown publication channel and choose to continue.',confirmUpdate:'Update selected kernel',stage:'Prepare rollback copy',
  apply:'Apply prepared rollback',stageReady:'Rollback copy prepared, not applied. The current profile was not switched. Separately confirm application.',
  stageDurability:'Rollback copy published, but disk durability is unconfirmed. Rollback has not been applied; refresh and inspect before continuing.',applyConsent:'I confirm applying this historical backup; the current generation will be backed up separately and preserved.',
  published:'Version change published. Original browser data and the new backup are preserved; the browser was not launched.',durability:'Version change published, but disk durability is unconfirmed. Refresh requested. Do not retry directly.',
  uncertain:'Operation result unconfirmed. Refresh requested; review the profile and reopen version management. No automatic retry.',stale:'Profile revision changed. Refresh requested; reopen and review before operating.',
  busy:'Running confirmed operation…',close:'Close',backup:'Backup',size:'Size',created:'Created',revision:'Revision',result:'Pinned version (publication receipt)',
};
const ru:Labels={
  title:'Управление версией ядра',current:'Закреплённая версия',scope:'Только остановленный профиль предпросмотра с известным статусом. Сервер повторно проверит аренду, версии и резервную копию. Исходные и текущие данные сохраняются отдельно; браузер не запускается.',
  unsafe:'Остановка или восстановление не подтверждены. Изменение версии недоступно.',loading:'Проверка локальных ядер и копий…',readError:'Не удалось прочитать версии или копии. Повторите чтение.',
  refresh:'Прочитать снова',update:'Обновить версию',rollback:'Откат версии',chooseUpdate:'Выберите проверенную более новую версию',chooseBackup:'Выберите историческую копию',
  select:'Выбрать',stable:'Стабильная',prerelease:'Предварительная',unknown:'Канал выпуска неизвестен',notUsable:'Недоступно для отката',missingCurrent:'Закреплённое ядро не проверено. Изменение версии недоступно.',
  noUpdate:'Нет проверенной более новой версии того же семейства.',noBackup:'Нет подходящей исторической копии с точным проверенным ядром.',unrecognized:'Неопознанные записи в хранилище копий',
  prereleaseConsent:'Подтверждаю использование предварительной версии или неизвестного канала выпуска.',confirmUpdate:'Обновить выбранное ядро',stage:'Подготовить копию отката',
  apply:'Применить подготовленный откат',stageReady:'Копия подготовлена, но откат не применён. Текущий профиль не переключён. Подтвердите применение отдельно.',
  stageDurability:'Копия опубликована, но долговечность записи не подтверждена. Откат не применён; обновите и проверьте.',applyConsent:'Подтверждаю применение исторической копии. Текущее поколение будет отдельно сохранено.',
  published:'Версия опубликована, исходные данные и резервная копия сохранены. Браузер не запускался.',durability:'Версия опубликована, но долговечность записи не подтверждена. Запрошено обновление; не повторяйте сразу.',
  uncertain:'Результат операции не подтверждён. Обновите профиль и откройте управление снова. Автоповтор отключён.',stale:'Ревизия профиля изменилась. Запрошено обновление; откройте редактор повторно.',
  busy:'Выполнение подтверждённой операции…',close:'Закрыть',backup:'Копия',size:'Размер',created:'Создана',revision:'Ревизия',result:'Закреплённая версия (квитанция)',
};
export function versionLabels(locale:string):Labels{const l=locale.toLowerCase().split('-')[0];return l==='en'?en:l==='ru'?ru:zh;}
