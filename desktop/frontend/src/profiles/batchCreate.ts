export type BatchCreateLabels={title:string;scope:string;prefix:string;count:string;kernel:string;chooseKernel:string;noKernel:string;loadFailed:string;group:string;proxy:string;proxyDirect:string;extensions:string;openBlankPage:string;create:string;cancel:string;working:string;invalid:string;failed:string;durability:string;created:(n:number)=>string;partial:(created:number,failed:number)=>string;nameHint:string};

const zh:BatchCreateLabels={title:'批量创建环境',scope:'一次创建 1–100 个环境，共用所选内核版本、分组、代理和扩展；每个环境各自生成并固定一套独立的身份配置。',prefix:'名称前缀',count:'数量',kernel:'内核版本',chooseKernel:'选择已安装并校验的版本',noKernel:'没有已校验的内核版本。',loadFailed:'无法读取已安装内核列表，请刷新后重试。',group:'分组',proxy:'代理',proxyDirect:'直连（不使用代理）',extensions:'扩展（仅 Chromium）',openBlankPage:'启动时打开空白页（about:blank）',create:'创建',cancel:'取消',working:'处理中…',invalid:'请检查前缀（不超过 80 个字符）、数量（1–100）和内核版本。',failed:'批量创建未完成；已创建的环境会保留，请刷新后查看。',durability:'已写入环境，但磁盘持久化尚未确认；请刷新列表核对，不要重复提交。',created:n=>`已创建 ${n} 个环境`,partial:(c,f)=>`已创建 ${c} 个，${f} 个未创建`,nameHint:'环境名称为“前缀-序号”，例如 前缀-1、前缀-2。'};
const en:BatchCreateLabels={title:'Batch create profiles',scope:'Create 1–100 profiles at once sharing one kernel release, group, proxy and extensions; each profile gets its own generated, persisted identity.',prefix:'Name prefix',count:'Count',kernel:'Kernel release',chooseKernel:'Choose an installed, verified release',noKernel:'No verified kernel release.',loadFailed:'Could not read installed kernel releases; refresh and try again.',group:'Group',proxy:'Proxy',proxyDirect:'Direct (no proxy)',extensions:'Extensions (Chromium only)',openBlankPage:'Open a blank page (about:blank) at launch',create:'Create',cancel:'Cancel',working:'Working…',invalid:'Check the prefix (up to 80 characters), the count (1–100) and the kernel release.',failed:'The batch did not finish; profiles already created remain. Refresh to see them.',durability:'Profiles were written, but disk durability is unconfirmed. Refresh to verify; do not resubmit.',created:n=>`${n} profiles created`,partial:(c,f)=>`${c} created, ${f} not created`,nameHint:'Profiles are named prefix-number, for example prefix-1, prefix-2.'};
const ru:BatchCreateLabels={title:'Пакетное создание профилей',scope:'Создать 1–100 профилей с одной версией ядра, группой, прокси и расширениями; каждый профиль получает собственный сохранённый идентификатор.',prefix:'Префикс имени',count:'Количество',kernel:'Версия ядра',chooseKernel:'Выберите установленную проверенную версию',noKernel:'Нет проверенной версии ядра.',loadFailed:'Не удалось прочитать список установленных ядер; обновите и повторите.',group:'Группа',proxy:'Прокси',proxyDirect:'Напрямую (без прокси)',extensions:'Расширения (только Chromium)',openBlankPage:'Открывать пустую страницу (about:blank) при запуске',create:'Создать',cancel:'Отмена',working:'Обработка…',invalid:'Проверьте префикс (до 80 символов), количество (1–100) и версию ядра.',failed:'Пакет не завершён; уже созданные профили сохранены. Обновите список.',durability:'Профили записаны, но сохранность на диске не подтверждена. Обновите список и не отправляйте повторно.',created:n=>`Создано профилей: ${n}`,partial:(c,f)=>`Создано: ${c}, не создано: ${f}`,nameHint:'Профили называются префикс-номер, например префикс-1, префикс-2.'};

export function batchCreateLabels(locale:string):BatchCreateLabels{
  const lang=(locale||'').toLowerCase();
  if(lang.startsWith('zh'))return zh;
  if(lang.startsWith('ru'))return ru;
  return en;
}

export type BatchCreateBinding={
  CreatePreviewProfilesBatch?:(req:unknown)=>Promise<unknown>;
  ListPreviewProxies?:()=>Promise<unknown>;
  ListPreviewExtensions?:()=>Promise<unknown>;
};

export type BatchCreateResult={created:number;notCreated:number;durabilityUncertain:boolean};

export function canBatchCreate(binding:BatchCreateBinding|undefined):boolean{
  return typeof binding?.CreatePreviewProfilesBatch==='function';
}

export function parseBatchResult(raw:unknown):BatchCreateResult|null{
  if(raw===null||typeof raw!=='object')return null;
  const r=raw as {created?:unknown;notCreated?:unknown;durabilityUncertain?:unknown};
  if(!Array.isArray(r.created)||r.created.length>100||typeof r.notCreated!=='number'||!Number.isSafeInteger(r.notCreated)||r.notCreated<0)return null;
  return {created:r.created.length,notCreated:r.notCreated,durabilityUncertain:r.durabilityUncertain===true};
}
