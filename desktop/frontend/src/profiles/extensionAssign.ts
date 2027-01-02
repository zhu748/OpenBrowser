export type ExtensionAssignLabels={title:string;scope:string;empty:string;none:string;save:string;cancel:string;close:string;working:string;failed:string;notFound:string;unsupported:string;assigned:(n:number)=>string;loaded:(n:number)=>string;loadFailed:string;chromiumOnly:string};

const zh:ExtensionAssignLabels={title:'扩展',scope:'选择该环境启动时要加载的扩展包。扩展由内核的本地自动化接口在启动后加载，不会写入环境目录以外的位置。',empty:'扩展库中没有已导入的扩展。',none:'不加载任何扩展',save:'保存',cancel:'取消',close:'关闭',working:'处理中…',failed:'扩展分配未能保存；请刷新后重试。',notFound:'所选扩展已不存在，请刷新列表。',unsupported:'该内核不支持加载扩展。',assigned:n=>`已分配 ${n} 个扩展`,loaded:n=>`已加载 ${n} 个扩展`,loadFailed:'部分扩展未能加载',chromiumOnly:'仅 Chromium 内核支持加载扩展'};
const en:ExtensionAssignLabels={title:'Extensions',scope:'Choose the packages this profile loads at launch. The kernel loads them through its local automation endpoint after it starts.',empty:'The extension library has no imported packages.',none:'Load no extensions',save:'Save',cancel:'Cancel',close:'Close',working:'Working…',failed:'The assignment could not be saved; refresh and try again.',notFound:'A selected package no longer exists; refresh the list.',unsupported:'This kernel cannot load extensions.',assigned:n=>`${n} extensions assigned`,loaded:n=>`${n} extensions loaded`,loadFailed:'Some extensions failed to load',chromiumOnly:'Only Chromium kernels load extensions'};
const ru:ExtensionAssignLabels={title:'Расширения',scope:'Выберите пакеты, которые профиль загружает при запуске. Ядро загружает их через локальный интерфейс автоматизации после запуска.',empty:'В библиотеке нет импортированных расширений.',none:'Не загружать расширения',save:'Сохранить',cancel:'Отмена',close:'Закрыть',working:'Обработка…',failed:'Не удалось сохранить назначение; обновите и повторите.',notFound:'Выбранный пакет больше не существует; обновите список.',unsupported:'Это ядро не может загружать расширения.',assigned:n=>`Назначено расширений: ${n}`,loaded:n=>`Загружено расширений: ${n}`,loadFailed:'Некоторые расширения не загрузились',chromiumOnly:'Только ядра Chromium загружают расширения'};

export function extensionAssignLabels(locale:string):ExtensionAssignLabels{
  const lang=(locale||'').toLowerCase();
  if(lang.startsWith('zh'))return zh;
  if(lang.startsWith('ru'))return ru;
  return en;
}

export type ExtensionAssignBinding={
  ListPreviewExtensions?:()=>Promise<unknown>;
  SetPreviewProfileExtensions?:(id:string,expectedRevision:number,extensionIDs:string[])=>Promise<unknown>;
};

export function extensionsCapable(binding:ExtensionAssignBinding|undefined):boolean{
  return typeof binding?.ListPreviewExtensions==='function'&&typeof binding.SetPreviewProfileExtensions==='function';
}

const digest=/^[0-9a-f]{64}$/;

export function decodeExtensionIDs(x:unknown):string[]|null{
  if(!Array.isArray(x))return null;
  const seen=new Set<string>();
  for(const v of x){if(typeof v!=='string'||!digest.test(v)||seen.has(v))return null;seen.add(v);}
  return x as string[];
}

export function classifyExtensionAssignError(err:unknown,labels:ExtensionAssignLabels):string{
  const message=err instanceof Error?err.message:typeof err==='string'?err:'';
  if(message.includes('extension package not found'))return labels.notFound;
  if(message.includes('extensions cannot be loaded for this kernel family'))return labels.unsupported;
  return labels.failed;
}
