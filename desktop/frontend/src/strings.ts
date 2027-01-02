export const zh = {
  title:'内核管理',subtitle:'统一管理本地 Chrome / Firefox 独立浏览器内核、设置默认版本或导入本机可执行程序',
  overview:'内核概览',primary:'当前默认内核',chrome:'已安装 Chrome',firefox:'已安装 Firefox',units:'个版本',installed:'已安装内核',
  refresh:'刷新',download:'下载内核',downloadStable:'下载 Chrome Stable',downloadNow:'立即下载 Chrome Stable',chromeShort:'Chrome',firefoxShort:'Firefox',description:'从官方发布目录拉取指定版本的 Chrome 或 Firefox 独立内核并自动校验安装',
  family:'内核引擎',query:'获取可下载版本',target:'目标版本',install:'安装所选版本',loading:'正在加载官方版本目录…',initial:'请先获取可下载版本',
  none:'当前平台没有符合条件的发行版本',stable:'正式版',pre:'预发布版',select:'请选择目标版本',count:'可下载版本',
  local:'添加本地可执行文件',localDesc:'选择本机已安装的 Chrome / Firefox 可执行程序快速注册',path:'可执行文件路径',choose:'选择文件',use:'使用此内核',all:'全部',
  pending:'安装、本地注册及已安装版本管理尚未接入此预览。',host:'请在 Wails 桌面应用中打开以获取版本。',failed:'无法获取发行版本',
  placeholder:'选择或输入 Chrome / Firefox 可执行文件路径'
};
export type Strings = typeof zh;
const en:Strings = {
  title:'Kernel Management',subtitle:'Manage local Chrome / Firefox kernels, set a default version or import a local executable.',
  overview:'Kernel overview',primary:'Default kernel',chrome:'Installed Chrome',firefox:'Installed Firefox',units:'versions',installed:'Installed kernels',
  refresh:'Refresh',download:'Download kernel',downloadStable:'Download Chrome Stable',downloadNow:'Download Chrome Stable',chromeShort:'Chrome',firefoxShort:'Firefox',description:'Get independent Chrome or Firefox builds from official releases and verify them on installation.',
  family:'Engine',query:'Get available versions',target:'Target version',install:'Install selected version',loading:'Loading official releases…',initial:'Get available versions first',
  none:'No eligible release for this platform.',stable:'Stable',pre:'Prerelease',select:'Choose a version',count:'Available versions',
  local:'Add a local executable',localDesc:'Register an existing Chrome / Firefox executable on this device.',path:'Executable path',choose:'Choose file',use:'Use this kernel',all:'All',
  pending:'Installation, local registration and installed-version management are not connected in this preview.',host:'Open in the Wails desktop app to get releases.',failed:'Could not get releases',
  placeholder:'Choose or enter a Chrome / Firefox executable path'
};
const ru:Strings = {
  title:'Управление ядрами',subtitle:'Управление локальными ядрами Chrome / Firefox, выбор версии по умолчанию и импорт исполняемого файла.',
  overview:'Обзор ядер',primary:'Ядро по умолчанию',chrome:'Установлено Chrome',firefox:'Установлено Firefox',units:'версий',installed:'Установленные ядра',
  refresh:'Обновить',download:'Загрузить ядро',downloadStable:'Скачать Chrome Stable',downloadNow:'Скачать Chrome Stable',chromeShort:'Chrome',firefoxShort:'Firefox',description:'Получение версий Chrome или Firefox из официальных выпусков с проверкой при установке.',
  family:'Движок',query:'Получить список версий',target:'Целевая версия',install:'Установить выбранную версию',loading:'Загрузка списка выпусков…',initial:'Сначала получите список версий',
  none:'Нет подходящих выпусков для этой платформы.',stable:'Стабильная',pre:'Предварительная',select:'Выберите версию',count:'Доступные версии',
  local:'Добавить локальный файл',localDesc:'Зарегистрируйте исполняемый файл Chrome / Firefox на этом устройстве.',path:'Путь к файлу',choose:'Выбрать файл',use:'Использовать ядро',all:'Все',
  pending:'Установка, регистрация и управление установленными версиями пока недоступны в этой сборке.',host:'Для получения выпусков откройте настольное приложение Wails.',failed:'Не удалось получить выпуски',
  placeholder:'Выберите или укажите путь к Chrome / Firefox'
};
export function strings(locale:string):[string,Strings] {
  const primary = locale.toLowerCase().split('-')[0];
  return primary==='en' ? ['en',en] : primary==='ru' ? ['ru',ru] : ['zh-CN',zh];
}
