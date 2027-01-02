import type {ResolvedLocale} from '../appearance/model';
const zh={
  title:'本地 API',
  intro:'仅在本机提供预览环境、分组、进程观察元数据，以及运行中环境的启动、停止、标签页和 Cookie 操作。默认关闭，不向局域网或互联网开放。',
  state:'服务状态',address:'监听地址',access:'访问范围',loopback:'IPv4 本机回环 · 127.0.0.1 · Bearer 令牌',
  enabled:'已启用',disabled:'已关闭',loading:'正在读取状态…',enabling:'正在启用…',disabling:'正在关闭…',
  unknown:'状态未确认',unavailable:'本地 API 服务未接入',
  enable:'启用 API',disable:'关闭 API',disableUnknown:'尝试关闭 API',refresh:'重新读取状态',
  loadError:'无法确认 API 状态。请重新读取，或主动关闭服务；不会自动启用。',
  enableError:'启用结果未确认，服务可能已经开启。请先重新读取状态，或主动关闭；不会自动重试。',
  disableError:'关闭结果未确认，服务可能仍在运行。请重新读取状态，或再次主动关闭；不会自动重试。',
  tokenTitle:'本次启用的访问令牌',tokenNotice:'令牌只在本次启用时返回。隐藏、离开页面、重新读取状态或关闭 API 后将不再显示。请勿将令牌放进 URL、日志或公开内容。',
  hideToken:'隐藏令牌',tokenUnavailable:'当前令牌不会再次返回。如需新令牌，请关闭后重新启用。',
  sampleTitle:'请求示例（已脱敏）',sampleNote:'直接使用本机 HTTP 客户端，禁用代理。将示例中的端口和令牌替换为实际值。所有请求都需要 Bearer 鉴权；只有标签页打开与 Cookie 导入接受不超过 1 MiB 的 JSON 请求体。',
  routesTitle:'可用接口',routeStatus:'服务契约版本及只读标记',routeProfiles:'环境 ID、分组、内核系列、版本和修订号',
  routeGroups:'分组 ID 和修订号',routeProcesses:'本次应用进程观察状态（未观察到不代表已停止）',
  routeActions:'按环境：POST start / stop；GET 或 POST tabs（打开需 url）；POST tabs/close（需 target）；GET 或 PUT cookies（导入需 cookies 数组）。只接受环境 ID、http(s) 地址与 Cookie 字段，不接受可执行路径、内核参数或页面脚本。',
  pagination:'列表支持 offset 和 limit 分页（每页 1–100 条）。不返回路径、凭据、名称、调试端口或原始进程详情。',
  limitsTitle:'迁移范围',limits:'当前不是旧版 API 的兼容替代：旧接口路由、MCP、RPA 与窗口同步均未接入。可用操作仅限上列项目；关闭 API 不会停止已经运行的浏览器。'
};
type Labels=typeof zh;
const en:Labels={
  title:'Local API',
  intro:'Provides preview profile, group and process observation metadata plus start, stop, tab and cookie operations for running profiles on this device only. Off by default; no LAN or internet access.',
  state:'Service status',address:'Listening address',access:'Access scope',loopback:'IPv4 local loopback · 127.0.0.1 · Bearer token',
  enabled:'Enabled',disabled:'Off',loading:'Reading status…',enabling:'Enabling…',disabling:'Turning off…',
  unknown:'Status unconfirmed',unavailable:'Local API service unavailable',
  enable:'Enable API',disable:'Turn off API',disableUnknown:'Try to turn off API',refresh:'Read status again',
  loadError:'Could not confirm API status. Read again or explicitly turn off the service; it will not enable automatically.',
  enableError:'Enable result unconfirmed; the service may be running. Read status or explicitly turn it off. No automatic retry.',
  disableError:'Shutdown unconfirmed; the service may still be running. Read status or explicitly try turning it off again. No automatic retry.',
  tokenTitle:'Access token for this activation',tokenNotice:'The token is returned only when enabling. Hiding it, leaving this page, reading status or turning off the API removes the display. Keep it out of URLs, logs and public content.',
  hideToken:'Hide token',tokenUnavailable:'The current token cannot be retrieved. To issue a new token, turn off the API and enable it again.',
  sampleTitle:'Request example (redacted)',sampleNote:'Use a direct local HTTP client without a proxy. Replace the example port and token with actual values. Every request needs Bearer authorization; only tab opening and cookie import accept a JSON body of at most 1 MiB.',
  routesTitle:'Available routes',routeStatus:'Service contract version and read-only flag',routeProfiles:'Profile ID, group, engine family, version and revision',
  routeGroups:'Group ID and revision',routeProcesses:'Process observations in this app session (no observation does not mean stopped)',
  routeActions:'Per profile: POST start / stop; GET or POST tabs (opening needs url); POST tabs/close (needs target); GET or PUT cookies (import needs a cookies array). Only profile IDs, http(s) URLs and cookie fields are accepted; never executable paths, kernel flags or page scripts.',
  pagination:'Lists accept offset and limit pagination (1–100 rows per page). No paths, credentials, names, debug ports or raw process details are returned.',
  limitsTitle:'Migration scope',limits:'Not a compatible replacement for the legacy API: legacy routes, MCP, RPA and window sync are not connected. Only the operations listed above exist; turning off the API does not stop running browsers.'
};
const ru:Labels={
  title:'Локальный API',
  intro:'Предоставляет на этом устройстве метаданные профилей, групп и процессов, а также запуск, остановку, управление вкладками и cookie для запущенных профилей. По умолчанию выключен; доступа из локальной сети и интернета нет.',
  state:'Статус службы',address:'Адрес прослушивания',access:'Область доступа',loopback:'IPv4 локальный цикл · 127.0.0.1 · токен Bearer',
  enabled:'Включён',disabled:'Выключен',loading:'Чтение статуса…',enabling:'Включение…',disabling:'Выключение…',
  unknown:'Статус не подтверждён',unavailable:'Служба локального API недоступна',
  enable:'Включить API',disable:'Выключить API',disableUnknown:'Попытаться выключить API',refresh:'Прочитать статус снова',
  loadError:'Не удалось подтвердить статус API. Прочитайте снова или явно выключите службу; автоматического включения нет.',
  enableError:'Включение не подтверждено; служба может уже работать. Прочитайте статус или явно выключите службу. Автоповтора нет.',
  disableError:'Выключение не подтверждено; служба может продолжать работу. Прочитайте статус или явно повторите выключение. Автоповтора нет.',
  tokenTitle:'Токен доступа для текущего включения',tokenNotice:'Токен выдаётся только при включении. После скрытия, ухода со страницы, чтения статуса или выключения токен больше не показывается. Не помещайте его в URL, журналы или общедоступные данные.',
  hideToken:'Скрыть токен',tokenUnavailable:'Текущий токен нельзя получить повторно. Для выдачи нового токена выключите API и включите заново.',
  sampleTitle:'Пример запроса (без секретов)',sampleNote:'Используйте локальный HTTP-клиент без прокси. Подставьте действительные порт и токен. Все запросы требуют авторизации Bearer; только открытие вкладки и импорт cookie принимают тело JSON размером до 1 МиБ.',
  routesTitle:'Доступные маршруты',routeStatus:'Версия контракта службы и признак режима чтения',routeProfiles:'ID профиля, группа, семейство ядра, версия и ревизия',
  routeGroups:'ID группы и ревизия',routeProcesses:'Наблюдаемые процессы сеанса приложения (нет наблюдения — не значит остановлен)',
  routeActions:'Для профиля: POST start / stop; GET или POST tabs (открытие требует url); POST tabs/close (требует target); GET или PUT cookies (импорт требует массив cookies). Принимаются только ID профиля, http(s)-адреса и поля cookie; никогда — пути к исполняемым файлам, флаги ядра или скрипты страниц.',
  pagination:'Для списков доступны offset и limit (1–100 записей на страницу). Пути, учётные данные, имена, порты отладки и подробности процессов не выдаются.',
  limitsTitle:'Область миграции',limits:'Не является совместимой заменой прежнего API: старые маршруты, MCP, RPA и синхронизация окон не подключены. Доступны только перечисленные выше операции; выключение API не останавливает уже запущенные браузеры.'
};
export function localAPILabels(locale:ResolvedLocale):Labels{return locale==='en'?en:locale==='ru'?ru:zh;}
