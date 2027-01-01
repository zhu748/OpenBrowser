const en={
  edit:'Edit tags',label:'Tags (one per line)',scope:'Use one tag per line. Save an empty list to remove all tags from this profile. Only local preview labels change.',
  invalid:'Use at most 16 unique tags, up to 48 characters and 96 UTF-8 bytes each. Remove blank lines and surrounding spaces.',
  cancel:'Cancel',save:'Save tags',saving:'Saving tags and checking the stored labels…',saved:'The saved tags were verified.',
  conflict:'These tags changed elsewhere. Review the latest labels before editing again.',unconfirmed:'Could not verify the final tags. Refresh before editing again; nothing was retried.',
  durability:'The new tags can be read, but disk durability was not confirmed.',unavailable:'Local tags and saved start times could not be verified.',
  history:'Last successful start recorded by this preview; not the original application’s history.',empty:'No saved tags',
};
const zh:typeof en={edit:'编辑标签',label:'标签（每行一个）',scope:'每行一个标签。保存空列表会移除该窗口的全部标签，只改变本地预览标签。',invalid:'最多 16 个不重复标签；每个不超过 48 个字符、96 个 UTF-8 字节。请移除空行、首尾空格及控制字符。',cancel:'取消',save:'保存标签',saving:'正在保存标签并核对已存记录…',saved:'已核实保存的标签。',conflict:'这组标签已发生变化。请核对最新标签后再编辑。',unconfirmed:'无法确认最终标签，未自动重试。请刷新后再编辑。',durability:'已可读到新标签，但不能确认已持久写入。',unavailable:'无法核实本地标签和已保存的启动时间。',history:'仅显示此预览已记录的成功启动时间，不包含旧版历史。',empty:'没有已保存标签'};
const ru:typeof en={edit:'Изменить метки',label:'Метки (по одной в строке)',scope:'Одна метка в строке. Сохраните пустой список, чтобы удалить все метки этого профиля. Изменяются только локальные метки.',invalid:'Не более 16 уникальных меток, до 48 символов и 96 байт UTF-8 каждая. Уберите пустые строки и пробелы по краям.',cancel:'Отмена',save:'Сохранить метки',saving:'Сохранение и проверка меток…',saved:'Сохранённые метки проверены.',conflict:'Метки уже изменены. Проверьте текущие значения перед новой правкой.',unconfirmed:'Итоговые метки не подтверждены. Автоповтора нет; сначала обновите список.',durability:'Новые метки видны, но запись на диск не подтверждена.',unavailable:'Не удалось проверить локальные метки и время запусков.',history:'Последний успешный запуск, записанный этой сборкой; без истории старого приложения.',empty:'Сохранённых меток нет'};
export type TagLabels=typeof en;
export const tagLabels=(locale:string)=>locale.startsWith('en')?en:locale.startsWith('ru')?ru:zh;
