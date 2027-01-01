export type ShellLocale='zh-CN'|'en'|'ru';
const zh={
  navigation:'工作台',create:'创建窗口',profiles:'窗口管理',groups:'项目管理',proxies:'代理 IP',accounts:'平台账号',extensions:'扩展中心',kernels:'内核管理',
  automation:'AI & 自动化',sync:'窗口同步',templates:'模板商城',tasks:'任务管理',myTemplates:'我的模板',skills:'Skill 管理',automationBadge:'自动化',
  workspace:'本地工作区',profileCount:'窗口总数',running:'运行中',preview:'迁移预览',notReady:'此功能尚未迁移',location:'当前网络定位未验证',
  update:'检查更新',messages:'通知',refresh:'刷新界面',menu:'本地工作区菜单',settings:'设置',language:'语言',theme:'主题模式',collapse:'收起',expand:'展开',migration:'迁移预演',windowTemplates:'窗口模板',
};
type Labels=typeof zh;
const en:Labels={
  navigation:'Workbench',create:'Create Profile',profiles:'Profiles',groups:'Projects',proxies:'Proxies',accounts:'Accounts',extensions:'Extensions',kernels:'Kernel Management',
  automation:'AI & Automation',sync:'Synchronizer',templates:'Template Hub',tasks:'Task Management',myTemplates:'My Templates',skills:'Skills',automationBadge:'Automation',
  workspace:'Local Workspace',profileCount:'Total Profiles',running:'Running',preview:'Migration Preview',notReady:'Not migrated yet',location:'Network location unverified',
  update:'Check for Updates',messages:'Messages',refresh:'Refresh Interface',menu:'Local workspace menu',settings:'Settings',language:'Language',theme:'Theme Mode',collapse:'Collapse',expand:'Expand',migration:'Migration dry run',windowTemplates:'Window Templates'
};
const ru:Labels={
  navigation:'Рабочая область',create:'Создать профиль',profiles:'Профили',groups:'Проектами',proxies:'Ресурсы прокси',accounts:'Аккаунт платформы',extensions:'Центр расширений',kernels:'Управление ядром',
  automation:'ИИ и автоматизация',sync:'Cинхронизатор',templates:'Магазин шаблонов',tasks:'Управление задачами',myTemplates:'Мои шаблоны',skills:'Навыки',automationBadge:'Автоматизация',
  workspace:'Локальная среда',profileCount:'Всего профилей',running:'Running',preview:'Предпросмотр',notReady:'Пока недоступно',location:'Местоположение сети не проверено',
  update:'Проверить обновления',messages:'Уведомления',refresh:'Обновить интерфейс',menu:'Меню локальной среды',settings:'Настройки',language:'Язык',theme:'Режим темы',collapse:'Свернуть',expand:'Развернуть',migration:'Проверка миграции',windowTemplates:'Шаблоны окон'
};
export const shellLabels=(locale:ShellLocale)=>locale==='en'?en:locale==='ru'?ru:zh;
