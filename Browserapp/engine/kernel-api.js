'use strict';

const { existsSync } = require('node:fs');
const { compareKernelVersions } = require('../automation/kernel-versions');
const { isPathInsideRoot } = require('../automation/kernel/archive');
const { isSystemBrowserExecutable } = require('../automation/isolation');
const { systemBrowserCandidatesForPlatform } = require('./browser-candidates');

module.exports = {
  candidates() {
    const byPath = new Map();
    const add = (candidate) => {
      if (!byPath.has(candidate.path)) byPath.set(candidate.path, candidate);
    };
    // 1) Independent kernels (integrated seed, per-version installs, custom) —
    //    Chromium first, then Firefox, so the default selection keeps favoring
    //    the platform's primary engine.
    const independent = this.kernelManager.resolveInstalled();
    if (independent) {
      add({ name: independent.name, path: independent.path, independent: true, version: independent.version, source: independent.source, engine: independent.engine || 'chromium' });
    }
    if (independent?.engine === 'firefox') {
      const chromium = this.kernelManager.resolveInstalled({ includeFirefoxPin: false });
      if (chromium && chromium.engine !== 'firefox') add(chromium);
    }
    for (const kernel of this.kernelManager.listInstalledKernels()) {
      if (kernel.path && !byPath.has(kernel.path)) {
        add({
          name: kernel.name,
          path: kernel.path,
          independent: true,
          version: kernel.version,
          source: kernel.source,
          engine: kernel.engine,
        });
      }
    }

    // 2) System browsers are exposed for explicit manual selection only.
    for (const item of this.systemBrowserCandidates()) add({ ...item, independent: false, engine: 'chromium' });
    return [...byPath.values()].filter((item) => existsSync(item.path));
  },

  systemBrowserCandidates() {
    return systemBrowserCandidatesForPlatform();
  },

  /**
   * Engine preference for one profile: 'firefox' | 'chromium'.
   * The per-profile editor choice wins; without one, the pinned/installed
   * default kernel decides.
   */
  profileEngine(profile) {
    const engine = String(profile?.engine || '').trim().toLowerCase();
    if (engine === 'firefox' || engine === 'chromium') return engine;
    const installed = this.kernelManager.resolveInstalled();
    return installed?.engine === 'firefox' ? 'firefox' : 'chromium';
  },

  /**
   * True when a profile asks for the Firefox engine: the per-profile editor
   * setting, or a Firefox default pin with no per-profile override.
   */
  profilePrefersFirefox(profile) {
    const engine = String(profile?.engine || '').trim().toLowerCase();
    if (engine === 'firefox') return true;
    if (engine === 'chromium') return false;
    // No per-profile choice: fall back to the pinned/installed default kernel.
    // Guarded: unit harnesses build engines via Object.create(prototype)
    // without a kernel manager; the default kernel choice is Chromium there.
    const installed = this.kernelManager?.resolveInstalled?.();
    return installed?.engine === 'firefox';
  },

  kernelStatus() {
    return this.kernelManager.status();
  },

  /**
   * Compare the installed kernel tree against the record written at install
   * time. Runs in the background on purpose: a missing or truncated file is
   * worth reporting, but never worth delaying startup for.
   */
  kernelIntegrityCheck() {
    if (typeof this.kernelManager.checkInstalledKernelIntegrity !== 'function') {
      return Promise.resolve({ status: 'unsupported' });
    }
    return this.kernelManager.checkInstalledKernelIntegrity();
  },

  async ensureKernelBootstrap({ forChromium = false } = {}) {
    const preferred = this.kernelStatus().kernel;
    const installed = (!forChromium && preferred) || this.candidates()
      .find(item => item.independent && (!forChromium || item.engine !== 'firefox'));
    // Per-version downloads are usable before they are made the global
    // default. Do not download Chrome again when either family is installed.
    if (installed) return installed;
    if (!this.kernelBootstrapPromise) {
      this.emit({ type: 'kernel-progress', phase: 'bootstrap', message: '正在检查独立浏览器内核，未安装时将下载 Chrome Stable…' });
      const download = forChromium && preferred?.engine === 'firefox'
        ? this.downloadChromeStable(false) : this.ensureIndependentKernel(false);
      this.kernelBootstrapPromise = download
        .catch((error) => {
          this.emit({ type: 'kernel-error', message: '独立内核准备失败：' + error.message });
          throw error;
        })
        .finally(() => { this.kernelBootstrapPromise = null; });
    }
    return this.kernelBootstrapPromise;
  },

  /**
   * Use an installed independent kernel, or download official Chrome Stable.
   * Legacy kernels remain discoverable for existing installations.
   */
  async ensureIndependentKernel(force = false) {
    const kernel = await this.kernelManager.ensureIntegrated(force);
    this.emit({ type: 'kernel-ready', kernel });
    return kernel;
  },

  async downloadChromeStable(force = false) {
    await this.kernelManager.loadMeta();
    const kernel = await this.kernelManager.downloadChromeStable(force);
    this.emit({ type: 'kernel-ready', kernel });
    return kernel;
  },

  async checkKernelUpdate() {
    return this.kernelManager.checkUpdate();
  },

  async kernelDelete(engineFamily, version) {
    const result = await this.kernelManager.deleteKernel({ engine: engineFamily, version });
    this.emit({ type: 'kernel-progress', phase: 'done', message: `已删除 ${result.name}` });
    return result;
  },

  async kernelCheck(engineFamily, version) {
    return this.kernelManager.checkKernel({ engine: engineFamily, version });
  },

  async kernelCancelDownload() {
    return this.kernelManager.cancelKernelDownload();
  },

  async setCustomKernel(binaryPath) {
    const kernel = await this.kernelManager.setCustomBinary(binaryPath);
    this.emit({ type: 'kernel-ready', kernel });
    return kernel;
  },

  async setKernelPolicy({ preferIndependentKernel, allowSystemBrowserFallback, systemBrowserPath, autoUpdateKernel } = {}) {
    if (typeof preferIndependentKernel === 'boolean') this.preferIndependentKernel = preferIndependentKernel;
    if (typeof allowSystemBrowserFallback === 'boolean') this.allowSystemBrowserFallback = allowSystemBrowserFallback;
    if (typeof autoUpdateKernel === 'boolean') await this.kernelManager.setAutoUpdateKernel(autoUpdateKernel);
    if (systemBrowserPath !== undefined) {
      const candidate = String(systemBrowserPath || '').trim();
      if (candidate && !this.systemBrowserCandidates().some((item) => item.path === candidate)) {
        throw new Error('所选本机浏览器不存在或不是支持的浏览器');
      }
      this.systemBrowserPath = candidate || null;
    }
    await this.persist();
    return {
      preferIndependentKernel: this.preferIndependentKernel,
      allowSystemBrowserFallback: this.allowSystemBrowserFallback,
      systemBrowserPath: this.systemBrowserPath,
      autoUpdateKernel: this.kernelManager.meta.autoUpdateKernel !== false,
      status: this.kernelStatus(),
    };
  },

  isKernelTreeInUse(tree) {
    for (const task of this.starting.values()) {
      if (task.kernelPath && isPathInsideRoot(task.kernelPath, tree)) return true;
    }
    for (const item of this.running.values()) {
      const binary = item.browser?.path || item.launchBinary;
      if (binary && isPathInsideRoot(binary, tree)) return true;
    }
    return false;
  },

  browserSelection(preferredEngine = null, preferredVersion = null) {
    const list = this.candidates();
    const wantEngine = preferredEngine === 'firefox' || preferredEngine === 'chromium' ? preferredEngine : null;
    const scoped = wantEngine ? list.filter((item) => (item.engine || 'chromium') === wantEngine) : list;
    const wantedVersion = String(preferredVersion || '').trim();
    if (wantedVersion && wantedVersion !== 'latest') {
      // A saved full version is exact. Older editor profiles stored a major
      // only; keep those working by choosing the newest installed patch in
      // that major, never a different major or a system-browser fallback.
      const matches = scoped.filter((item) => item.independent && (
        String(item.version) === wantedVersion
        || (/^\d+$/.test(wantedVersion) && String(item.version).split('.')[0] === wantedVersion)
      ));
      matches.sort((a, b) => compareKernelVersions(b.version, a.version));
      if (matches[0]) return { mode: 'independent', browser: matches[0] };
      return {
        mode: 'blocked', browser: null, code: 'KERNEL_VERSION_NOT_INSTALLED',
        message: `未安装所选的 ${wantEngine === 'firefox' ? 'Firefox' : 'Chrome'} ${wantedVersion} 内核。请在「内核管理」下载该版本，或在环境设置中选择已安装的版本。`,
      };
    }
    const independent = scoped.find((item) => item.independent);
    if (this.allowSystemBrowserFallback && this.systemBrowserPath) {
      const manual = scoped.find((item) => !item.independent && item.path === this.systemBrowserPath);
      if (manual) return { mode: 'system-manual', browser: manual };
    }
    if (this.preferIndependentKernel) {
      if (independent) return { mode: 'independent', browser: independent };
      return {
        mode: 'blocked',
        browser: null,
        message: wantEngine === 'firefox'
          ? '未找到可用的 Firefox 内核。请在「内核管理」下载 Firefox。'
          : '未找到可用的 Chrome 内核。请在「内核管理」下载 Chrome 或选择自定义内核。',
      };
    }
    const browser = independent || scoped[0];
    if (!browser) return { mode: 'blocked', browser: null, message: '未找到可用浏览器内核' };
    if (!browser.independent && (!this.allowSystemBrowserFallback || browser.path !== this.systemBrowserPath)) {
      return { mode: 'blocked', browser: null, message: '未找到内置独立浏览器内核。请确认安装包包含 kernels/，或在「本地设置」选择自定义内核。' };
    }
    return { mode: browser.independent ? 'independent' : 'system-manual', browser };
  },

  chooseBrowser(profile = null, preferredEngine = null, lifecycleGeneration = null) {
    const engine = preferredEngine === 'firefox' || preferredEngine === 'chromium'
      ? preferredEngine
      : (profile ? this.profileEngine(profile) : null);
    const selection = this.browserSelection(engine, profile?.engineVersion);
    if (selection.browser) {
      if (isSystemBrowserExecutable(selection.browser.path) && !this.allowSystemBrowserFallback) {
        throw new Error('已阻止使用本机浏览器。请安装或选择独立 Chromium 内核。');
      }
      const task = lifecycleGeneration == null ? null : this.starting?.get(profile?.id);
      if (task?.lifecycleGeneration === lifecycleGeneration) task.kernelPath = selection.browser.path;
      if (selection.mode === 'system-manual') {
        this.emit({ type: 'kernel-fallback', message: '用户已手动选择本机浏览器回退。', browser: selection.browser.path,
          ...(lifecycleGeneration != null ? { id: profile?.id, lifecycleGeneration } : {}) });
      }
      return selection.browser;
    }
    throw Object.assign(new Error(selection.message), selection.code ? { code: selection.code } : {});
  },
};
