const en={
  title:'Window Configuration References',subtitle:'Save exact browser configuration references in the local catalog. They are metadata only; nothing is applied or launched.',
  import:'Import Window File',create:'Create Template',saved:'Saved Templates',refresh:'Refresh List',empty:'No templates yet.',
  unavailable:'Native template catalog is unavailable.',loading:'Reading templates…',readError:'Could not read the template catalog.',readStale:'Refresh failed. Previously observed templates are shown.',unsupported:'Unavailable in this preview',
  edit:'Edit Reference',use:'Apply Template',openDraft:'Open New Window Draft',draftNotice:'Check the exact installed kernel and open a new-window draft only. No profile is created or launched.',draftUnavailable:'The template changed, is unsupported, or its exact installed kernel is unavailable. No draft or profile was created.',remove:'Delete',details:'Reference Details',stored:'Stored reference · generation not checked',onlyLocal:'Reference only; this is not a browser profile or execution plan.',
  name:'Template name',remark:'Remark',family:'Browser family',generation:'Exact kernel generation',digest:'Archive SHA-256',preferences:'Browser preferences',language:'Browser UI language',theme:'Browser UI theme',unchanged:'Unchanged (preserve existing preference)',
  createTitle:'Create Configuration Reference',editTitle:'Edit Configuration Reference',chooseGeneration:'Select a verified installed generation',choosePlaceholder:'Select a kernel generation…',
  currentReference:'Retain exact stored reference',changeReference:'View verified installed generations',backToCurrent:'Keep stored reference',verified:'Verified installed observation',unknownChannel:'Release channel unknown',stable:'Stable',prerelease:'Prerelease',
  chromium:'Chromium',firefox:'Firefox',noVerified:'No verified installed generation is available.',inventoryLoading:'Checking native installed inventory…',inventoryError:'Installed inventory could not be verified. No new reference can be selected.',
  retainNotice:'This metadata edit retains the recorded exact reference even if its current availability has not been checked.',selectNotice:'Only exact verified installed generations can be selected. The native backend independently checks the selected reference when saved.',
  familyNotice:'The browser family of an existing template cannot change. Create a separate reference for a different family.',prefNotice:'The only supported preference policy is explicit unchanged. This catalog does not write browser settings.',
  nameHint:'1–120 characters; plain text, no URL or credentials.',remarkHint:'Optional, up to 500 characters; plain text without line breaks, URLs or credentials.',invalidText:'Check the name and remark constraints.',save:'Save Reference',cancel:'Cancel',close:'Close',
  deleteTitle:'Confirm template deletion',deleteScope:'Delete only this saved reference from the local catalog. Existing windows, browser data and installed kernels are not changed.',deleteID:'Template ID',deleteRevision:'Revision',deleteConsent:'I confirm deletion of this exact saved template only.',deleteSubmit:'Delete This Template',deleting:'Deleting and checking the catalog…',
  deleteResult:'Template deletion verified. Existing windows and installed kernels were not changed.',deleteChanged:'The selected template changed or could not be verified. No deletion was requested. Review the refreshed catalog.',deleteConflict:'The selected template changed elsewhere. This deletion was not applied; review the refreshed catalog.',deleteDurability:'The template is absent from the catalog, but disk durability is unconfirmed. Review the catalog and do not repeat the deletion.',deleteUnknown:'The final deletion state could not be confirmed. It will not be replayed. Review the catalog and refresh explicitly before another mutation.',
  saving:'Saving reference…',opening:'Reading current reference…',editUnavailable:'Could not read the actual reference for editing. No changes were made.',
  savedResult:'Local reference saved. Nothing was applied or launched.',conflict:'The reference changed elsewhere. No update was applied. Review the refreshed record before editing again.',
  durability:'The reference was published but disk durability is unconfirmed. Review the catalog and do not repeat the previous mutation.',
  unknown:'The mutation result could not be confirmed. It will not be replayed. Review refreshed records, then refresh explicitly before starting a new edit.',
  reconciled:'Catalog refreshed. The previous mutation was not replayed; a new edit requires a fresh decision.',blocked:'Review the previous result, then refresh the list explicitly before a new mutation.',updated:'Updated',notChecked:'Not checked',noChanges:'No changes to save',verifyAgain:'Refresh verified inventory'
};
export type Labels=typeof en;
const zh:Labels={
  title:'窗口配置参考模板',subtitle:'将精确的浏览器配置引用保存在本地目录中。仅记录元数据，不会应用或启动。',
  import:'导入窗口文件',create:'创建模板',saved:'已保存的模板',refresh:'刷新列表',empty:'暂无模板',
  unavailable:'本地模板服务不可用。',loading:'正在读取模板…',readError:'无法读取本地模板目录。',readStale:'刷新失败，当前显示上次读取的模板。',unsupported:'预览版暂不支持',
  edit:'编辑参考',use:'应用模板',openDraft:'新建窗口草稿',draftNotice:'校验精确的已安装内核，仅打开新建窗口草稿，不会创建或启动环境。',draftUnavailable:'模板已变更、不受支持或其精确已安装内核不可用。未创建草稿或环境。',remove:'删除',details:'参考详情',stored:'保存的引用 · 内核状态未检查',onlyLocal:'仅供配置参考，不是浏览器环境或执行计划。',
  name:'模板名称',remark:'备注',family:'浏览器系列',generation:'精确内核版本',digest:'归档 SHA-256',preferences:'浏览器偏好',language:'浏览器界面语言',theme:'浏览器界面主题',unchanged:'保持原有设置（不更改）',
  createTitle:'创建配置参考模板',editTitle:'编辑配置参考模板',chooseGeneration:'选择已验证的已安装内核',choosePlaceholder:'请选择内核版本…',
  currentReference:'保留已保存的精确引用',changeReference:'查看已验证的已安装内核',backToCurrent:'保留原有引用',verified:'本次已观察到安装验证通过',unknownChannel:'发行通道未知',stable:'正式版',prerelease:'预发布版',
  chromium:'Chromium',firefox:'Firefox',noVerified:'当前无可选择的已验证内核。',inventoryLoading:'正在检查本地已安装内核…',inventoryError:'无法验证已安装内核，不能选择新引用。',
  retainNotice:'此次仅编辑元数据，保留已保存的精确引用，不代表当前内核已检查或可用。',selectNotice:'只能选择明确验证通过的已安装内核。保存时系统会独立检查所选引用。',
  familyNotice:'现有模板的浏览器系列不可更改。不同系列请创建独立模板。',prefNotice:'当前仅支持明确保持原有偏好，本目录不会写入浏览器设置。',
  nameHint:'1–120 个字符，使用普通文本，不输入网址或凭据。',remarkHint:'可选，最多 500 个字符，使用普通文本，不输入换行、网址或凭据。',invalidText:'请检查名称和备注的填写要求。',save:'保存参考',cancel:'取消',close:'关闭',
  deleteTitle:'确认删除模板',deleteScope:'仅从本地目录移除此条已保存的参考模板，不会修改已创建的窗口、浏览器数据或已安装内核。',deleteID:'模板 ID',deleteRevision:'修订号',deleteConsent:'我确认仅删除此条精确的已保存模板。',deleteSubmit:'删除此模板',deleting:'正在删除并核对目录…',
  deleteResult:'已核实模板删除，未修改已创建的窗口或已安装内核。',deleteChanged:'所选模板已变更或无法核实，未请求删除。请查看已刷新的目录。',deleteConflict:'所选模板已被其他操作修改，本次未删除；请查看刷新后的目录。',deleteDurability:'目录中已无此模板，但未确认磁盘持久化状态。请先核对目录，不要重复删除。',deleteUnknown:'无法确认最终删除状态。不会重试，请核对目录并手动刷新后再进行新的修改。',
  saving:'正在保存参考…',opening:'正在读取当前参考…',editUnavailable:'无法读取当前参考，未进行任何修改。',
  savedResult:'已保存本地参考，未应用或启动浏览器。',conflict:'参考已被其他操作修改，本次未更新。请查看刷新后的记录再编辑。',
  durability:'参考已提交，但磁盘持久化状态未确认。请核对目录，不要重复上次操作。',
  unknown:'无法确认上次修改结果，不会重试。请核对已刷新的记录，并手动刷新后再开始新的编辑。',
  reconciled:'目录已刷新，未重复上次操作。新的修改需要重新确认。',blocked:'请核对上次操作结果，手动刷新列表后再进行新的修改。',updated:'更新时间',notChecked:'未检查',noChanges:'没有需要保存的修改',verifyAgain:'刷新已验证内核'
};
const ru:Labels={
  title:'Справочные конфигурации окон',subtitle:'Сохраняйте точные ссылки на конфигурации браузеров в локальном каталоге. Это только метаданные; ничего не применяется и не запускается.',
  import:'Импорт файла окна',create:'Создать шаблон',saved:'Сохранённые шаблоны',refresh:'Обновить список',empty:'Пока нет шаблонов.',
  unavailable:'Локальный каталог шаблонов недоступен.',loading:'Чтение шаблонов…',readError:'Не удалось прочитать локальный каталог.',readStale:'Обновление не удалось. Показаны ранее полученные шаблоны.',unsupported:'Недоступно в предварительной версии',
  edit:'Редактировать ссылку',use:'Применить шаблон',openDraft:'Открыть черновик нового окна',draftNotice:'Проверить точное установленное ядро и открыть только черновик. Профиль не создаётся и не запускается.',draftUnavailable:'Шаблон изменён, не поддерживается или точное ядро недоступно. Черновик и профиль не созданы.',remove:'Удалить',details:'Сведения о ссылке',stored:'Сохранённая ссылка · ядро не проверено',onlyLocal:'Только справочная конфигурация, не профиль браузера и не план выполнения.',
  name:'Название шаблона',remark:'Примечание',family:'Семейство браузера',generation:'Точная версия ядра',digest:'SHA-256 архива',preferences:'Настройки браузера',language:'Язык интерфейса браузера',theme:'Тема интерфейса браузера',unchanged:'Без изменений (сохранить текущую настройку)',
  createTitle:'Создать справочную конфигурацию',editTitle:'Редактировать справочную конфигурацию',chooseGeneration:'Выберите проверенное установленное ядро',choosePlaceholder:'Выберите версию ядра…',
  currentReference:'Сохранить точную ссылку',changeReference:'Показать проверенные установленные версии',backToCurrent:'Сохранить прежнюю ссылку',verified:'Установка проверена при чтении',unknownChannel:'Канал выпуска неизвестен',stable:'Стабильная',prerelease:'Предварительная',
  chromium:'Chromium',firefox:'Firefox',noVerified:'Нет доступных проверенных установленных версий.',inventoryLoading:'Проверка установленных ядер…',inventoryError:'Не удалось проверить установленные ядра. Новую ссылку выбрать нельзя.',
  retainNotice:'Изменяются только метаданные. Точная сохранённая ссылка сохраняется, даже если её доступность сейчас не проверена.',selectNotice:'Можно выбрать только точную проверенную установленную версию. При сохранении сервер повторно проверит ссылку.',
  familyNotice:'Семейство существующего шаблона менять нельзя. Создайте отдельную ссылку для другого семейства.',prefNotice:'Поддерживается только явное сохранение текущих настроек. Каталог не записывает настройки браузера.',
  nameHint:'1–120 символов, обычный текст без URL и учётных данных.',remarkHint:'Необязательно, до 500 символов, без переносов строк, URL и учётных данных.',invalidText:'Проверьте ограничения названия и примечания.',save:'Сохранить ссылку',cancel:'Отмена',close:'Закрыть',
  deleteTitle:'Подтверждение удаления шаблона',deleteScope:'Удаляется только эта сохранённая ссылка из локального каталога. Существующие окна, данные браузера и установленные ядра не меняются.',deleteID:'ID шаблона',deleteRevision:'Ревизия',deleteConsent:'Подтверждаю удаление только этого сохранённого шаблона.',deleteSubmit:'Удалить этот шаблон',deleting:'Удаление и проверка каталога…',
  deleteResult:'Удаление шаблона проверено. Существующие окна и установленные ядра не изменены.',deleteChanged:'Выбранный шаблон изменился или не прошёл проверку. Удаление не запрашивалось. Проверьте свежий каталог.',deleteConflict:'Шаблон изменён в другом месте. Это удаление не выполнено; проверьте свежий каталог.',deleteDurability:'Шаблон отсутствует в каталоге, но сохранность записи на диске не подтверждена. Проверьте каталог, не повторяйте удаление.',deleteUnknown:'Итоговое состояние удаления не подтверждено. Повтора не будет. Проверьте каталог и обновите его вручную перед новой операцией.',
  saving:'Сохранение ссылки…',opening:'Чтение текущей ссылки…',editUnavailable:'Не удалось прочитать текущую ссылку. Изменений нет.',
  savedResult:'Локальная ссылка сохранена. Ничего не применено и не запущено.',conflict:'Ссылка изменена в другом месте. Обновление не применено. Проверьте свежую запись перед редактированием.',
  durability:'Ссылка опубликована, но сохранность на диске не подтверждена. Проверьте каталог, не повторяйте предыдущую операцию.',
  unknown:'Результат изменения неизвестен. Повторной попытки не будет. Проверьте свежие записи, затем обновите список вручную перед новым редактированием.',
  reconciled:'Каталог обновлён. Предыдущее изменение не повторялось; новое изменение требует отдельного решения.',blocked:'Проверьте предыдущий результат и обновите список вручную перед изменением.',updated:'Обновлено',notChecked:'Не проверено',noChanges:'Нет изменений для сохранения',verifyAgain:'Обновить проверенный каталог ядер'
};
export function templateLabels(locale:string):Labels{const l=locale.toLowerCase();return l.startsWith('zh')?zh:l.startsWith('ru')?ru:en;}
export function templateLocale(locale:string):string{return locale.toLowerCase().startsWith('zh')?'zh-CN':locale.toLowerCase().startsWith('ru')?'ru-RU':'en-US';}
