import {strings, type Strings} from './strings';
const text={
  en:{size:'Verified extracted files',available:'A newer stable kernel is available:',installed:'Stable kernel already installed:',notNewer:'No higher stable version in these results.',conflict:'The official file differs from the installed generation with this tag:',noStable:'No stable update in these results.',indeterminate:'The available releases and installed versions cannot be compared reliably.',select:'Select update'},
  zh:{size:'已校验的解压文件',available:'可手动更新到较新的正式版：',installed:'已安装此正式版：',notNewer:'这批发行版本中没有更高的正式版。',conflict:'此标签的官方文件与已安装版本不同：',noStable:'这批发行版本中没有正式版更新。',indeterminate:'当前发行版与已安装版本无法可靠比较。',select:'选择更新版本'},
  ru:{size:'Проверенные распакованные файлы',available:'Доступно новое стабильное ядро:',installed:'Стабильное ядро уже установлено:',notNewer:'Среди найденных выпусков нет более высокой стабильной версии.',conflict:'Файл выпуска отличается от установленного с тем же тегом:',noStable:'В списке нет стабильного выпуска для обновления.',indeterminate:'Не удалось надежно сравнить выпуски с установленными версиями.',select:'Выбрать обновление'},
};
export const kernelUpdateStrings=(s:Strings)=>s===strings('en')[1]?text.en:s===strings('ru')[1]?text.ru:text.zh;
