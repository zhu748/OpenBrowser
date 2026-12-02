import { c as equalsOrDefault, f as setFieldVisibility } from './utils-BIWenCnY.js';
import { reactive } from './workbench-vue.js';

function toggleOptions() {
  return [
    { label: $t('开启'), value: true },
    { label: $t('关闭'), value: false },
  ];
}

function followSoftwareOptions() {
  return [
    { label: $t('开启'), value: 1 },
    { label: $t('关闭'), value: 0 },
    { label: $t('跟随软件设置'), value: 2 },
  ];
}

function createProfilePreferenceFields(profile, { firefox, labels }) {
  const toggle = (name, label, defaultValue = false, extra) => ({
    type: 'selectButton',
    name,
    label,
    value: profile[name] ?? defaultValue,
    options: toggleOptions(),
    ...extra,
  });
  const fields = reactive([
    toggle('openBookmarks', $t('自定义书签')),
    toggle('syncBookmark', $t('同步书签')),
    toggle('syncHistory', $t('同步历史记录')),
    toggle('syncTab', $t('同步标签页'), true),
    toggle('syncCookie', $t('同步Cookie'), true),
    toggle('syncExtensions', labels.syncExtensionApps, false, { visible: !firefox }),
    toggle('syncPassword', $t('同步已保存的用户名密码'), true),
    toggle('syncIndexedDb', $t('同步IndexedDB')),
    toggle('syncLocalStorage', $t('同步Local Storage'), true),
    {
      type: 'selectButton',
      label: $t('同步Session Storage'),
      name: 'syncSessionStorage',
      value: profile.syncSessionStorage ?? false,
      options: toggleOptions(),
      change(field) {
        setFieldVisibility(fields, 'sessionStorages', field.value === true);
      },
    },
    {
      type: 'textarea',
      label: ' ',
      name: 'sessionStorages',
      placeholder: $t(
        `域名和键筛选示例
{example}`,
        {
          example: `[
	{"domain": "www.example1.com", "key": ["key1", "key2"]},
	{"domain": "www.example2.com", "key": ["key1", "key2"]}
]`,
        },
      ),
      value: typeof profile?.sessionStorages === 'string' ? profile.sessionStorages
        : profile?.sessionStorages == null ? '' : JSON.stringify(profile.sessionStorages, null, 2),
      rows: 5,
      // Keep invalid/nonempty input distinct from an unrestricted blank.
      formatValue: (field) => String(field.value ?? '').trim(),
      help: $t('磁盘备份无法恢复标签页的 Session Storage。开启后会跳过这一项，并把备份标记为不完整。'),
      visible: equalsOrDefault(profile.syncSessionStorage, true, false),
    },
    toggle('clearCacheFile', $t('启动浏览器前删除缓存文件')),
    toggle('clearCookie', $t('启动浏览器前删除Cookie')),
    toggle('clearLocalStorage', $t('启动浏览器前删除Local Storage')),
    toggle('randomFingerprint', $t('启动浏览器时随机指纹')),
    toggle('forbidSavePassword', $t('弹出保存密码提示'), true),
    toggle('stopOpenNet', $t('网络不通停止打开')),
    toggle('stopOpenIP', $t('IP发生变化停止打开')),
    toggle('stopOpenPosition', $t('IP对应国家/地区发生改变停止打开')),
    {
      type: 'selectButton',
      label: $t('打开工作台'),
      name: 'openWorkbench',
      value: profile.openWorkbench ?? 1,
      options: followSoftwareOptions(),
    },
    {
      type: 'selectButton',
      label: $t('IP 变化提醒'),
      name: 'ipChangeRemind',
      value: profile.ipChangeRemind ?? 2,
      options: followSoftwareOptions(),
    },
    {
      type: 'selectButton',
      label: $t('是否开启谷歌登录'),
      name: 'enableGoogleLogin',
      value: profile.enableGoogleLogin ?? 2,
      visible: !firefox,
      options: followSoftwareOptions(),
    },
    {
      type: 'textarea',
      label: $t('网址访问黑名单'),
      name: 'blockDomainList',
      value: profile.blockDomainList,
      placeholder: $t('每行一个 URL，换行以添加多个'),
      tooltip: $t('阻止访问列表中指定的网站或网络服务。'),
    },
    {
      type: 'textarea',
      label: $t('网址访问白名单'),
      name: 'allowDomainList',
      value: profile.allowDomainList,
      placeholder: $t('每行一个 URL，换行以添加多个'),
      tooltip: $t('仅允许访问列表中指定的网站或网络服务。'),
    },
  ]);
  return fields;
}

function defaultProfileSettings() {
  return {
    openMult: true,
    clearHistory: false,
    allowRunApplication: true,
    ignoreHttpsError: false,
    webGLMeta: true,
    enablePlugin: false,
    enablePluginList: [],
    mediaDevice: false,
    disableSsl: false,
    disableSslList: [],
    isPositionBaseIp: true,
    webGpu: 'webgl',
    deviceInfo: true,
    deviceNameSwitch: true,
    macInfo: true,
    syncExtensions: false,
    enableGoogleLogin: 2,
  };
}

export { createProfilePreferenceFields, defaultProfileSettings, toggleOptions };
