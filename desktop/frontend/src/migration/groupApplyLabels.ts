const en={
  planReady:'Read-only review plan returned',checksum:'These checksums identify the snapshot and plan, not an authorization to import. Profiles still require separate review and a verified kernel mapping.',
  preview:'Snapshot review is read-only. Adding group names to the preview is a separate, optional step.',only:'The plan itself cannot be applied. Only a separately verified list of group names can be added here.',
  discarded:'Review cancelled. No import was requested.',
  title:'Import reviewed group names',scope:'Only the listed group names will be added to this preview. Profiles, credentials, browser data and the original application are not changed. Older preview builds may not read the import receipt; keep a separate backup for downgrade.',
  choose:'Choose a staged group manifest',review:'Groups to review',code:'Manifest SHA-256',consent:'I have reviewed the names and want to add these groups to the preview.',
  apply:'Add reviewed groups',cancel:'Discard review',working:'Checking the selected metadata…',writing:'Applying the reviewed group names and checking the saved list…',
  failed:'Could not verify the chosen stage against this snapshot. Nothing was submitted for import.',
  uncertain:'Could not confirm the final group state. Do not retry automatically. Check the groups before making a new review.',
  durability:'The group state is visible, but disk durability is unconfirmed. Check the groups before taking any further action.',
  added:'New groups verified',old:'This manifest was already applied. No groups were added or restored.',modified:'Modified since first apply',missing:'No longer present',unchanged:'Unchanged',
};
const zh:typeof en={
  planReady:'已生成只读审核计划',checksum:'校验值用于标识本次快照和计划，不是导入授权。环境配置仍需单独审核并映射已验证的内核。',
  preview:'快照预检为只读。是否将分组名称加入预览，需要另行核对并确认。',only:'计划本身不能应用。这里只能另选并核实分组暂存清单，再添加分组名称。',
  discarded:'已取消审核，未请求导入。',
  title:'导入已审核的分组名称',scope:'只在此预览中添加所列分组名称，不修改环境、凭据、浏览器数据或旧版应用。较早的预览版可能不能读取导入回执，如需降级请先另存备份。',
  choose:'选择分组暂存清单',review:'待审核分组',code:'清单 SHA-256',consent:'我已核对名称，确认将这些分组添加到预览。',
  apply:'添加已审核的分组',cancel:'放弃本次审核',working:'正在核对所选清单…',writing:'正在应用分组名称并复读已保存的分组…',
  failed:'未能用此快照验证所选清单，未提交导入。',uncertain:'未能确认分组的最终状态。不会自动重试；请先检查分组，再重新审核。',
  durability:'已能读到分组状态，但无法确认写入持久性。请先检查分组，再进行其他操作。',
  added:'已核实新增分组',old:'此前已应用此清单，未新增或恢复分组。',modified:'之后已修改',missing:'已不存在',unchanged:'未变化',
};
const ru:typeof en={
  planReady:'Подготовлен план для чтения',checksum:'Контрольные суммы идентифицируют снимок и план, но не разрешают импорт. Для профилей нужна отдельная проверка и сопоставление с проверенным ядром.',
  preview:'Проверка снимка ничего не меняет. Добавление названий групп в эту сборку — отдельный необязательный шаг.',only:'Сам план нельзя применить. Добавить можно только названия из отдельно проверенного списка групп.',
  discarded:'Проверка отменена; импорт не запрашивался.',
  title:'Импорт проверенных названий групп',scope:'В эту сборку будут добавлены только названия из списка. Профили, учётные данные и исходное приложение не изменятся. Для возврата к старой предварительной сборке заранее сохраните отдельную резервную копию.',
  choose:'Выбрать подготовленный список групп',review:'Группы для проверки',code:'SHA-256 списка',consent:'Названия проверены; добавить эти группы в предварительную сборку.',
  apply:'Добавить проверенные группы',cancel:'Отменить проверку',working:'Проверка выбранных данных…',writing:'Добавление и проверка сохранённых групп…',
  failed:'Не удалось сопоставить список со снимком. Импорт не запрашивался.',uncertain:'Результат не подтверждён. Автоповтора нет. Проверьте группы перед новой попыткой.',
  durability:'Группы видны, но сохранность записи на диске не подтверждена. Сначала проверьте группы.',
  added:'Проверено новых групп',old:'Список уже применялся. Группы не добавлены и не восстановлены.',modified:'Изменены после импорта',missing:'Отсутствуют',unchanged:'Без изменений',
};
export const groupApplyLabels=(locale:string)=>locale.startsWith('en')?en:locale.startsWith('ru')?ru:zh;
