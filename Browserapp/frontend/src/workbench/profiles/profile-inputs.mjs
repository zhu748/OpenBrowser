import {
  restoreFingerprintDraft,
  refreshFingerprintDraft,
  invalidateFingerprintDraft,
  markFingerprintFieldExplicit,
} from './workbench-fingerprint-draft.js';
import {
  a as findField,
  br as detectDesktopOs,
  c as equalsOrDefault,
  d as applyFields,
  en as uaMode,
  f as setFieldVisibility,
  h as api,
  i as findFields,
  l as setFieldProperty,
  ln as loadOsRestrictions,
  m as loadProfileSettings,
  mt as useWorkspaceState,
  qt as browserEngine,
  o as readFields,
  ti as supportsFirefox,
  tn as workspaceType,
  v as useUser,
  xr as isEmpty,
} from './utils-BIWenCnY.js';
import { reactive } from './workbench-vue.js';
import {
  createBrowserVersionLoader, createPlatformOptions, defaultKernelOption, getOsVersions, getSelectedEngine,
  isFirefox, isMobileSystem, latestConcreteKernel, majorVersion, readKernelSelection, savedKernelOption,
  showMobileProfileFields, updateOsVersions,
} from './workbench-profile-platform.js';
import {
  o as formatCookies,
  r as parseCookies,
  s as validateCookies,
} from './cookie-CqdL0VrU.js';
import { ut as numberSchema } from './types-Cxql15JH.js';
import { t as getProxyLabels } from './proxy-shop-labels-nJaBS4W_.js';
import { t as getProfileLabels } from './useProfileEntityLabels-BfqbVpel.js';
import { t as readAccountProxyDraft } from './account-2bDq0W_G.js';
import {
  readProxyProperties,
  serializeProxyRows,
  toProxyFields,
} from './workbench-profile-proxy-inputs.js';

import {
  createProfilePreferenceFields,
  defaultProfileSettings,
  toggleOptions,
} from './workbench-profile-preference-fields.js';

const user = useUser();
const webGlFields = ['webGLManufacturer', 'webGLRender'];
const shuffleIcon = 'base/rx_ic_shuffle';
const previewFieldNames = [
  'os', 'osVersion', 'coreType', 'coreVersion', 'userAgent', 'fontType',
  'canvas', 'webGL', 'webGLInfo', 'webGLManufacturer', 'webGLRender', 'webGpu', 'audioContext', 'speechVoices', 'clientRects',
  'macInfo', 'macAddr', 'hardwareConcurrent', 'deviceMemory', 'deviceInfo', 'deviceNameSwitch', 'deviceName',
  'position', 'isPositionBaseIp', 'latitude', 'longitude', 'precisionPos',
  'resolutionType', 'resolution',
];

function readPreviewInputs(fields) {
  return readFields(findFields(fields, previewFieldNames), {}, { validate: false });
}

function updateAutomaticHardware(fields, row) {
  for (const field of findFields(fields, ['hardwareConcurrent', 'deviceMemory'])) {
    const automatic = field.options.find(option => option.value === '');
    if (automatic) automatic.label = automaticHardwareLabel(row._fingerprintDraft.generatedHardware?.[field.name]);
  }
}

function getPlatformUrls(fields) {
  return (findField(fields, 'windowPlatformList')?.value ?? [])
    .map(account => account.platformUrl)
    .filter(Boolean);
}

async function requestFingerprintPreview(payload) {
  const result = await api.window.userGetUaWebglV2List(payload);
  if (result.code !== 0) throw Error(result.msg);
  return result.data;
}

async function refreshUserAgent(fields, { uaOnly = false, randomizeUaVersion = false } = {}) {
  const results = await refreshFingerprintDraft(fields, {
    read: readPreviewInputs,
    apply: uaOnly ? (groups, { userAgent }) => applyFields(groups, { userAgent }) : applyFields,
    find: findField,
    keepSeed: uaOnly,
    randomizeUaVersion,
    updateHardware: row => updateAutomaticHardware(fields, row),
    request: requestFingerprintPreview,
  });
  return results.length > 0;
}

async function fetchBrowserVersions(query) {
  const { data } = await api.window.userGetBrowserVersionInfoList(query);
  return data.map(({ browserVersion }) => ({
    label: `Chrome ${browserVersion}`,
    value: browserVersion,
  }));
}

function refreshProfileFingerprint(fields, { count = 1, preview = true, preserve, randomizeUaVersion = false } = {}) {
  return refreshFingerprintDraft(fields, {
    read: readPreviewInputs,
    apply: applyFields,
    find: findField,
    count,
    preview,
    preserve,
    randomizeUaVersion,
    updateHardware: row => updateAutomaticHardware(fields, row),
    request: payload => globalThis.electronAPI.send('util:genRandomFingerprint', payload, payload.count),
  });
}

function getResolutionOptions(os, settings) {
  const isMobile = isMobileSystem(os);
  const options = isMobile ? settings.mobileResolution : settings.resolution;
  return {
    isMobile,
    options,
    defaultValue: isMobile ? options[0] : options.find(option => option.value === '1280 x 720'),
  };
}

function selectSavedResolution(options, width, height, fallback) {
  const w = Number(width), h = Number(height);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0)
    return { options, value: fallback };
  const dimensions = `${w} x ${h}`;
  const existing = options.find(option => option.value === dimensions);
  if (existing) return { options, value: existing };
  const value = { label: dimensions, value: dimensions };
  return { options: [...options, value], value };
}

function automaticHardwareLabel(value) {
  return value > 0 ? `${$t('自动')} (${value})` : $t('自动');
}

function hardwareOptions(options, savedValue, effectiveValue) {
  const value = String(savedValue ?? '');
  const values = [{ label: automaticHardwareLabel(value ? undefined : effectiveValue), value: '' },
    ...options.map(option => option.value === '0' ? { ...option, label: $t('跟随系统') } : option)];
  if (value && !values.some(option => option.value === value)) values.push({ label: value, value });
  return values;
}

async function initializeProfileInputs(profile = {}, notify = () => {}, gate) {
  const run = gate?.run ?? (operation => operation());
  const isECommerceWorkspace = useWorkspaceState().currentWorkspace?.workspaceType === workspaceType.ECommerce;
  const labels = getProfileLabels(isECommerceWorkspace);
  const proxyLabels = getProxyLabels(isECommerceWorkspace);
  const [settings, userConfig, searchResponse, kernels] = await run(() =>
    Promise.all([
      loadProfileSettings(),
      user.getUserConfig(),
      api.platform.userGetSearchEnginesList(),
      globalThis.electronAPI.send('app:getCoreList'),
    ]),
  );
  const { osVersion: osVersionRules, 'R-OS': osRules } = await run(() => loadOsRestrictions());
  const { kernelOptionsFor, osOptions } = createPlatformOptions(settings, kernels, osRules, osVersionRules);
  const desktopOs = detectDesktopOs().toLocaleLowerCase();
  const osName = String(profile.os || desktopOs).toLocaleLowerCase();
  const selectedOs = osOptions.find(option => option.value.toLocaleLowerCase() === osName)
    ?? osOptions.find(option => option.value.toLocaleLowerCase() === desktopOs)
    ?? osOptions[0];

  let savedOsVersion = ['macos', 'ios'].includes(profile.os?.toLocaleLowerCase())
      ? majorVersion(profile.osVersion || '')
      : profile.osVersion,
    selectedEngine = profile.coreType ?? browserEngine.Chrome,
    versionOptions = getOsVersions(
      selectedEngine,
      selectedOs?.value,
      selectedOs?._versionOptions ?? [],
    ),
    selectedOsVersion =
      versionOptions.find((e2) => e2.value === savedOsVersion) ??
      versionOptions[0],
    firefoxSupported = supportsFirefox(),
    engineOptions = [
      {
        label: browserEngine.Chrome,
        value: browserEngine.Chrome,
        icon: 'base/rx_ic_chrome',
      },
      {
        label: browserEngine.Firefox,
        value: browserEngine.Firefox,
        icon: 'base/rx_ic_firefox',
      },
    ],
    kernelOptions = kernelOptionsFor(
      selectedEngine,
      selectedOs?.value,
      selectedOsVersion?.value,
    ),
    searchEngines =
      searchResponse.code === 0
        ? (searchResponse.data || []).map((e2) => ({
            label: e2.code,
            value: e2.code,
            image: e2.icon,
          }))
        : [],
    searchEngine = profile.searchEngine ?? userConfig?.searchEngine,
    browserVersions =
      userConfig?.uaModeSwitch === uaMode.close &&
      selectedOs &&
      selectedOsVersion &&
      !isFirefox(selectedEngine)
        ? await run(() =>
            fetchBrowserVersions({
              os: selectedOs.value,
              osVersion: selectedOsVersion.value,
            }),
          )
        : [],
    savedBrowserVersions =
      profile.browserVersion?.split(',').filter(Boolean) ??
      browserVersions.map((e2) => e2.value),
    privateProxyKeys = ['isEncryptProxy', 'proxyEncryptInfo'],
    proxy = readProxyProperties(profile),
    proxyRows = toProxyFields(profile),
    {
      isMobile,
      options: availableResolutions,
      defaultValue: defaultResolution,
    } = getResolutionOptions(selectedOs?.value, settings),
    { options: resolutions, value: selectedResolution } = selectSavedResolution(
      availableResolutions, profile.resolutionX, profile.resolutionY, defaultResolution,
    ),
    coreOptions = hardwareOptions(settings.hardwareConcurrent, profile.hardwareConcurrent, profile.hardwarePreview?.hardwareConcurrent),
    memoryOptions = hardwareOptions(settings.deviceMemory, profile.deviceMemory, profile.hardwarePreview?.deviceMemory),
    showCustomLocation = profile.position !== 2 && profile.isPositionBaseIp === false,
    isMobileOs = showMobileProfileFields(selectedOs?.value, selectedEngine),
    fieldGroups = [],
    firefox = isFirefox(selectedEngine),
    saved = reactive({
      ...defaultProfileSettings(),
      searchEngine,
      ...Object.fromEntries(
        Object.entries(profile).filter(
          ([e2]) => !privateProxyKeys.includes(e2) && !['proxyInfoList', 'hardwarePreview'].includes(e2),
        ),
      ),
      ...proxy,
    }),
    fingerprintFields = [],
    mainFields = reactive([
      {
        type: 'text',
        label: labels.entityName,
        name: 'windowName',
        value: profile.windowName ?? '',
        dirId: profile.dirId ?? '',
        placeholder: labels.unnamedEntityPlaceholder,
        formatValue: (e2, t2, n2) => (
          Object.assign(n2, { windowNamePrefix: e2.value }),
          e2.value
        ),
        slot: 'name',
      },
      {
        label: $t('系统'),
        items: [
          {
            type: 'select',
            name: 'os',
            value: selectedOs,
            options: osOptions,
            filter: false,
            style: { width: '66px', flex: 'none' },
            overlayStyle: { width: '120px' },
            class: 'items-center',
            async change(field) {
              if (!field.value) return;
              updatePlatformOptions();
              const os = field.value.value;
              const engine = getSelectedEngine(mainFields);
              const version = findField(mainFields, 'osVersion');
              version.options = getOsVersions(engine, os, field.value._versionOptions);
              version.value = version.options[0];
              const pending = version.change(version);

              const { isMobile, options, defaultValue } = getResolutionOptions(os, settings);
              const resolution = findField(fingerprintFields, 'resolution');
              if (resolution._isMobile !== isMobile) {
                resolution._isMobile = isMobile;
                resolution.value = defaultValue;
                resolution.options = options;
              }
              updateMobileFields(fingerprintFields, showMobileProfileFields(os, engine));
              await pending;
            },
            preview: { label: $t('操作系统') },
            required: true,
          },
          {
            type: 'select',
            name: 'osVersion',
            value: selectedOsVersion,
            options: versionOptions,
            filter: false,
            async change(field) {
              const kernel = findField(mainFields, 'coreVersion');
              if (field.value) {
                const { _osValue: os, value: osVersion } = field.value;
                const engine = getSelectedEngine(mainFields);
                kernel.options = kernelOptionsFor(engine, os, osVersion);
                if (kernel.options.length && !kernel.options.some(option => option.value === kernel.value?.value)) {
                  kernel.value = defaultKernelOption(kernel.options);
                }
                if (!await run(() => browserVersionsLoader.refresh(os, osVersion))) return;
              } else browserVersionsLoader.invalidate();
              await kernel.change?.(kernel);
            },
            required: true,
          },
        ],
        slot: 'system',
      },
      {
        label: $t('内核'),
        items: [
          {
            type: 'select',
            name: 'coreType',
            value:
              engineOptions.find((e2) => e2.value === profile.coreType) ??
              engineOptions[0],
            options: engineOptions,
            icon: firefox ? 'base/rx_ic_firefox' : 'base/rx_ic_chrome',
            filter: false,
            iconColor: 'var(--primary-color, #12a3fc)',
            style: { width: '66px', flex: 'none' },
            overlayStyle: { width: '120px' },
            disabled: !!profile.id,
            class: 'items-center',
            async change(field) {
              if (!field.value) return;
              const selection = ++engineSelection;
              updatePlatformOptions();
              const engine = field.value.value;
              const [os, version, kernel] = findFields(mainFields, ['os', 'osVersion', 'coreVersion']);
              const osName = version?.value?._osValue ?? os?.value?.value ?? selectedOs?.value;
              updateOsVersions(version, engine, osName, os?.value?._versionOptions ?? selectedOs?._versionOptions ?? []);
              const osVersion = version?.value?.value ?? selectedOsVersion?.value;
              kernel.options = kernelOptionsFor(engine, osName, osVersion);
              kernel.value = defaultKernelOption(kernel.options) ?? null;
              updateMobileFields(fingerprintFields, showMobileProfileFields(osName, engine));
              await run(() => updateEngineFields(engine, osName, osVersion));
              if (selection !== engineSelection || getSelectedEngine(mainFields) !== engine) return;
              const [webgl, canvas] = findFields(fingerprintFields, ['webGL', 'canvas']);
              webgl.change?.(webgl);
              canvas?.change?.(canvas);
              await kernel.change?.(kernel);
            },
            preview: { label: $t('内核类型') },
            required: true,
          },
          {
            type: 'select',
            name: 'coreVersion',
            value: savedKernelOption(kernelOptions, profile),
            options: kernelOptions,
            required: true,
            filter: false,
            formatValue: (e2, t2, n2) => {
              let { useLatestCore: r2, coreVersion: i2 } =
                readKernelSelection(e2);
              return (Reflect.set(n2, 'useLatestCore', r2), i2);
            },
            change: async (e2) => {
              if (e2.value && latestConcreteKernel(e2.options))
                await run(() => refreshUserAgent(fieldGroups));
              if (profile.dirId) {
                let { coreVersion: t2 } = readKernelSelection(e2);
                e2.help =
                  profile.coreVersion === t2
                    ? ''
                    : $t(
                        '修改内核可能导致缓存不兼容，从而使账号登录信息失效，请谨慎操作。',
                      );
              }
            },
          },
        ],
        slot: 'kernel',
      },
      {
        type: 'multiSelect',
        label: $t('浏览器版本'),
        placeholder: $t('无指定版本，默认使用严格模式'),
        name: 'browserVersion',
        value: savedBrowserVersions,
        _oldValue: savedBrowserVersions,
        options: browserVersions,
        maxSelectedLabels: 4,
        selectedItemsLabel: $t('已选择了 {count} 个浏览器版本', {
          count: '{()}',
        }),
        visible:
          !firefox &&
          equalsOrDefault(userConfig?.uaModeSwitch, uaMode.close, false),
        formatValue: (e2) => e2.value.join(','),
        onHide: () => {
          let e2 = findField(mainFields, 'browserVersion');
          e2.value.slice().sort().join(',') !==
            e2._oldValue.slice().sort().join(',') &&
            ((e2._oldValue = e2.value.slice()),
            run(() => refreshUserAgent(fieldGroups)));
        },
      },
      {
        type: 'textarea',
        label: $t('User-Agent'),
        name: 'userAgent',
        value: profile.userAgent,
        _custom_ua: profile._custom_ua === true,
        rows: 3,
        iconClick: async () => {
          (await run(() => refreshUserAgent(fieldGroups, { uaOnly: true, randomizeUaVersion: true }))) &&
            notify(0, $t('UA刷新成功'));
        },
        followKernel: () => run(() => refreshUserAgent(fieldGroups, { uaOnly: true })),
        change: (e2) => {
          (Reflect.set(e2, '_custom_ua', true),
            invalidateFingerprintDraft(fieldGroups));
        },
        formatValue: (e2, t2, n2) => (
          Reflect.set(n2, '_custom_ua', e2._custom_ua),
          e2.value?.trim()
        ),
        slot: 'userAgent',
        preview: { label: 'User Agent' },
        randomHelp: 'Firefox 使用内核标准 UA；一键随机指纹可更新其他参数',
        refreshHelp: '按所选系统随机同一主版本的 UA，版本库缺失时使用当前构建的邻近补丁号',
      },
      {
        type: 'textarea',
        label: 'Cookies',
        placeholder: $t(`选填
支持格式: JSON、Netscape、Name=Value
Name=Value 未写 domain 时，将按行从平台账号的网址自动填充`),
        name: 'cookie',
        value: isEmpty(profile?.cookie) ? '' : formatCookies(profile.cookie),
        validator(e2) {
          let t2 = validateCookies(e2.value?.trim() ?? '', {
            platformUrls: getPlatformUrls(mainFields),
          });
          return t2.valid
            ? ((e2.errorMsg = undefined), true)
            : ((e2.errorMsg = t2.message), false);
        },
        formatValue: (e2, t2) =>
          parseCookies(e2.value?.trim() ?? '', {
            platformUrls: getPlatformUrls(t2),
          }) ?? [],
        slot: 'cookies',
      },
      {
        label: $t('启动网页'),
        name: 'defaultOpenUrl',
        value: profile.defaultOpenUrl ?? [],
        tooltip: $t(
          '打开窗口时，将自动加载所填写的网址。支持多个网址分别在独立标签页中显示。',
        ),
        slot: 'urls',
      },
      { separator: true },
      {
        label: proxyLabels.entity,
        name: 'proxyInfoList',
        value: proxyRows,
        formatValue: (e2, t2, n2) => serializeProxyRows(e2, n2),
        slot: 'proxy',
      },
      {
        label: $t('平台账号'),
        name: 'windowPlatformList',
        value: profile.windowPlatformList ?? [],
        platformBindType: readAccountProxyDraft.Order,
        formatValue: (e2, t2, n2) => {
          let r2 = e2.value.map((e3) => e3.id).filter(Boolean);
          return (
            Object.assign(n2, {
              platformUrlIds: r2,
              platformBindType: e2.platformBindType,
            }),
            e2.value.filter((e3) => !e3.id)
          );
        },
        slot: 'accounts',
      },
    ]),
    basicFields = reactive([
      {
        type: 'selectButton',
        label: $t('语言'),
        name: 'isDisplayLanguageBaseIp',
        value: profile.isDisplayLanguageBaseIp ?? true,
        options: [
          { label: $t('基于 IP 匹配'), value: true },
          { label: $t('自定义'), value: false },
        ],
        tooltip: $t(
          '打开网站页面优先展示的语言，默认使用 IP 所在地区的语言，也可自定义选择',
        ),
        change(e2) {
          setFieldVisibility(
            basicFields,
            'displayLanguage',
            e2.value === false,
          );
        },
        preview: { label: $t('语言') },
      },
      {
        type: 'select',
        label: ' ',
        name: 'displayLanguage',
        value:
          settings.language.find(
            (e2) => e2.value === profile.displayLanguage,
          ) ?? settings.language[0],
        options: settings.language,
        virtualScrollerOptions: { itemSize: 38 },
        visible: equalsOrDefault(profile.isDisplayLanguageBaseIp, false, false),
      },
      {
        type: 'selectButton',
        label: $t('界面语言'),
        name: 'isLanguageBaseIp',
        value: profile.isLanguageBaseIp ?? true,
        options: [
          { label: $t('基于 IP 匹配'), value: true },
          { label: $t('自定义'), value: false },
        ],
        tooltip: $t(
          'Google 界面框架的语言，默认使用 IP 所在地区的语言，也可自定义选择',
        ),
        change(e2) {
          setFieldVisibility(basicFields, 'language', e2.value === false);
        },
      },
      {
        type: 'select',
        label: ' ',
        name: 'language',
        value:
          settings.language.find((e2) => e2.value === profile.language) ??
          settings.language[0],
        options: settings.language,
        virtualScrollerOptions: { itemSize: 38 },
        visible: equalsOrDefault(profile.isLanguageBaseIp, false, false),
      },
      {
        type: 'selectButton',
        label: $t('时区'),
        name: 'isTimeZone',
        value: profile.isTimeZone ?? true,
        options: [
          { label: $t('基于 IP 匹配'), value: true },
          { label: $t('自定义'), value: false },
        ],
        change(e2) {
          setFieldVisibility(basicFields, 'timeZone', e2.value === false);
        },
        preview: { label: $t('时区') },
      },
      {
        type: 'select',
        label: ' ',
        name: 'timeZone',
        value:
          settings.timeZone.find((e2) => e2.value === profile.timeZone) ??
          settings.timeZone[0],
        options: settings.timeZone,
        virtualScrollerOptions: { itemSize: 38 },
        visible: equalsOrDefault(profile.isTimeZone, false, false),
      },
      {
        type: 'selectButton',
        label: $t('地理位置提示'),
        name: 'position',
        value: profile.position ?? 1,
        options: [
          { label: $t('询问'), value: 0 },
          { label: $t('允许'), value: 1 },
          { label: $t('禁止'), value: 2 },
        ],
        change(e2) {
          let t2 = findField(basicFields, 'isPositionBaseIp');
          t2 && ((t2.visible = e2.value !== 2), t2.change(t2));
        },
        preview: { label: $t('地理位置提示') },
      },
      {
        type: 'selectButton',
        label: $t('地理位置'),
        name: 'isPositionBaseIp',
        value: profile.isPositionBaseIp ?? true,
        options: [
          { label: $t('基于 IP 匹配'), value: true },
          { label: $t('自定义'), value: false },
        ],
        visible: !equalsOrDefault(profile.position, 2, false),
        change(e2) {
          findFields(basicFields, [
            'longitude',
            'latitude',
            'precisionPos',
          ]).forEach((t2) => {
            ((t2.visible = e2.visible && e2.value === false),
              t2.required &&
                (t2.value == null || t2.value === '') &&
                ((t2.invalid = true),
                (t2.errorMsg = $t('"{name}" 是必填项', { name: t2.label }))));
          });
        },
        preview: { label: $t('地理位置') },
      },
      {
        type: 'text',
        label: $t('经度'),
        placeholder: $t('请填写经度，示例: -40.123'),
        name: 'longitude',
        value: profile.longitude,
        required: true,
        visible: showCustomLocation,
        onBlur(e2) {
          let t2 = e2.target.value;
          (numberSchema().safeParse(Number(t2)).success && t2 !== ''
            ? (t2 > 180 && (t2 = 180), t2 < -180 && (t2 = -180))
            : ((t2 = ''),
              setFieldProperty(basicFields, 'longitude', 'invalid', true)),
            setFieldProperty(basicFields, 'longitude', 'value', t2));
        },
      },
      {
        type: 'text',
        label: $t('纬度'),
        placeholder: $t('请填写纬度，示例: 30.123'),
        name: 'latitude',
        value: profile.latitude,
        required: true,
        visible: showCustomLocation,
        onBlur(e2) {
          let t2 = e2.target.value;
          (numberSchema().safeParse(Number(t2)).success && t2 !== ''
            ? (t2 > 90 && (t2 = 90), t2 < -90 && (t2 = -90))
            : ((t2 = ''),
              setFieldProperty(basicFields, 'latitude', 'invalid', true)),
            setFieldProperty(basicFields, 'latitude', 'value', t2));
        },
      },
      {
        type: 'text',
        label: $t('精度（米）'),
        placeholder: $t('请填写精度（米），范围: 10-5000'),
        name: 'precisionPos',
        value: profile.precisionPos || '1000',
        visible: showCustomLocation,
        onBlur(e2) {
          let t2 = e2.target.value;
          (numberSchema().safeParse(Number(t2)).success && t2 !== ''
            ? (t2 < 10 && (t2 = 10), t2 > 5e3 && (t2 = 5e3))
            : (t2 = ''),
            setFieldProperty(basicFields, 'precisionPos', 'value', t2));
        },
      },
      {
        type: 'selectButton',
        label: $t('声音'),
        name: 'forbidAudio',
        value: profile.forbidAudio ?? true,
        options: [
          { label: $t('开启'), value: true },
          { label: $t('关闭'), value: false },
        ],
      },
      {
        type: 'selectButton',
        label: $t('图片'),
        name: 'forbidImage',
        value: profile.forbidImage ?? true,
        options: [
          { label: $t('开启'), value: true },
          { label: $t('关闭'), value: false },
        ],
        change(e2) {
          setFieldVisibility(
            basicFields,
            'forbiddenPictureSize',
            e2.value === false,
          );
        },
      },
      {
        label: ' ',
        name: 'forbiddenPictureSize',
        value: profile.forbiddenPictureSize ?? 0,
        visible: equalsOrDefault(profile.forbidImage, false, false),
        slot: 'forbiddenPictureSize',
      },
      {
        type: 'selectButton',
        label: $t('视频'),
        name: 'forbidMedia',
        value: profile.forbidMedia ?? true,
        options: [
          { label: $t('开启'), value: true },
          { label: $t('关闭'), value: false },
        ],
      },
      {
        type: 'selectButton',
        label: $t('窗口大小'),
        name: 'positionSwitch',
        value: profile.positionSwitch ?? true,
        options: [
          { label: $t('自定义'), value: true },
          { label: $t('全屏'), value: false },
        ],
        change(e2) {
          setFieldVisibility(
            basicFields,
            ['windowOpenSize', 'windowRatioPosition'],
            e2.value === true,
          );
        },
      },
      {
        label: ' ',
        name: 'windowOpenSize',
        items: [
          {
            type: 'text',
            placeholder: $t('请输入宽度'),
            name: 'openWidth',
            value: profile.openWidth ?? '1000',
          },
          {
            type: 'text',
            placeholder: $t('请输入高度'),
            name: 'openHeight',
            value: profile.openHeight ?? '1000',
          },
        ],
        visible:
          !firefox && equalsOrDefault(profile.positionSwitch, true, true),
        slot: 'windowOpenSize',
      },
      {
        label: $t('窗口位置'),
        name: 'windowRatioPosition',
        value: profile.windowRatioPosition || '0,0',
        tooltip: $t('窗口打开时在屏幕中的初始位置'),
        visible:
          !firefox && equalsOrDefault(profile.positionSwitch, true, true),
        slot: 'windowRatioPosition',
      },
      {
        label: $t('搜索引擎'),
        name: 'searchEngine',
        type: 'select',
        value:
          searchEngines.find(({ value }) => String(value).toLowerCase() === String(searchEngine ?? '').toLowerCase()) ??
          searchEngines[0],
        options: searchEngines,
        filter: false,
        required: true,
        visible: !firefox,
      },
    ]);
  fingerprintFields = reactive([
    {
      type: 'selectButton',
      label: $t('分辨率'),
      name: 'resolutionType',
      value: profile.resolutionType ?? false,
      options: [
        { label: $t('跟随系统'), value: false },
        { label: $t('自定义'), value: true },
      ],
      change(e2) {
        setFieldVisibility(fingerprintFields, 'resolution', e2.value === true);
      },
      preview: { label: $t('分辨率') },
    },
    {
      type: 'select',
      label: $t('分辨率值'),
      placeholder: $t('请选择分辨率'),
      name: 'resolution',
      value: selectedResolution,
      options: resolutions,
      virtualScrollerOptions: { itemSize: 38 },
      filter: false,
      _isMobile: isMobile,
      required: true,
      formatValue: (field, _fields, values) => {
        const [width, height] = field.value?.value?.split(' x ') || [];
        if (!width || !height) return;
        Object.assign(values, { resolutionX: width, resolutionY: height });
      },
      visible: equalsOrDefault(profile.resolutionType, true, false),
    },
    {
      type: 'selectButton',
      label: $t('字体指纹'),
      name: 'fontType',
      value: profile.fontType ?? false,
      options: [
        { label: $t('跟随系统'), value: false },
        { label: $t('随机'), value: true },
      ],
      preview: { label: $t('字体指纹') },
      change(e2) {
        if (e2.value) {
          saved.font = '';
          delete saved.fontList;
        }
      },
    },
    {
      type: 'selectButton',
      label: 'WebRTC',
      name: 'webRTC',
      value: profile.webRTC ?? 2,
      options: [
        { label: $t('替换'), value: 0 },
        { label: $t('真实'), value: 1 },
        { label: $t('禁止'), value: 2 },
      ],
      preview: { label: 'WebRTC' },
    },
    {
      type: 'selectButton',
      label: $t('WebGL 图像'),
      name: 'webGL',
      value: profile.webGL ?? true,
      options: [
        { label: $t('随机'), value: true },
        { label: $t('真实'), value: false },
      ],
      preview: { label: $t('WebGL 图像') },
      change: async (e2) => {
        if (e2.value)
          if (findField(mainFields, 'coreType').value.value === 'Firefox')
            Object.assign(saved, { webGLValue: Math.random() });
          else {
            let { getwebGLNoiseValue: e3 } = await globalThis.electronAPI.send(
              'util:callRandomFingerprintFunc',
              { getwebGLNoiseValue: [] },
            );
            Object.assign(saved, { webGLValue: e3 });
          }
        else Reflect.deleteProperty(saved, 'webGLValue');
      },
    },
    {
      type: 'selectButton',
      label: $t('WebGL Info'),
      name: 'webGLInfo',
      value: profile.webGLInfo ?? 1,
      options: [
        { label: $t('真实'), value: 0 },
        { label: $t('随机'), value: 1 },
        { label: $t('自定义'), value: 2 },
      ],
      change(e2) {
        for (const field of findFields(fingerprintFields, webGlFields)) {
          field.visible = e2.value !== 0;
          field.readonly = e2.value !== 2;
          field.icon = e2.value === 2 ? shuffleIcon : undefined;
        }
        if (e2.value === 1) void refreshWebGlFields({ reuseSeed: true });
      },
      preview: { label: $t('WebGL Info') },
    },
    {
      type: 'text',
      label: $t('WebGL 厂商'),
      name: 'webGLManufacturer',
      value: profile.webGLManufacturer || profile.hardwarePreview?.webGLManufacturer,
      icon: profile.webGLInfo === 2 ? shuffleIcon : undefined,
      readonly: profile.webGLInfo !== 2,
      visible: !equalsOrDefault(profile.webGLInfo, 0, false),
      iconClick: () => refreshWebGlFields(),
    },
    {
      type: 'textarea',
      label: $t('WebGL 渲染'),
      name: 'webGLRender',
      value: profile.webGLRender || profile.hardwarePreview?.webGLRender,
      rows: 3,
      icon: profile.webGLInfo === 2 ? shuffleIcon : undefined,
      readonly: profile.webGLInfo !== 2,
      visible: !equalsOrDefault(profile.webGLInfo, 0, false),
      iconClick: () => refreshWebGlFields(),
    },
    {
      type: 'selectButton',
      label: 'WebGpu',
      name: 'webGpu',
      value: profile.webGpu ?? 'webgl',
      options: [
        { label: $t('基于WebGL匹配'), value: 'webgl' },
        { label: $t('真实'), value: 'real' },
        { label: $t('禁止'), value: 'block' },
      ],
      visible: !firefox,
    },
    {
      type: 'selectButton',
      label: 'Canvas',
      name: 'canvas',
      value: profile.canvas ?? true,
      tooltip: $t('随机会改变部分 Canvas 读取结果。真实不添加 Canvas 噪声，字体设置仍会影响文字绘制。'),
      options: [
        { label: $t('随机'), value: true },
        { label: $t('真实'), value: false },
      ],
      preview: { label: 'Canvas' },
      change: async (e2) => {
        let t2 = getSelectedEngine(mainFields);
        if (e2.value)
          if (isFirefox(t2))
            (Object.assign(saved, { canvasValueV2: Math.random() }),
              Reflect.deleteProperty(saved, 'canvasValue'));
          else {
            let { getCanvasContextNoiseValue: e3 } =
              await globalThis.electronAPI.send(
                'util:callRandomFingerprintFunc',
                { getCanvasContextNoiseValue: [] },
              );
            (Object.assign(saved, { canvasValue: e3 }),
              Reflect.deleteProperty(saved, 'canvasValueV2'));
          }
        else
          (Reflect.deleteProperty(saved, 'canvasValue'),
            Reflect.deleteProperty(saved, 'canvasValueV2'));
      },
    },
    {
      type: 'selectButton',
      label: 'AudioContext',
      name: 'audioContext',
      value: profile.audioContext ?? true,
      options: [
        { label: $t('随机'), value: true },
        { label: $t('真实'), value: false },
      ],
      preview: { label: 'AudioContext' },
      change: async (e2) => {
        e2.value
          ? Object.assign(saved, { audioContextValue: Math.random() })
          : Reflect.deleteProperty(saved, 'audioContextValue');
      },
    },
    {
      type: 'selectButton',
      label: 'Speech Voices',
      name: 'speechVoices',
      value: profile.speechVoices ?? true,
      options: [
        { label: $t('随机'), value: true },
        { label: $t('真实'), value: false },
      ],
      preview: { label: 'Speech Voices' },
      async change(field) {
        if (field.value) await refreshSpeechVoices(field);
        else {
          speechRequest++;
          delete saved.speechVoicesValue;
        }
      },
    },
    {
      type: 'selectButton',
      label: 'Do Not Track',
      name: 'doNotTrack',
      value: profile.doNotTrack ?? true,
      options: [
        { label: $t('开启'), value: true },
        { label: $t('关闭'), value: false },
      ],
      preview: { label: 'Do Not Track' },
    },
    {
      type: 'selectButton',
      label: 'Client Rects',
      name: 'clientRects',
      value: profile.clientRects ?? true,
      options: [
        { label: $t('随机'), value: true },
        { label: $t('真实'), value: false },
      ],
      preview: { label: 'Client Rects' },
      change: async (e2) => {
        if (e2.value) {
          let { getClientRectsValue: e3 } = await globalThis.electronAPI.send(
            'util:callRandomFingerprintFunc',
            { getClientRectsValue: [] },
          );
          Object.assign(saved, { clientRectsValue: { enable: true, ...e3 } });
        } else Reflect.deleteProperty(saved, 'clientRectsValue');
      },
    },
    {
      type: 'selectButton',
      label: $t('媒体设备'),
      name: 'deviceInfo',
      value: profile.deviceInfo ?? true,
      options: [
        { label: $t('随机'), value: true },
        { label: $t('真实'), value: false },
      ],
      preview: { label: $t('媒体设备') },
      visible: !firefox,
    },
    {
      type: 'selectButton',
      label: $t('设备名称'),
      name: 'deviceNameSwitch',
      value: profile.deviceNameSwitch ?? true,
      options: [
        { label: $t('随机'), value: true },
        { label: $t('真实'), value: false },
      ],
      change(e2) {
        setFieldVisibility(fingerprintFields, 'deviceName', e2.value === true);
      },
      preview: { label: $t('设备名称') },
      visible: !firefox,
    },
    {
      type: 'text',
      label: ' ',
      name: 'deviceName',
      value: profile.deviceName || profile.hardwarePreview?.deviceName,
      placeholder: $t('自动生成'),
      icon: 'base/rx_ic_shuffle',
      visible:
        !firefox && equalsOrDefault(profile.deviceNameSwitch, true, true),
      change: () => markFingerprintFieldExplicit(fieldGroups, 'deviceName'),
      iconClick: refreshDeviceName,
    },
    {
      type: 'selectButton',
      label: $t('MAC地址'),
      name: 'macInfo',
      value: profile.macInfo ?? true,
      options: [
        { label: $t('真实'), value: false },
        { label: $t('自定义'), value: true },
      ],
      visible: !firefox,
      change(field) {
        const address = findField(fingerprintFields, 'macAddr');
        address.visible = field.value === true;
      },
      preview: { label: $t('MAC地址') },
    },
    {
      type: 'text',
      label: ' ',
      name: 'macAddr',
      value: profile.macAddr || profile.hardwarePreview?.macAddr,
      icon: 'base/rx_ic_shuffle',
      placeholder: $t('自动生成'),
      errorMsg: $t('请输入有效的 MAC 地址，例如 {address}', { address: '02:00:00:00:00:01' }),
      validator(field) {
        const address = String(field.value ?? '').trim().replace(/-/g, ':');
        return !address || /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/i.test(address);
      },
      visible: !firefox && equalsOrDefault(profile.macInfo, true, true),
      change: () => markFingerprintFieldExplicit(fieldGroups, 'macAddr'),
      iconClick: refreshMacAddress,
    },
    {
      type: 'select',
      label: $t('硬件并发数'),
      name: 'hardwareConcurrent',
      value: coreOptions.find(option => option.value === String(profile.hardwareConcurrent ?? '')),
      options: coreOptions,
      filter: false,
      preview: { label: $t('硬件并发数') },
    },
    {
      type: 'select',
      label: $t('设备内存'),
      name: 'deviceMemory',
      value: memoryOptions.find(option => option.value === String(profile.deviceMemory ?? '')),
      options: memoryOptions,
      filter: false,
      preview: { label: $t('设备内存') },
      visible: !firefox,
    },
    {
      type: 'selectButton',
      label: $t('SSL指纹设置'),
      name: 'disableSsl',
      value: profile.disableSsl ?? false,
      options: [
        { label: $t('开启'), value: true },
        { label: $t('关闭'), value: false },
      ],
      change(e2) {
        setFieldVisibility(
          fingerprintFields,
          'disableSslList',
          e2.value === true,
        );
      },
      preview: { label: $t('SSL指纹设置') },
      visible: !firefox,
    },
    {
      type: 'multiSelect',
      label: ' ',
      placeholder: $t('请选择需要禁用的SSL特性'),
      name: 'disableSslList',
      value: profile.disableSslList ?? [],
      options: settings.disableSslList,
      display: 'chip',
      optionLabel: 'label',
      optionValue: 'value',
      filter: true,
      maxSelectedLabels: 1,
      visible: !firefox && equalsOrDefault(profile.disableSsl, true, false),
    },
    {
      type: 'selectButton',
      label: $t('端口扫描保护'),
      name: 'portScanProtect',
      value: profile.portScanProtect ?? true,
      options: [
        { label: $t('开启'), value: true },
        { label: $t('关闭'), value: false },
      ],
      change(e2) {
        setFieldVisibility(
          fingerprintFields,
          'portScanList',
          e2.value === true,
        );
      },
      preview: { label: $t('端口扫描保护') },
    },
    {
      type: 'text',
      label: $t('扫描白名单'),
      name: 'portScanList',
      value: profile.portScanList,
      placeholder: $t('允许被网站扫描的端口，多个用英文逗号隔开'),
      visible: equalsOrDefault(profile.portScanProtect, true, true),
    },
    {
      type: 'selectButton',
      label: $t('硬件加速模式'),
      name: 'useGpu',
      value: profile.useGpu ?? true,
      options: [
        { label: $t('开启'), value: true },
        { label: $t('关闭'), value: false },
      ],
      preview: { label: $t('硬件加速模式') },
      visible: true,
    },
    {
      type: 'selectButton',
      label: $t('禁用沙盒'),
      name: 'sandboxPermission',
      value: profile.sandboxPermission ?? false,
      visible: !firefox,
      options: [
        { label: $t('开启'), value: true },
        { label: $t('关闭'), value: false },
      ],
    },
    {
      type: 'text',
      label: $t('启动参数'),
      name: 'startupParam',
      value: profile.startupParam,
      placeholder: $t('浏览器启动参数,如 --mute 多个参数以英文分号分隔'),
    },
    {
      name: 'BatterySeparator',
      separatorTitle: $t('电池'),
      separatorIcon: {
        name: 'base/rx_ic_battery',
        color: 'var(--colors-icon-icon-warning)',
      },
      separator: true,
      visible: isMobileOs,
    },
    {
      type: 'selectButton',
      label: $t('电池模拟'),
      name: 'openBattery',
      value: profile.openBattery ?? false,
      options: toggleOptions(),
      visible: isMobileOs,
      change(e2) {
        findFields(fingerprintFields, [
          'openCharging',
          'chargingTime',
          'dischargingTime',
          'level',
        ]).forEach((t2) => {
          t2.visible = e2.visible && e2.value === true;
        });
      },
    },
    {
      type: 'selectButton',
      label: $t('充电状态'),
      name: 'openCharging',
      value: profile.openCharging ?? false,
      options: toggleOptions(),
      visible: isMobileOs && equalsOrDefault(profile.openBattery, true, false),
    },
    {
      type: 'text',
      label: $t('充电时长（秒）'),
      placeholder: $t('请填写充电时长，示例: {value}', { value: 100 }),
      name: 'chargingTime',
      value: profile.chargingTime,
      visible: isMobileOs && equalsOrDefault(profile.openBattery, true, false),
    },
    {
      type: 'text',
      label: $t('放电时长（秒）'),
      placeholder: $t('请填写放电时长，示例: {value}', { value: 100 }),
      name: 'dischargingTime',
      value: profile.dischargingTime,
      visible: isMobileOs && equalsOrDefault(profile.openBattery, true, false),
    },
    {
      type: 'text',
      label: $t('电量'),
      placeholder: $t('请填写电池电量(0-1)，示例: {value}', { value: 0.75 }),
      name: 'level',
      value: profile.level,
      visible: isMobileOs && equalsOrDefault(profile.openBattery, true, false),
      onBlur(e2) {
        let t2 = e2.target.value;
        (numberSchema().safeParse(Number(t2)).success && t2 !== ''
          ? (t2 > 1 && (t2 = 1), t2 < 0 && (t2 = 0))
          : ((t2 = ''),
            setFieldProperty(fingerprintFields, 'level', 'invalid', true)),
          setFieldProperty(fingerprintFields, 'level', 'value', t2));
      },
    },
    {
      name: 'NetworkSeparator',
      separatorTitle: $t('网络'),
      separatorIcon: {
        name: 'base/rx_ic_network_m',
        color: 'var(--colors-icon-icon-success)',
      },
      separator: true,
      visible: isMobileOs,
    },
    {
      type: 'selectButton',
      label: $t('网络模拟'),
      name: 'openNetwork',
      value: profile.openNetwork ?? false,
      options: toggleOptions(),
      visible: isMobileOs,
      change(e2) {
        findFields(fingerprintFields, [
          'networkType',
          'networkSpeed',
          'downloadSpeed',
          'maxDownloadSpeed',
          'latency',
          'saveFlowMode',
        ]).forEach((t2) => {
          t2.visible = e2.visible && e2.value === true;
        });
      },
    },
    {
      type: 'select',
      label: $t('网络类型'),
      name: 'networkType',
      value:
        settings.nettype.find((e2) => e2.value === profile.networkType) ??
        settings.nettype[0],
      options: settings.nettype,
      filter: false,
      visible: isMobileOs && equalsOrDefault(profile.openNetwork, true, false),
    },
    {
      type: 'select',
      label: $t('网络速度'),
      name: 'networkSpeed',
      value:
        settings.effectiveType.find(
          (e2) => e2.value === profile.networkSpeed,
        ) ?? settings.effectiveType[0],
      options: settings.effectiveType,
      filter: false,
      visible: isMobileOs && equalsOrDefault(profile.openNetwork, true, false),
    },
    {
      type: 'text',
      label: $t('下载速度（Mbps）'),
      placeholder: $t('请填写下载速度，示例: {value}', { value: 3e3 }),
      name: 'downloadSpeed',
      value: profile.downloadSpeed,
      visible: isMobileOs && equalsOrDefault(profile.openNetwork, true, false),
    },
    {
      type: 'text',
      label: $t('最大下载速度（Mbps）'),
      placeholder: $t('请填写最大下载速度，示例: {value}', { value: 3e3 }),
      name: 'maxDownloadSpeed',
      value: profile.maxDownloadSpeed,
      visible: isMobileOs && equalsOrDefault(profile.openNetwork, true, false),
    },
    {
      type: 'text',
      label: $t('延迟（ms）'),
      placeholder: $t('请填写延迟，示例: {value}', { value: 200 }),
      name: 'latency',
      value: profile.latency,
      visible: isMobileOs && equalsOrDefault(profile.openNetwork, true, false),
    },
    {
      type: 'selectButton',
      label: $t('省流模式'),
      name: 'saveFlowMode',
      value: profile.saveFlowMode ?? false,
      options: toggleOptions(),
      visible: isMobileOs && equalsOrDefault(profile.openNetwork, true, false),
    },
    {
      name: 'bluetoothSeparator',
      separatorTitle: $t('蓝牙'),
      separatorIcon: {
        name: 'base/rx_ic_bluetooth',
        color: 'var(--colors-icon-icon-brand)',
      },
      separator: true,
      visible: isMobileOs,
    },
    {
      type: 'selectButton',
      label: $t('蓝牙模拟'),
      name: 'openBluetooth',
      value: profile.openBluetooth === true && profile.bluetoothAdapter !== true,
      options: [
        { label: $t('跟随系统'), value: false },
        { label: $t('模拟不可用'), value: true },
      ],
      visible: isMobileOs,
      formatValue(field, _fields, values) {
        values.bluetoothAdapter = !field.value;
        return field.value;
      },
    },
  ]);
  const preferenceFields = createProfilePreferenceFields(profile, { firefox, labels });

  function updatePlatformOptions() {
    const [os, kernel] = findFields(mainFields, ['os', 'coreType']);
    const mobile = isMobileSystem(os.value?.value);
    const firefox = isFirefox(kernel.value?.value);
    const desktopOnly = $t('Firefox 当前支持桌面设备配置，请选择 Windows、macOS 或 Linux');
    for (const option of os.options) {
      option.disabled = firefox && isMobileSystem(option.value);
      option.disabledTooltip = desktopOnly;
    }
    const firefoxOption = kernel.options.find(option => isFirefox(option.value));
    firefoxOption.disabled = !firefoxSupported || mobile;
    firefoxOption.disabledTooltip = firefoxSupported ? desktopOnly
      : $t('该功能需要升级到 v{version} 及以上版本', { version: '3.8.8' });
    kernel.help = mobile || firefox ? desktopOnly : '';
  }

  let deviceNameRequest = 0;
  async function refreshDeviceName(field) {
    const request = ++deviceNameRequest;
    const previous = field.value;
    const { os } = readPreviewInputs(fieldGroups);
    try {
      const { code, data, msg } = await run(() => api.window.userGetDeviceNameV2List({ os, count: 1 }));
      if (code !== 0) throw Error(msg);
      if (request === deviceNameRequest && field.visible && field.value === previous
        && os === readPreviewInputs(fieldGroups).os && data[0]?.deviceName) {
        markFingerprintFieldExplicit(fieldGroups, 'deviceName');
        field.value = data[0].deviceName;
      }
    } catch (error) {
      notify(-1, error.message);
    }
  }

  let macRequest = 0;
  async function refreshMacAddress(field) {
    const request = ++macRequest;
    const previous = field.value;
    try {
      const { code, data, msg } = await run(() => api.window.userGetMacAddrV2List({ count: 1 }));
      if (code !== 0) throw Error(msg);
      if (request === macRequest && field.visible && field.value === previous && data[0]?.macAddr) {
        markFingerprintFieldExplicit(fieldGroups, 'macAddr');
        field.value = data[0].macAddr;
        field.invalid = false;
      }
    } catch (error) {
      notify(-1, error.message);
    }
  }

  let webGlRequest = 0;
  async function refreshWebGlFields({ reuseSeed = false } = {}) {
    const request = ++webGlRequest;
    const before = readPreviewInputs(fieldGroups);
    const vendor = findField(fingerprintFields, 'webGLManufacturer');
    const renderer = findField(fingerprintFields, 'webGLRender');
    const previousVendor = vendor.value;
    const previousRenderer = renderer.value;
    try {
      const [sample] = await run(() => refreshFingerprintDraft(fieldGroups, {
        read: readPreviewInputs, find: findField, preview: false, keepSeed: reuseSeed,
        request: payload => requestFingerprintPreview({ ...payload, webGLInfo: 1, webGLManufacturer: '', webGLRender: '' }),
      }));
      const after = readPreviewInputs(fieldGroups);
      if (request !== webGlRequest ||
          ['os', 'osVersion', 'coreType', 'coreVersion', 'webGLInfo'].some(key => before[key] !== after[key])) return;
      if (vendor.value === previousVendor && sample?.webGLManufacturer) vendor.value = sample.webGLManufacturer;
      if (renderer.value === previousRenderer && sample?.webGLRender) renderer.value = sample.webGLRender;
    } catch (error) {
      notify(-1, error.message);
    }
  }

  let engineSelection = 0;
  let speechRequest = 0;
  const browserVersionsLoader = createBrowserVersionLoader(
    findField(mainFields, 'browserVersion'), fetchBrowserVersions,
  );

  async function refreshSpeechVoices(field) {
    const activeOs = () => findField(mainFields, 'os')?.value?.value || saved.os;
    const os = activeOs();
    const engine = getSelectedEngine(mainFields);
    const request = ++speechRequest;
    const current = () => request === speechRequest && field.value
      && os === activeOs() && engine === getSelectedEngine(mainFields);
    try {
      const { getSpeechSynthesis: voices } = await globalThis.electronAPI.send(
        'util:callRandomFingerprintFunc', { getSpeechSynthesis: [os, engine] },
      );
      if (current()) saved.speechVoicesValue = { enable: true, voices };
    } catch (error) {
      if (current()) throw error;
    }
  }

  async function updateEngineFields(engine, os, osVersion, { initial = false } = {}) {
    const chrome = !isFirefox(engine);
    setFieldVisibility(fingerprintFields, [
      'webGpu', 'deviceInfo', 'deviceNameSwitch', 'macInfo', 'deviceMemory', 'sandboxPermission', 'disableSsl',
    ], chrome);
    setFieldVisibility(fingerprintFields, 'deviceName', chrome && findField(fingerprintFields, 'deviceNameSwitch')?.value === true);
    setFieldVisibility(fingerprintFields, 'macAddr', chrome && findField(fingerprintFields, 'macInfo')?.value === true);
    setFieldVisibility(fingerprintFields, 'disableSslList', chrome && findField(fingerprintFields, 'disableSsl')?.value === true);
    setFieldVisibility(basicFields, 'searchEngine', chrome);
    setFieldVisibility(basicFields, ['windowOpenSize', 'windowRatioPosition'],
      chrome && findField(basicFields, 'positionSwitch')?.value === true);
    setFieldVisibility(preferenceFields, ['enableGoogleLogin', 'syncExtensions'], chrome);

    const browserVersion = findField(mainFields, 'browserVersion');
    browserVersion.visible = chrome && userConfig?.uaModeSwitch === uaMode.close;
    if (!chrome) browserVersionsLoader.clear();
    else if (!initial && !await browserVersionsLoader.refresh(os, osVersion)) return;

    const speech = findField(fingerprintFields, 'speechVoices');
    if (speech?.value === true) await refreshSpeechVoices(speech);
  }

  fieldGroups.push(mainFields, basicFields, fingerprintFields, preferenceFields);
  updatePlatformOptions();
  restoreFingerprintDraft(fieldGroups, profile);
  await run(() => updateEngineFields(selectedEngine, selectedOs?.value, selectedOsVersion?.value, { initial: true }));
  return [fieldGroups, saved];
}
function updateMobileFields(e2, t2) {
  let n2 = findFields(e2, [
    'BatterySeparator',
    'NetworkSeparator',
    'bluetoothSeparator',
    'openBattery',
    'openNetwork',
    'openBluetooth',
  ]);
  isEmpty(n2) ||
    n2.forEach((e3) => {
      (Reflect.set(e3, 'visible', t2), e3.change?.(e3));
    });
}

export {
  initializeProfileInputs,
  refreshProfileFingerprint,
  showMobileProfileFields,
  updateMobileFields,
};
export {
  initializeProfileInputs as r,
  refreshProfileFingerprint as t,
  updateMobileFields as i,
};
export {
  toProxyFields,
  toProxyFields as a,
  serializeProfileInput,
  serializeProfileInput as o,
} from './workbench-profile-proxy-inputs.js';
