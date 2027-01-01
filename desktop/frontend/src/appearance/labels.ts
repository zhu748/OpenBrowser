import type {ResolvedLocale} from './model';
const zh={
  title:'外观设置',theme:'主题模式',locale:'语言',system:'跟随系统',light:'浅色模式',dark:'深色模式',save:'保存',refresh:'重新读取',
  loading:'读取外观设置…',saving:'正在保存…',unavailable:'外观设置服务不可用。当前使用系统外观，不会自动写入。',
  load:'无法读取外观设置。已有设置不会自动覆盖；请重试读取。',
  saveError:'保存结果未确认。请先重新读取设置并核对后再修改。',
  conflict:'设置已在其他操作中更改。当前已显示服务返回的设置；请确认后重新修改。',
  durability:'设置已发布，但磁盘持久性未确认。不会自动重试。',
  scope:'仅影响迁移预览。选择“跟随系统”时系统变动仅改变显示，不写入解析后的主题或语言。'
};
type Labels=typeof zh;
const en:Labels={
  title:'Appearance Settings',theme:'Theme Mode',locale:'Language',system:'Follow System',light:'Light Mode',dark:'Dark Mode',save:'Save',refresh:'Read again',
  loading:'Reading appearance settings…',saving:'Saving…',unavailable:'Appearance settings service unavailable. Using system presentation; nothing is written automatically.',
  load:'Could not read appearance settings. Existing settings will not be overwritten automatically; try reading again.',
  saveError:'Save result unconfirmed. Read current settings and review them before another change.',
  conflict:'Settings were changed elsewhere. The returned current settings are shown; review before editing again.',
  durability:'Settings were published, but disk durability is unconfirmed. No automatic retry.',
  scope:'Applies to the migration preview only. Follow System updates presentation but never saves the resolved theme or language.'
};
const ru:Labels={
  title:'Настройки оформления',theme:'Тема',locale:'Язык',system:'Как в системе',light:'Светлая тема',dark:'Тёмная тема',save:'Сохранить',refresh:'Прочитать снова',
  loading:'Чтение настроек оформления…',saving:'Сохранение…',unavailable:'Служба оформления недоступна. Используется системный вид; автоматической записи нет.',
  load:'Не удалось прочитать настройки. Существующие данные не будут перезаписаны автоматически; повторите чтение.',
  saveError:'Сохранение не подтверждено. Прочитайте текущие настройки перед изменением.',
  conflict:'Настройки изменены другим действием. Показаны возвращённые текущие настройки; проверьте их перед правкой.',
  durability:'Настройки опубликованы, но долговечность записи на диск не подтверждена. Автоповтор отключён.',
  scope:'Только для предпросмотра миграции. Системный режим изменяет оформление, но не сохраняет вычисленные тему или язык.'
};
export function appearanceLabels(locale:ResolvedLocale):Labels{return locale==='en'?en:locale==='ru'?ru:zh;}
