import type {Strings} from './strings';
const zh={
  inventoryUnavailable:'已安装版本服务尚不可用。',inventoryEmpty:'尚未安装内核',inventoryEmptyPrompt:'尚无可用内核。请下载内核，或选择本地可执行文件。',chooseLocal:'选择本地可执行文件',inventoryLoading:'正在读取已安装版本…',
  inventoryError:'无法读取已安装版本。',inventoryStale:'刷新失败，仍显示上次读取的版本。',verified:'校验通过',corrupt:'完整性异常',unverified:'未校验',unknown:'状态不可用',
  installedMatch:'已安装',preConfirm:'预发布版本可能不稳定，确认仍要安装？',confirm:'确认安装预发布版',cancelConfirmation:'返回',
  beginning:'正在提交所选版本的安装任务…',downloading:'正在下载',installing:'正在校验并安装',cancelling:'正在取消',
  installed:'安装完成；未更改默认内核或环境。',cancelled:'已取消；可再次选择此版本继续下载。',failed:'安装失败。请检查网络、磁盘空间或完整性状态。',
  published_unconfirmed:'版本已发布至本地，但磁盘持久性尚未确认。已请求刷新库存；此会话不会重复安装该代际。',
  publication_unconfirmed:'无法确认安装后的可见版本。已请求重新校验库存；请勿重复安装或手动删除文件。',
  beginError:'未能确认安装任务是否开始。请先检查已安装版本；不会自动重试。',monitorError:'暂时无法确认安装状态，正在尝试重新读取。',
  cancelError:'取消请求未确认。正在重新读取状态。',cancel:'取消下载',resume:'继续下载',retry:'重试安装',
  remove:'删除',removeTitle:'删除此已安装版本；仍被环境引用时不可删除。下载缓存不受影响。',removeInUse:'仍有环境（含已归档）使用此版本，无法删除。',removeFailed:'未能删除：版本正在使用或操作正在进行。',removeBusy:'处理中…',clearCache:'清理下载缓存',clearCacheTitle:'删除已下载的安装包和未完成的下载；已安装版本不受影响。',clearDone:(n:number)=>`已清理 ${n} 个文件`,clearBusy:'安装进行中，暂时无法清理。',clearFailed:'部分文件未能删除。',checkUpdates:'检查更新',updateAvailable:(k:string,v:string)=>`${k} 有新版本 ${v}`,updateNone:'所有内核均为最新。',updateUnavailable:'暂时无法获取官方版本列表。',updateWorking:'正在检查…',
  unavailableActions:'本地注册和默认切换尚未接入。'
};
type InstallStrings=typeof zh;
const en:InstallStrings={
  remove:'Remove',removeTitle:'Delete this installed version; unavailable while profiles reference it. The download cache is kept.',removeInUse:'Profiles (including archived ones) still use this version.',removeFailed:'Could not remove: the version is in use or an operation is running.',removeBusy:'Working…',clearCache:'Clear download cache',clearCacheTitle:'Delete downloaded archives and partial downloads; installed versions are kept.',clearDone:(n:number)=>`Removed ${n} files`,clearBusy:'An installation is running; the cache cannot be cleared now.',clearFailed:'Some files could not be removed.',checkUpdates:'Check for updates',updateAvailable:(k:string,v:string)=>`${k} has a newer version ${v}`,updateNone:'All kernels are up to date.',updateUnavailable:'The official version list is unavailable right now.',updateWorking:'Checking…',
  inventoryUnavailable:'Installed-version service is unavailable.',inventoryEmpty:'No kernels installed',inventoryEmptyPrompt:'No kernel is available yet. Download a kernel or choose a local executable.',chooseLocal:'Choose local executable',inventoryLoading:'Reading installed versions…',
  inventoryError:'Could not read installed versions.',inventoryStale:'Refresh failed. Showing the last loaded versions.',verified:'Verified',corrupt:'Integrity error',unverified:'Unverified',unknown:'Status unavailable',
  installedMatch:'Installed',preConfirm:'Prereleases can be unstable. Install this prerelease?',confirm:'Confirm prerelease installation',cancelConfirmation:'Back',
  beginning:'Submitting installation task…',downloading:'Downloading',installing:'Verifying and installing',cancelling:'Cancelling',
  installed:'Installation complete. No defaults or profiles were changed.',cancelled:'Cancelled. Select this release again to resume the download.',failed:'Installation failed. Check network, disk space or integrity status.',
  published_unconfirmed:'The version was published locally, but disk durability is unconfirmed. Inventory refresh requested; this session blocks repeating that generation.',
  publication_unconfirmed:'The visible installed generation could not be confirmed. Inventory refresh requested; do not repeat this installation or delete files manually.',
  beginError:'Could not confirm whether installation started. Check installed versions first. No automatic retry.',monitorError:'Installation state unavailable; retrying status read.',
  cancelError:'Cancellation not confirmed. Checking status again.',cancel:'Cancel download',resume:'Resume download',retry:'Retry installation',
  unavailableActions:'Local registration, default changes, removal and automatic updates are not connected.'
};
const ru:InstallStrings={
  remove:'Удалить',removeTitle:'Удалить эту установленную версию; недоступно, пока на неё ссылаются окна. Кэш загрузок сохраняется.',removeInUse:'Окна (включая архивные) всё ещё используют эту версию.',removeFailed:'Не удалось удалить: версия используется или выполняется операция.',removeBusy:'Обработка…',clearCache:'Очистить кэш загрузок',clearCacheTitle:'Удалить скачанные архивы и незавершённые загрузки; установленные версии сохраняются.',clearDone:(n:number)=>`Удалено файлов: ${n}`,clearBusy:'Идёт установка; кэш нельзя очистить.',clearFailed:'Некоторые файлы не удалось удалить.',checkUpdates:'Проверить обновления',updateAvailable:(k:string,v:string)=>`${k}: доступна новая версия ${v}`,updateNone:'Все ядра актуальны.',updateUnavailable:'Список официальных версий сейчас недоступен.',updateWorking:'Проверка…',
  inventoryUnavailable:'Служба установленных версий недоступна.',inventoryEmpty:'Ядра не установлены',inventoryEmptyPrompt:'Нет доступного ядра. Скачайте ядро или выберите локальный файл.',chooseLocal:'Выбрать локальный файл',inventoryLoading:'Чтение установленных версий…',
  inventoryError:'Не удалось прочитать установленные версии.',inventoryStale:'Обновление не удалось. Показан последний список.',verified:'Проверено',corrupt:'Ошибка целостности',unverified:'Не проверено',unknown:'Статус недоступен',
  installedMatch:'Установлено',preConfirm:'Предварительные версии могут быть нестабильными. Установить?',confirm:'Подтвердить установку предварительной версии',cancelConfirmation:'Назад',
  beginning:'Отправка задания установки…',downloading:'Загрузка',installing:'Проверка и установка',cancelling:'Отмена',
  installed:'Установка завершена. Настройки и профили не изменены.',cancelled:'Отменено. Выберите версию снова, чтобы продолжить загрузку.',failed:'Не удалось установить. Проверьте сеть, место на диске и целостность.',
  published_unconfirmed:'Версия опубликована локально, долговечность записи на диск не подтверждена. Запрошено обновление списка; повторная установка в этом сеансе блокируется.',
  publication_unconfirmed:'Не удалось подтвердить видимую установленную версию. Запрошена повторная проверка списка; не повторяйте установку и не удаляйте файлы вручную.',
  beginError:'Не удалось подтвердить запуск установки. Проверьте установленные версии. Автоповтор отключён.',monitorError:'Статус установки недоступен; повторное чтение.',
  cancelError:'Отмена не подтверждена. Повторное чтение статуса.',cancel:'Отменить загрузку',resume:'Продолжить загрузку',retry:'Повторить установку',
  unavailableActions:'Регистрация локальных файлов, версия по умолчанию, удаление и автообновления пока недоступны.'
};
export function installStrings(t:Strings):InstallStrings {
  return t.title==='Kernel Management'?en:t.title==='Управление ядрами'?ru:zh;
}
