const zh = {
  title:'指纹配置',scope:'身份配置在创建时生成并持久保存；关闭、重启、升级内核都不会重新生成。只有点击「随机」或修改并保存时才会更改。',
  random:'随机',save:'保存',cancel:'关闭',saving:'保存中…',reset:'跟随内核默认',resetTitle:'清除已保存的身份，使用内核自身的默认行为启动',
  native:'当前未保存身份，使用内核默认行为。',summary:'概要',advanced:'高级',family:'内核',platform:'系统平台',language:'语言',timezone:'时区',
  cores:'CPU 核心数',coresAuto:'由内核根据种子生成',brand:'浏览器品牌',brandVersion:'品牌版本',brandVersionAuto:'内核默认',platformVersion:'系统版本',platformVersionAuto:'内核默认',
  webrtc:'WebRTC',webrtcProxy:'仅代理（推荐）',webrtcDefault:'内核默认',disableSpoofing:'不伪装的项目',spoof:{font:'字体',audio:'音频',canvas:'Canvas',clientrects:'ClientRects',gpu:'GPU'},
  screen:'屏幕',seed:'种子',derived:'由其他配置推导',
  userAgent:'自定义 UA',userAgentAuto:'留空时按内核和已保存的配置生成',
  crossOS:'此内核只保证导航器与请求头层面的跨系统一致，字体渲染和文本度量可能与所选系统不同。',
  hostOnly:'当前标准版本只完整支持宿主系统。',hostTag:'本机',unchanged:'没有更改',stale:'记录已被更改，请关闭后重试。',
  invalid:'有配置项无效：',unsupported:'所选内核不支持：',unavailable:'无法连接本地服务。',uncertain:'结果未确认，请刷新后核对。',
  field:{schema:'配置版本',family:'内核',seed:'种子',platform:'系统平台',platformVersion:'系统版本',brand:'浏览器品牌',brandVersion:'品牌版本',userAgent:'自定义 UA',hardwareConcurrency:'CPU 核心数',language:'语言',timezone:'时区',webrtc:'WebRTC',disableSpoofing:'不伪装的项目',screen:'屏幕',unknown:'未知字段'},
  edit:'编辑指纹',proxy:'代理',proxyDirect:'直连（不使用代理）',proxyMissing:'代理记录已不存在',applied:'身份通过内核公开的配置接口生效；实际运行值以浏览器内页面读取为准。',
  duplicate:'复制环境',duplicateName:'新环境名称',keepIdentity:'保留当前指纹配置（取消则重新随机生成）',duplicateConfirm:'确认复制',duplicateFailed:'复制失败，请检查名称或刷新后重试。',duplicateSuffix:'副本',
  exportConfig:'导出配置',exportFailed:'导出配置失败。',
  importConfig:'导入配置',importScope:'导入导出的 JSON 环境配置（不包含浏览器目录、Cookie 或代理密码）；不支持的旧字段会明确提示，不会伪装生效。',importFile:'选择 JSON 文件',importJson:'配置 JSON',importName:'名称（可选，覆盖配置内名称）',importGroup:'分组',importKernel:'绑定已校验的内核版本',importSubmit:'导入并创建',importInvalid:'配置 JSON 无效、内核未匹配或名称不可用。',importDone:'已导入配置并创建新环境。',importUnsupported:'以下字段不被当前内核支持，未应用：',importWarnings:'以下引用在本地缺失，已跳过：',importWarningMap:{proxy_missing:'代理记录缺失',extension_missing:'部分扩展缺失',extensions_unsupported:'当前内核不支持扩展'}
};
export type FingerprintLabels=typeof zh;
const en:FingerprintLabels={
  title:'Fingerprint',scope:'The identity is generated once on creation and persisted. Closing, restarting or upgrading the kernel never regenerates it. Only "Random" or an explicit edit and save changes it.',
  random:'Random',save:'Save',cancel:'Close',saving:'Saving…',reset:'Use kernel defaults',resetTitle:'Clear the saved identity and launch with the kernel\'s own defaults',
  native:'No identity is saved; the kernel defaults are used.',summary:'Overview',advanced:'Advanced',family:'Kernel',platform:'Platform',language:'Language',timezone:'Time zone',
  cores:'CPU cores',coresAuto:'Derived from the seed by the kernel',brand:'Browser brand',brandVersion:'Brand version',brandVersionAuto:'Kernel default',platformVersion:'Platform version',platformVersionAuto:'Kernel default',
  webrtc:'WebRTC',webrtcProxy:'Proxy only (recommended)',webrtcDefault:'Kernel default',disableSpoofing:'Disabled spoofing',spoof:{font:'Fonts',audio:'Audio',canvas:'Canvas',clientrects:'ClientRects',gpu:'GPU'},
  screen:'Screen',seed:'Seed',derived:'Derived from other settings',
  userAgent:'Custom user agent',userAgentAuto:'Leave empty to derive from the kernel and saved settings',
  crossOS:'This kernel guarantees cross-platform consistency at the navigator and header level only; font rendering and text metrics may differ from the selected platform.',
  hostOnly:'The standard build fully supports the host platform only.',hostTag:'host',unchanged:'No changes',stale:'The record changed. Close and try again.',
  invalid:'Invalid value: ',unsupported:'Not supported by this kernel: ',unavailable:'The local service is unavailable.',uncertain:'The result is unconfirmed. Refresh and verify.',
  field:{schema:'Schema',family:'Kernel',seed:'Seed',platform:'Platform',platformVersion:'Platform version',brand:'Browser brand',brandVersion:'Brand version',userAgent:'Custom user agent',hardwareConcurrency:'CPU cores',language:'Language',timezone:'Time zone',webrtc:'WebRTC',disableSpoofing:'Disabled spoofing',screen:'Screen',unknown:'Unknown field'},
  edit:'Edit fingerprint',proxy:'Proxy',proxyDirect:'Direct (no proxy)',proxyMissing:'Proxy record no longer exists',applied:'The identity is applied through the kernel\'s public configuration interface; actual runtime values are what pages read inside the browser.',
  duplicate:'Duplicate',duplicateName:'New profile name',keepIdentity:'Keep current identity (uncheck to randomize)',duplicateConfirm:'Create copy',duplicateFailed:'Could not duplicate profile; check the name or refresh and try again.',duplicateSuffix:'Copy',
  exportConfig:'Export config',exportFailed:'Could not export profile configuration.',
  importConfig:'Import config',importScope:'Import an exported JSON profile config (no browser directory, cookies, or proxy passwords). Unsupported fields are reported explicitly and never faked.',importFile:'Choose JSON file',importJson:'Config JSON',importName:'Name override (optional)',importGroup:'Group',importKernel:'Verified kernel release',importSubmit:'Import & create',importInvalid:'Invalid config JSON, unmatched kernel, or unavailable name.',importDone:'Config imported and new profile created.',importUnsupported:'Unsupported by this kernel (not applied):',importWarnings:'Skipped missing local references:',importWarningMap:{proxy_missing:'Missing proxy record',extension_missing:'Missing extension package(s)',extensions_unsupported:'Extensions unsupported for this kernel'}
};
const ru:FingerprintLabels={
  title:'Отпечаток',scope:'Идентичность создаётся один раз при создании и сохраняется. Закрытие, перезапуск или обновление ядра не создаёт её заново. Изменить её может только «Случайно» или явное изменение с сохранением.',
  random:'Случайно',save:'Сохранить',cancel:'Закрыть',saving:'Сохранение…',reset:'По умолчанию ядра',resetTitle:'Удалить сохранённую идентичность и запускать с настройками ядра по умолчанию',
  native:'Идентичность не сохранена; используются настройки ядра по умолчанию.',summary:'Обзор',advanced:'Дополнительно',family:'Ядро',platform:'Платформа',language:'Язык',timezone:'Часовой пояс',
  cores:'Ядра ЦП',coresAuto:'Определяется ядром по seed',brand:'Браузер',brandVersion:'Версия бренда',brandVersionAuto:'По умолчанию ядра',platformVersion:'Версия платформы',platformVersionAuto:'По умолчанию ядра',
  webrtc:'WebRTC',webrtcProxy:'Только прокси (рекомендуется)',webrtcDefault:'По умолчанию ядра',disableSpoofing:'Отключённая подмена',spoof:{font:'Шрифты',audio:'Аудио',canvas:'Canvas',clientrects:'ClientRects',gpu:'GPU'},
  screen:'Экран',seed:'Seed',derived:'Выводится из других настроек',
  userAgent:'Свой User-Agent',userAgentAuto:'Пустое поле использует ядро и сохранённые настройки',
  crossOS:'Это ядро гарантирует согласованность между платформами только на уровне navigator и заголовков; отрисовка шрифтов и метрики текста могут отличаться.',
  hostOnly:'Стандартная сборка полностью поддерживает только платформу хоста.',hostTag:'хост',unchanged:'Изменений нет',stale:'Запись изменена. Закройте и повторите.',
  invalid:'Недопустимое значение: ',unsupported:'Не поддерживается ядром: ',unavailable:'Локальная служба недоступна.',uncertain:'Результат не подтверждён. Обновите и проверьте.',
  field:{schema:'Схема',family:'Ядро',seed:'Seed',platform:'Платформа',platformVersion:'Версия платформы',brand:'Браузер',brandVersion:'Версия бренда',userAgent:'Свой User-Agent',hardwareConcurrency:'Ядра ЦП',language:'Язык',timezone:'Часовой пояс',webrtc:'WebRTC',disableSpoofing:'Отключённая подмена',screen:'Экран',unknown:'Неизвестное поле'},
  edit:'Изменить отпечаток',proxy:'Прокси',proxyDirect:'Напрямую (без прокси)',proxyMissing:'Запись прокси больше не существует',applied:'Идентичность применяется через публичный интерфейс конфигурации ядра; фактические значения — это то, что страницы читают в браузере.',
  duplicate:'Дублировать',duplicateName:'Имя нового профиля',keepIdentity:'Сохранить текущий отпечаток (иначе создать случайный)',duplicateConfirm:'Создать копию',duplicateFailed:'Не удалось дублировать профиль; проверьте имя или обновите список.',duplicateSuffix:'копия',
  exportConfig:'Экспорт',exportFailed:'Не удалось экспортировать конфигурацию.',
  importConfig:'Импорт конфигурации',importScope:'Импорт экспортированной JSON-конфигурации профиля (без каталога браузера, cookie и паролей прокси). Неподдерживаемые поля указаны явно.',importFile:'Выбрать JSON-файл',importJson:'JSON конфигурации',importName:'Новое имя (необязательно)',importGroup:'Группа',importKernel:'Проверенная версия ядра',importSubmit:'Импортировать',importInvalid:'Неверный JSON, неподходящее ядро или недопустимое имя.',importDone:'Конфигурация импортирована, профиль создан.',importUnsupported:'Не поддерживается этим ядром (не применено):',importWarnings:'Пропущены отсутствующие локальные ссылки:',importWarningMap:{proxy_missing:'Прокси не найден',extension_missing:'Часть расширений не найдена',extensions_unsupported:'Расширения не поддерживаются этим ядром'}
};
export function fingerprintLabels(locale:string):FingerprintLabels {
  const lang=locale.toLowerCase().split('-')[0];
  return lang==='en'?en:lang==='ru'?ru:zh;
}
