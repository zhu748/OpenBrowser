const zh = {
  profiles:'窗口管理',groups:'项目管理',allProfiles:'全部窗口',favorite:'收藏',opened:'已打开',transfer:'转移中',trash:'回收站',
  quick:'快速创建',newGroup:'创建项目',search:'搜索名称',filter:'筛选',allGroups:'所有项目',unassigned:'未分组',
  sort:'排序：升序、降序、还原',refresh:'刷新',number:'编号',numberSource:'由本预览在新建时分配；不是旧版窗口编号',numberUnknown:'未记录预览编号',profileName:'窗口名称',operation:'操作',remark:'备注',tags:'标签',project:'项目',lastOpened:'最后打开',other:'其他',
  open:'打开窗口',groupInfo:'项目信息',groupCount:'窗口数量',details:'查看详情',back:'返回项目管理',
  emptyProfiles:'暂无窗口',emptyProfilesDesc:'窗口是 OpenBrowser 的核心功能，可以帮助您管理多个浏览器窗口，并为它们设置不同的项目、平台账号、代理 IP 等，以方便您更好地执行业务操作。',emptyGroups:'暂无项目',noMatch:'暂无查询结果',loading:'正在读取…',readFailed:'无法读取本地列表。请重试。',
  aiAuto:'AI 自动化',testAllProxies:'测试全部代理 IP',columnSettings:'列设置',tabSettings:'设置',tabTags:'标签管理',
  readStale:'刷新失败，仍显示上次成功读取的列表。',host:'当前宿主未连接本地列表服务。请在桌面应用中打开。',
  pending:'当前仅支持读取窗口和项目。创建、打开、编辑、收藏等操作仍需使用旧版。',
  unavailable:'此功能尚未迁移',searchFieldUnavailable:'所选搜索字段状态未确认，无法确认完整筛选结果。',notKnown:'—',unknownGroup:'项目暂不可用',total:'总计',totalUnit:'个',each:'条/页',previous:'上一页',next:'下一页',
  page:'页码',of:'/',jumpToPage:'跳转页数至',jumpPageGo:'跳转',jumpPageInvalid:'请输入有效页码',filterByGroup:'按项目筛选',version:'内核版本'
};
export type Labels=typeof zh;
const en:Labels={
  profiles:'Profile Management',groups:'Project Management',allProfiles:'All Profiles',favorite:'Favorites',opened:'Opened',transfer:'Transferring',trash:'Recycle Bin',
  quick:'Quick Create',newGroup:'Create Project',search:'Search by name',filter:'Filter',allGroups:'All projects',unassigned:'Ungrouped',
  sort:'Sort ascending, descending, then reset',refresh:'Refresh',number:'No.',numberSource:'Assigned when created in this preview; not the legacy window number',numberUnknown:'No preview number recorded',profileName:'Profile Name',operation:'Actions',remark:'Notes',tags:'Tags',project:'Project',lastOpened:'Last opened',other:'Other',
  open:'Open Profile',groupInfo:'Project Info',groupCount:'Profiles',details:'View details',back:'Back to projects',
  emptyProfiles:'No profiles',emptyProfilesDesc:'Profiles are the core of OpenBrowser. Manage multiple browser profiles and configure separate projects, platform accounts, and proxies for each one.',emptyGroups:'No projects',noMatch:'No matching results',loading:'Loading…',readFailed:'Could not read local lists. Try again.',
  aiAuto:'AI Automation',testAllProxies:'Test all proxies',columnSettings:'Column settings',tabSettings:'Settings',tabTags:'Tag management',
  readStale:'Refresh failed. Showing the last successfully loaded list.',host:'The local list service is unavailable. Open the desktop application.',
  pending:'Read-only profile and project preview. Use the old app to create, open, edit or favorite profiles.',
  unavailable:'Not migrated yet',searchFieldUnavailable:'The selected search field is unconfirmed. Complete results are unavailable.',notKnown:'—',unknownGroup:'Project unavailable',total:'Total',totalUnit:'',each:'/page',previous:'Previous',next:'Next',
  page:'Page',of:'/',jumpToPage:'Jump to page',jumpPageGo:'Go',jumpPageInvalid:'Enter a valid page number',filterByGroup:'Filter by project',version:'Kernel version'
};
const ru:Labels={
  profiles:'Управление окнами',groups:'Управление проектами',allProfiles:'Все окна',favorite:'Избранное',opened:'Открытые',transfer:'Перемещение',trash:'Корзина',
  quick:'Быстрое создание',newGroup:'Создать проект',search:'Поиск по имени',filter:'Фильтр',allGroups:'Все проекты',unassigned:'Без группы',
  sort:'По возрастанию, убыванию, затем сброс',refresh:'Обновить',number:'№',numberSource:'Назначен при создании в предпросмотре; это не номер из старой версии',numberUnknown:'Номер предпросмотра не записан',profileName:'Имя окна',operation:'Действия',remark:'Заметки',tags:'Метки',project:'Проект',lastOpened:'Последнее открытие',other:'Прочее',
  open:'Открыть окно',groupInfo:'Информация о проекте',groupCount:'Количество окон',details:'Подробнее',back:'К проектам',
  emptyProfiles:'Нет окон',emptyProfilesDesc:'Окна — основа OpenBrowser. Управляйте несколькими профилями браузера с отдельными проектами, аккаунтами и прокси для каждого.',emptyGroups:'Нет проектов',noMatch:'Нет результатов',loading:'Загрузка…',readFailed:'Не удалось прочитать списки. Повторите попытку.',
  aiAuto:'ИИ-автоматизация',testAllProxies:'Тестировать все прокси',columnSettings:'Настройка столбцов',tabSettings:'Настройки',tabTags:'Управление метками',
  readStale:'Обновление не удалось. Показан последний успешно загруженный список.',host:'Служба списков недоступна. Откройте настольное приложение.',
  pending:'Предпросмотр только для чтения. Для создания, открытия, изменения и избранного используйте прежнее приложение.',
  unavailable:'Пока недоступно',searchFieldUnavailable:'Выбранное поле поиска не подтверждено. Полный результат недоступен.',notKnown:'—',unknownGroup:'Проект недоступен',total:'Всего',totalUnit:'',each:'/стр.',previous:'Назад',next:'Далее',
  page:'Страница',of:'/',jumpToPage:'Перейти к странице',jumpPageGo:'Перейти',jumpPageInvalid:'Введите допустимый номер страницы',filterByGroup:'Фильтр по проекту',version:'Версия ядра'
};
export function labels(locale:string):Labels {
  const lang=locale.toLowerCase().split('-')[0];
  return lang==='en'?en:lang==='ru'?ru:zh;
}
