const en={
 title:'Check whether current preview metadata can be converted losslessly to SQLite',
 scope:'Checks only the already-open preview metadata in memory: profiles (including archived), groups, retired directory identifiers, import receipts and numbering high-water mark. Does not inspect browser files, cookies, credentials, history, tags or other stores. No database or backup is written, no migration or activation occurs.',
 check:'Check current preview metadata for lossless SQLite conversion',working:'Checking metadata in memory…',verified:'Metadata equivalence verified for this observation only',schema:'Source / candidate schema',
 busy:'Preview metadata is busy. No result was verified. Try manually when operations finish.',
 changed:'The source changed during the check. No result was verified. Run a new check manually.',
 unavailable:'Check unavailable or unsuccessful. Open the normal preview Profiles page first, then return and check again. No result was verified.',
 failed:'Could not verify the compatibility response. No result was verified.',
 unsupported:'This host does not support the read-only compatibility check.',
 counts:{activeProfiles:'Active profiles',archivedProfiles:'Archived profiles',groups:'Groups',retiredDirectories:'Retired directory IDs',groupImportBatches:'Group import batches',groupImportRows:'Group import receipt rows',profileImports:'Profile import receipts'},
};
const zh:typeof en={
 title:'检查当前预览元数据能否无损转为 SQLite',
 scope:'仅在内存中检查已打开的预览元数据：环境（含归档）、分组、退役目录标识、导入回执和编号高水位。不检查浏览器文件、Cookie、凭据、历史记录、标签或其他存储。不写数据库或备份，不迁移或启用新存储。',
 check:'检查当前预览元数据能否无损转为 SQLite',working:'正在内存中检查元数据…',verified:'本次观察已核实元数据等价性',schema:'源 / 候选结构版本',
 busy:'预览元数据正忙，本次未核实结果。操作结束后可手动检查。',
 changed:'检查期间来源已变化，本次未核实结果。请手动重新检查。',
 unavailable:'检查不可用或未成功。请先打开普通预览环境页面，再返回检查。本次未核实结果。',
 failed:'无法核实兼容性响应，本次未核实结果。',unsupported:'当前宿主不支持只读兼容性检查。',
 counts:{activeProfiles:'活动环境',archivedProfiles:'归档环境',groups:'分组',retiredDirectories:'退役目录标识',groupImportBatches:'分组导入批次',groupImportRows:'分组导入回执行',profileImports:'环境导入回执'},
};
const ru:typeof en={
 title:'Проверка возможности преобразования текущих метаданных в SQLite без потерь',
 scope:'В памяти проверяются только уже открытые метаданные: профили (включая архивные), группы, идентификаторы выведенных из эксплуатации каталогов, квитанции импорта и верхняя граница нумерации. Файлы браузера, cookie, учётные данные, история, метки и другие хранилища не проверяются. База или резервная копия не записывается, миграция и активация не выполняются.',
 check:'Проверить преобразование метаданных в SQLite без потерь',working:'Проверка метаданных в памяти…',verified:'Эквивалентность метаданных подтверждена только для этого наблюдения',schema:'Схемы источника / кандидата',
 busy:'Метаданные заняты. Результат не подтверждён. Повторите проверку вручную после завершения операций.',
 changed:'Источник изменился во время проверки. Результат не подтверждён. Запустите новую проверку вручную.',
 unavailable:'Проверка недоступна или не удалась. Сначала откройте обычную страницу профилей, затем вернитесь. Результат не подтверждён.',
 failed:'Не удалось подтвердить ответ проверки совместимости. Результат не подтверждён.',
 unsupported:'Эта сборка не поддерживает проверку совместимости без записи.',
 counts:{activeProfiles:'Активные профили',archivedProfiles:'Архивные профили',groups:'Группы',retiredDirectories:'Идентификаторы выведенных каталогов',groupImportBatches:'Пакеты импорта групп',groupImportRows:'Строки квитанций импорта групп',profileImports:'Квитанции импорта профилей'},
};
export const metadataSQLiteLabels=(locale:string)=>locale.startsWith('en')?en:locale.startsWith('ru')?ru:zh;
