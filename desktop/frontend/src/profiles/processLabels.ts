const zh={
  openedUnknown:'无法确认已打开的窗口列表。请刷新窗口及进程状态；也可返回全部窗口查看逐项状态。',openedEmpty:'没有已确认打开的窗口',openedNoMatch:'没有符合当前筛选条件的已打开窗口',openedReading:'正在确认已打开的窗口…',lastObservedStart:'仅显示当前预览进程管理器实际观测到的最近启动时间；并非历史记录。',
  historyWarning:'已观测到启动，但未确认已保存启动时间。',
  scope:'以下为迁移预览的进程管理器观测状态，不代表网页已加载或其他浏览器已停止。',
  unavailable:'进程服务尚不可用',loading:'正在读取进程状态…',notObserved:'未观测到进程',readFailed:'进程状态读取失败；保留上次观测。',
  running:'已观测到运行',stopping:'已观测到停止中',exited:'已观测到退出',failed:'已观测到异常结束',
  start:'打开窗口',retryStart:'手动重试启动',hostBlocked:'启动已阻止：宿主机线程资源不足，无法再承载一个浏览器。请先关闭其他浏览器窗口后手动重试。未启动浏览器，数据未修改。',pathBlocked:'启动已阻止：Windows 内核安装路径过长，需要更短的私有内核安装位置。此预览不支持迁移目录；请勿手动移动或删除现有文件，待安装位置纠正后再手动重试。未启动浏览器，现有内核及环境数据未修改。',stop:'停止窗口',starting:'正在请求启动…',stopRequested:'正在请求停止…',
  uncertainStart:'启动结果未确认；不会重复启动。请刷新观测状态。',uncertainStop:'停止结果未确认；不会重复停止。请刷新观测状态。',uncertainObserve:'上次运行进程当前未观测到，无法确认是否退出。',
  markerUnknown:'恢复标记状态未知。正常启动/停止已禁用。',markerReadFailed:'无法读取恢复标记。请刷新后再操作。',recovery:'需要恢复：先前浏览器清理尚未确认。正常启动/停止已禁用。',refresh:'刷新进程状态',stale:'环境的修订号已变更。请检查刷新后的环境，再明确启动。',exit:'退出代码',pid:'进程号',
};
export type ProcessLabels=typeof zh;
const en:ProcessLabels={
  historyWarning:'The start was observed, but its saved timestamp was not confirmed.',
  openedUnknown:'The opened-profile list is unconfirmed. Refresh profiles and processes, or return to All Profiles for individual status.',openedEmpty:'No confirmed opened profiles',openedNoMatch:'No opened profiles match the current filter',openedReading:'Confirming opened profiles…',lastObservedStart:'Last start observed by this preview process manager only; not historical records.',
  scope:'Migration-preview supervisor observations only. They do not prove a page loaded or another browser stopped.',
  unavailable:'Process service unavailable',loading:'Reading process status…',notObserved:'No process observed',readFailed:'Process status read failed; retaining the last observation.',
  running:'Observed running',stopping:'Observed stopping',exited:'Observed exited',failed:'Observed failed exit',
  start:'Open Profile',retryStart:'Retry launch manually',hostBlocked:'Launch blocked: the host cannot afford another browser process tree right now. Close other browser windows and retry manually. No browser was started; data is unchanged.',pathBlocked:'Launch blocked: Windows kernel install path is too long. A shorter private kernel location is needed; relocation is not supported in this preview. Do not manually move or delete existing files. Retry only after the location is corrected. No browser was started; existing kernel and profile data are unchanged.',stop:'Stop Profile',starting:'Requesting start…',stopRequested:'Requesting stop…',
  uncertainStart:'Start not confirmed; will not repeat. Refresh process status.',uncertainStop:'Stop not confirmed; will not repeat. Refresh process status.',uncertainObserve:'Previously running process not observed now; exit unconfirmed.',
  markerUnknown:'Recovery marker state unknown. Normal start and stop are disabled.',markerReadFailed:'Recovery marker read failed. Refresh before operating.',recovery:'Recovery required: previous browser cleanup is unconfirmed. Normal start and stop are disabled.',refresh:'Refresh process status',stale:'Profile revision changed. Review the refreshed profile before explicitly starting again.',exit:'Exit code',pid:'PID',
};
const ru:ProcessLabels={
  historyWarning:'Запуск наблюдался, но сохранение времени не подтверждено.',
  openedUnknown:'Список открытых окон не подтверждён. Обновите окна и процессы или вернитесь ко всем окнам.',openedEmpty:'Нет подтверждённых открытых окон',openedNoMatch:'Нет открытых окон, соответствующих фильтру',openedReading:'Проверка открытых окон…',lastObservedStart:'Последний запуск, наблюдавшийся текущим менеджером процессов; не архивная история.',
  scope:'Только наблюдения диспетчера предпросмотра миграции. Они не подтверждают загрузку страницы или остановку других браузеров.',
  unavailable:'Служба процессов недоступна',loading:'Чтение статуса процесса…',notObserved:'Процесс не наблюдается',readFailed:'Ошибка чтения статуса; сохранено последнее наблюдение.',
  running:'Наблюдается работа',stopping:'Наблюдается остановка',exited:'Наблюдается выход',failed:'Наблюдается аварийный выход',
  start:'Открыть окно',retryStart:'Повторить запуск вручную',hostBlocked:'Запуск заблокирован: на хосте недостаточно ресурсов для ещё одного браузера. Закройте другие окна браузера и повторите попытку. Браузер не запущен; данные не изменены.',pathBlocked:'Запуск заблокирован: путь установки ядра Windows слишком длинный. Нужен более короткий приватный путь; перенос в этом предпросмотре не поддерживается. Не перемещайте и не удаляйте существующие файлы вручную. Повторите запуск после исправления пути. Браузер не запущен; ядро и данные профиля не изменены.',stop:'Остановить окно',starting:'Запрос запуска…',stopRequested:'Запрос остановки…',
  uncertainStart:'Запуск не подтверждён; повторять не будем. Обновите статус.',uncertainStop:'Остановка не подтверждена; повторять не будем. Обновите статус.',uncertainObserve:'Ранее запущенный процесс не наблюдается; выход не подтверждён.',
  markerUnknown:'Статус метки восстановления неизвестен. Запуск и остановка отключены.',markerReadFailed:'Не удалось прочитать метки восстановления. Обновите статус.',recovery:'Требуется восстановление: очистка прежнего процесса не подтверждена. Запуск и остановка отключены.',refresh:'Обновить статус процессов',stale:'Версия профиля изменилась. Проверьте обновлённый профиль перед запуском.',exit:'Код завершения',pid:'PID',
};
export function processLabels(locale:string):ProcessLabels{
  const l=locale.toLowerCase().split('-')[0];return l==='en'?en:l==='ru'?ru:zh;
}
