const zh={
  title:'代理 IP',add:'添加',edit:'编辑',filter:'筛选',all:'所有协议',search:'搜索',refresh:'刷新列表',testAll:'测试全部代理 IP',columns:'列设置',
  outbound:'出口 IP',info:'代理 IP 信息',notes:'备注',related:'已关联窗口',purpose:'IP 用途',channel:'IP 查询渠道',source:'来源',actions:'操作',
  noProxy:'暂无代理 IP',emptyDescription:'添加代理 IP 后可以与窗口绑定。',illustration:'示意',noMatch:'暂无查询结果',
  total:'总计',totalUnit:'个',jumpToPage:'跳转页数至',perPage:'条/页',page:'页码',prev:'上一页',next:'下一页',unavailable:'尚未迁移',local:'本地预览',notObserved:'—',authenticated:'已保存认证信息',unauthenticated:'未保存认证信息',
  loading:'正在读取代理列表…',hostUnavailable:'本地代理列表服务不可用。',readError:'无法读取代理列表；请刷新。',readStale:'刷新失败，仍显示上次读取的本地列表。',
  saved:'代理元数据已保存，正在刷新列表。',conflict:'记录已在其他操作中更改。已请求刷新，请重新打开编辑器核对。',durability:'记录已发布，但磁盘持久性未确认。已请求刷新，不要直接重试。',uncertain:'无法确认保存结果。已请求刷新，请核对当前列表后再考虑修改。',
  addTitle:'添加代理 IP',editTitle:'编辑代理 IP',single:'单个添加',batch:'批量添加',recognition:'智能识别',type:'代理 IP 类型',hostname:'主机名',name:'名称',
  protocol:'协议',host:'代理 IP 主机',port:'代理 IP 端口',username:'代理 IP 用户名',password:'代理 IP 密码',refreshURL:'刷新 URL',detect:'代理 IP 检测',test:'测试代理 IP',
  save:'保存',saving:'正在保存…',back:'返回列表',scope:'迁移预览仅保存基础元数据（不填写账号、密码或代理 URL）；连通性检测仅在手动点击时发起。',
  checkHelp:'通过该代理访问一个公开的连通性检测地址；只有点击时才会发起网络请求。',checking:'检测中…',checkOK:(c:number,l:number)=>`可达 · HTTP ${c} · ${l} ms`,checkFail:(e:string)=>`不可达${e?' · '+e:''}`,
  authNotice:'此记录已有认证信息。由于预览不处理凭据，仅可编辑名称和备注，端点字段已锁定。',invalid:'请输入有效名称、单独主机名/IP 地址、1–65535 的整数端口及可选备注（不含 URL 或控制字符）。'
};
export type Labels=typeof zh;
const en:Labels={
  checkHelp:'Reaches a public connectivity endpoint through this proxy; a network request is made only when you click.',checking:'Checking…',checkOK:(c:number,l:number)=>`Reachable · HTTP ${c} · ${l} ms`,checkFail:(e:string)=>`Unreachable${e?' · '+e:''}`,
  title:'Proxies',add:'Add',edit:'Edit',filter:'Filter',all:'All protocols',search:'Search',refresh:'Refresh list',testAll:'Test all',columns:'Column settings',
  outbound:'Outbound IP',info:'Proxy Info',notes:'Notes',related:'Related Profiles',purpose:'IP purpose',channel:'IP Query Channel',source:'Source',actions:'Actions',
  noProxy:'No Proxy',emptyDescription:'Add proxies to bind them to browser profiles.',illustration:'Illustration',noMatch:'No matching results',
  total:'Total',totalUnit:'',jumpToPage:'Jump to page',perPage:'/page',page:'Page',prev:'Previous',next:'Next',unavailable:'Not migrated yet',local:'Local preview',notObserved:'—',authenticated:'Credentials stored',unauthenticated:'No credentials stored',
  loading:'Reading proxy list…',hostUnavailable:'Local proxy list service unavailable.',readError:'Could not read proxy list; refresh.',readStale:'Refresh failed. Showing the last local list.',
  saved:'Proxy metadata saved; refreshing list.',conflict:'Record changed elsewhere. Refresh requested; reopen the editor to review.',durability:'Record published, but disk durability is unconfirmed. Refresh requested; do not retry directly.',uncertain:'Could not confirm save outcome. Refresh requested; review the current list before another change.',
  addTitle:'Add Proxy',editTitle:'Edit Proxy',single:'Add One',batch:'Batch Add',recognition:'Intelligent Recognition',type:'Proxy type',hostname:'Hostname',name:'Name',
  protocol:'Protocol',host:'Proxy host',port:'Proxy port',username:'Proxy Username',password:'Proxy Password',refreshURL:'Refresh URL',detect:'IP Detection',test:'Test Proxy',
  save:'Save',saving:'Saving…',back:'Back to list',scope:'Migration preview stores basic metadata only (no usernames, passwords or proxy URLs); connectivity checks run only when clicked.',
  authNotice:'This record has stored credentials. The preview does not handle credentials; only name and notes may be edited. Endpoint fields are locked.',invalid:'Enter a valid name, a separate hostname/IP address, an integer port 1–65535, and optional notes without URLs or control characters.'
};
const ru:Labels={
  checkHelp:'Обращается к публичному адресу проверки связи через этот прокси; запрос выполняется только по нажатию.',checking:'Проверка…',checkOK:(c:number,l:number)=>`Доступен · HTTP ${c} · ${l} мс`,checkFail:(e:string)=>`Недоступен${e?' · '+e:''}`,
  title:'Ресурсы прокси',add:'Добавить',edit:'Изменить',filter:'Фильтр',all:'Все протоколы',search:'Поиск',refresh:'Обновить список',testAll:'Тестировать все',columns:'Столбцы',
  outbound:'IP выхода',info:'Информация о прокси',notes:'Заметки',related:'Связанные профили',purpose:'Назначение IP',channel:'Канал запроса IP',source:'Источник',actions:'Действия',
  noProxy:'Нет прокси',emptyDescription:'Добавьте прокси, чтобы привязать их к профилям браузера.',illustration:'Иллюстрация',noMatch:'Нет результатов',
  total:'Всего',totalUnit:'',jumpToPage:'Перейти к странице',perPage:'/стр.',page:'Страница',prev:'Назад',next:'Далее',unavailable:'Пока недоступно',local:'Локальный предпросмотр',notObserved:'—',authenticated:'Учётные данные сохранены',unauthenticated:'Учётных данных нет',
  loading:'Чтение списка прокси…',hostUnavailable:'Служба локального списка недоступна.',readError:'Не удалось прочитать список; обновите.',readStale:'Обновление не удалось; показан последний список.',
  saved:'Метаданные прокси сохранены; обновление списка.',conflict:'Запись изменена другим действием. Запрошено обновление; откройте редактор снова.',durability:'Запись опубликована, но долговечность записи не подтверждена. Запрошено обновление; не повторяйте сразу.',uncertain:'Результат сохранения не подтверждён. Проверьте обновлённый список перед новой правкой.',
  addTitle:'Добавить прокси',editTitle:'Изменить прокси',single:'Добавить отдельно',batch:'Добавить массово',recognition:'Умное распознавание',type:'Тип прокси',hostname:'Имя хоста',name:'Имя',
  protocol:'Протокол',host:'Хост прокси',port:'Порт прокси',username:'Имя пользователя прокси',password:'Пароль прокси',refreshURL:'Обновить URL',detect:'Проверка IP',test:'Тестировать прокси',
  save:'Сохранить',saving:'Сохранение…',back:'К списку',scope:'Предпросмотр хранит только базовые метаданные (без логинов, паролей и URL прокси); проверка связи запускается только вручную.',
  authNotice:'В записи есть учётные данные. Предпросмотр не работает с ними: доступны только имя и заметки. Адрес и порт заблокированы.',invalid:'Введите допустимое имя, отдельный хост/IP, целый порт от 1 до 65535 и необязательные заметки без URL и управляющих символов.'
};
export function proxyLabels(locale:string):Labels {const l=locale.toLowerCase().split('-')[0];return l==='en'?en:l==='ru'?ru:zh;}
