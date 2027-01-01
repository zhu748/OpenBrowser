const zh={
  newProfile:'创建窗口',rename:'编辑名称 / 项目',renameGroup:'编辑项目名称',name:'名称',save:'保存',cancel:'取消',
  localOnly:'仅操作迁移预览中的本地数据，不影响旧版活动窗口及配置。',generation:'已校验内核版本',chooseGeneration:'请选择已校验内核',
  fetching:'正在校验已安装内核…',noGeneration:'未找到可用的已校验版本。请先在内核管理安装并校验。',
  inventoryError:'无法读取已安装内核。',retry:'重新读取',invalidName:'请输入有效名称（不超过 100 个字符且不含控制字符）。',
  saving:'正在保存…',saved:'已保存并刷新预览列表。',uncertain:'记录已发布，但磁盘持久性未确认。已请求刷新预览列表；请勿直接重试。',
  stale:'记录已被其他操作修改。已请求刷新，请重新打开编辑器核对后再修改。',
  failed:'无法确认保存结果。已请求刷新，请先核对当前列表，再决定是否重试。',
  creationUnavailable:'当前无法创建预览窗口。请先读取本地列表，并确保内核和创建服务可用。',draft:'迁移预览草稿',templateDraft:'仅复制已校验的内核系列、版本和 SHA-256。名称与项目由你选择。不复制模板备注、标签、浏览器设置或历史。保存才创建环境，不会启动浏览器。',templateGenerationUnavailable:'模板指定的精确内核当前不可用，不能保存此草稿。',templateStale:'模板已变更或无法确认当前版本。未创建环境，请取消并从模板重新打开草稿。',group:'所属项目',notFound:'项目已不可用'
};
export type MutationLabels=typeof zh;
const en:MutationLabels={
  newProfile:'Create Profile',rename:'Edit name / project',renameGroup:'Edit project name',name:'Name',save:'Save',cancel:'Cancel',
  localOnly:'Changes apply only to local migration-preview data, not old active windows or configuration.',generation:'Verified kernel release',chooseGeneration:'Select a verified kernel',
  fetching:'Verifying installed kernels…',noGeneration:'No verified release. Install and verify a kernel in Kernel Management first.',
  inventoryError:'Could not read installed kernels.',retry:'Read again',invalidName:'Enter a valid name (at most 100 characters, no control characters).',
  saving:'Saving…',saved:'Saved and refreshing the preview list.',uncertain:'The record was published, but disk durability is unconfirmed. Refresh requested; do not retry directly.',
  stale:'The record was changed elsewhere. Refresh requested. Open the editor again to review the current version.',
  failed:'Could not confirm the save result. Refresh requested; review the current list before trying again.',
  creationUnavailable:'Cannot open a profile draft. Read local lists and make sure the kernel and creation services are available.',draft:'Migration preview draft',templateDraft:'Only the verified kernel family, version and SHA-256 are copied. Choose the name and project yourself. Template remarks, tags, browser settings and history are not copied. Saving creates a profile; it does not launch a browser.',templateGenerationUnavailable:'The exact kernel for this template is unavailable. This draft cannot be saved.',templateStale:'The template changed or its current version could not be confirmed. No profile was created. Cancel and open a new draft from the template.',group:'Project',notFound:'Project unavailable'
};
const ru:MutationLabels={
  newProfile:'Создать окно',rename:'Изменить имя / проект',renameGroup:'Изменить имя проекта',name:'Имя',save:'Сохранить',cancel:'Отмена',
  localOnly:'Изменения касаются только локальных данных предпросмотра миграции, а не прежних окон и настроек.',generation:'Проверенная версия ядра',chooseGeneration:'Выберите проверенное ядро',
  fetching:'Проверка установленных ядер…',noGeneration:'Нет проверенных версий. Сначала установите и проверьте ядро.',
  inventoryError:'Не удалось прочитать установленные ядра.',retry:'Повторить чтение',invalidName:'Введите имя (не более 100 символов, без управляющих символов).',
  saving:'Сохранение…',saved:'Сохранено. Обновляется список.',uncertain:'Запись опубликована, но долговечность на диске не подтверждена. Запрошено обновление; не повторяйте сразу.',
  stale:'Запись изменена другим действием. Запрошено обновление. Откройте редактор повторно.',
  failed:'Не удалось подтвердить сохранение. Запрошено обновление, проверьте список перед повтором.',
  creationUnavailable:'Нельзя открыть черновик профиля. Проверьте списки, ядра и службу создания.',draft:'Черновик предпросмотра',templateDraft:'Копируются только проверенное семейство, версия ядра и SHA-256. Имя и проект выберите сами. Примечания, метки, настройки и история не копируются. Сохранение создаёт профиль, но не запускает браузер.',templateGenerationUnavailable:'Точное ядро шаблона недоступно. Черновик нельзя сохранить.',templateStale:'Шаблон изменён или текущая версия не подтверждена. Профиль не создан. Отмените и откройте новый черновик из шаблона.',group:'Проект',notFound:'Проект недоступен'
};
export function mutationLabels(locale:string):MutationLabels {const l=locale.toLowerCase().split('-')[0];return l==='en'?en:l==='ru'?ru:zh;}
