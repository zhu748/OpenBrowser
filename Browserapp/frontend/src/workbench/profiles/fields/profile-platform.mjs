import { En as isOsBlockedForKernel, a as findField, qt as browserEngine } from './utils-BIWenCnY.js';

const latestKernel = '__useLatestCore__';

function isMobileSystem(os) {
  return ['ios', 'android'].includes(os?.toLowerCase());
}

function showMobileProfileFields(os, engine) {
  return isMobileSystem(os) && !isFirefox(engine);
}

function majorVersion(version) {
  return version.split('.')[0];
}

function isFirefox(engine) {
  return engine === browserEngine.Firefox;
}

function getOsVersions(engine, os, options) {
  if (!isFirefox(engine) || os?.toLocaleLowerCase() !== 'macos') return options;
  return options.filter(option => option.value?.toLocaleLowerCase() === 'all');
}

function updateOsVersions(field, engine, os, options) {
  field.options = getOsVersions(engine, os, options);
  if (field.options.length && !field.options.some(option => option.value === field.value?.value)) {
    field.value = field.options[0];
  }
}

function getSelectedEngine(fields) {
  return findField(fields, 'coreType')?.value?.value ?? browserEngine.Chrome;
}

function isLatestKernel(option) {
  return option?.value === latestKernel;
}

function includeLatestKernel(options, tooltip) {
  if (options.some(isLatestKernel)) return options;
  const sorted = tooltip && options[0] ? [{ ...options[0], tooltip }, ...options.slice(1)] : options;
  return [{ label: $t('保持最新'), value: latestKernel, ...(tooltip ? { tooltip } : {}) }, ...sorted];
}

function latestConcreteKernel(options) {
  return options.find(option => !isLatestKernel(option))?.value ?? '';
}

function defaultKernelOption(options) {
  return options.find(option => !isLatestKernel(option)) ?? options[0];
}

function readKernelSelection(field) {
  const useLatestCore = isLatestKernel(field.value);
  return { useLatestCore, coreVersion: useLatestCore ? latestConcreteKernel(field.options) : field.value?.value };
}

function savedKernelOption(options, profile) {
  const tracksLatest = profile.useLatestCore === true || profile.coreVersion === 'latest';
  const saved = tracksLatest
    ? options.find(isLatestKernel)
    : profile.coreVersion && options.find(option => option.value === profile.coreVersion);
  return saved || defaultKernelOption(options);
}

function createPlatformOptions(settings, kernels, osRules, osVersionRules) {
  const installedChrome = new Set(kernels.filter(kernel => !isFirefox(kernel.coreType)).map(kernel => kernel.coreVersion));
  const installedFirefox = new Set(kernels.filter(kernel => isFirefox(kernel.coreType)).map(kernel => kernel.coreVersion));
  const osIcons = {
    windows: 'platforms/rx_os_windows',
    linux: 'platforms/rx_os_linux',
    macos: 'platforms/rx_os_macOS',
    android: 'platforms/rx_os_android',
    ios: 'platforms/rx_os_iOS',
  };
  function kernelOptionsFor(engine, os, osVersion) {
    if (isFirefox(engine)) {
      return includeLatestKernel((settings.firefoxCoreVersion ?? []).filter(option => installedFirefox.has(option.value)));
    }
    const legacyWindows = os?.toLocaleLowerCase() === 'windows' && ['7', '8'].includes(osVersion?.at(0) ?? '');
    const latestVersion = settings.coreVersion?.[0]?.value;
    const tooltip = latestVersion ? $t('当前支持 Chrome {version} 内核。', { version: latestVersion }) : undefined;
    const supported = settings.coreVersion.filter(option => installedChrome.has(option.value)
      && (!legacyWindows || option.value === '109')
      && !isOsBlockedForKernel(osRules, osVersionRules, engine, option.value));
    // A template can defer kernel selection even on a clean installation.
    return includeLatestKernel(supported, tooltip);
  }
  const osOptions = settings.os.map(({ label, ...option }) => {
    const name = label.toLocaleLowerCase();
    const majorOnly = name === 'macos' || name === 'ios';
    const versions = settings[`osversion_${name}`]
      .filter(version => !majorOnly || !version.value?.includes('.'))
      .map(version => ({
        ...version,
        label: version.value === 'all' ? $t('自动') : `${label} ${version.label}`,
        _osValue: option.value,
      }));
    return { ...option, label, tooltip: label, icon: osIcons[name], _versionOptions: versions };
  });
  return { osOptions, kernelOptionsFor };
}

function createBrowserVersionLoader(field, fetchOptions) {
  let revision = 0;

  function invalidate() {
    revision++;
  }

  return {
    invalidate,
    clear() {
      invalidate();
      field.options = [];
      field.value = [];
      field._oldValue = [];
    },
    async refresh(os, osVersion) {
      const ticket = ++revision;
      if (!field.visible || !os || !osVersion) return true;
      const isCurrent = () => ticket === revision && field.visible;
      const selection = field.value.slice();
      try {
        const options = await fetchOptions({ os, osVersion });
        if (!isCurrent()) return false;
        field.options = options;
        const { value } = field;
        if (value.length === selection.length && selection.every((item, index) => item === value[index])) {
          field.value = options.map(option => option.value);
          field._oldValue = field.value.slice();
        }
        return true;
      } catch (error) {
        if (isCurrent()) throw error;
        return false;
      }
    },
  };
}

export {
  createBrowserVersionLoader, createPlatformOptions, defaultKernelOption, getOsVersions, getSelectedEngine,
  isFirefox, isMobileSystem, latestConcreteKernel, majorVersion, readKernelSelection, savedKernelOption,
  showMobileProfileFields, updateOsVersions,
};
