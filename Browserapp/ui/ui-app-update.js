(() => {
  'use strict';

  function versionLight(payload, fromCheck = false) {
    if (payload?.updateStatus === 'unknown') return 'unknown';
    if (payload?.upToDate === true) return 'green';
    if (payload?.upToDate === false && payload.remoteVersion) return 'red';
    if (fromCheck && payload?.supported === false) return 'unknown';
    const light = payload?.light;
    if (light) return ['yellow', 'amber', 'orange'].includes(light) ? 'unknown' : light;
    if (fromCheck) return payload?.remoteVersion ? 'red' : 'unknown';
    return payload?.error && payload.status !== 'checking' ? 'unknown' : 'checking';
  }

  function createAppUpdate({ document, ops, t, tf, openSettings }) {
    const state = { status: 'idle', result: null, message: '', progress: null };

    function applyStatus(payload) {
      const lightEl = document.getElementById('version-traffic-light');
      const wrap = document.getElementById('app-version-wrap');
      const versionEl = document.getElementById('app-version');
      if (!lightEl || !wrap) return;
      const light = versionLight(payload);
      lightEl.dataset.state = light;
      if (payload?.currentVersion && versionEl) versionEl.textContent = `v${payload.currentVersion}`;
      let title = tf('footer.versionChecking') || '正在检查版本…';
      if (light === 'green') {
        title = tf('footer.versionLatest', { version: payload.currentVersion || '' }) || `已是最新版本 v${payload.currentVersion || ''}`;
      } else if (light === 'red') {
        title = tf('footer.versionUpdateAvailable', {
          current: payload.currentVersion || '',
          version: payload.remoteVersion || '',
        }) || `有新版本 v${payload.remoteVersion}（当前 v${payload.currentVersion}），点击查看更新`;
      } else if (light === 'unknown') {
        title = payload?.error
          ? (tf('footer.versionCheckFailed', { message: payload.error }) || `版本检查失败：${payload.error}`)
          : (tf('footer.versionUnknown') || '无法判断是否为最新版本');
      }
      wrap.title = title;
      wrap.setAttribute('aria-label', title);
      wrap.classList.toggle('is-clickable', light === 'red');
      wrap.dataset.light = light;
      if (payload && (payload.upToDate != null || payload.remoteVersion || payload.supported != null)) {
        state.result = {
          ...(state.result || {}),
          ...payload,
          supported: payload.supported !== false,
          upToDate: payload.upToDate,
          currentVersion: payload.currentVersion,
          remoteVersion: payload.remoteVersion,
        };
        if (['idle', 'checking', 'ready'].includes(state.status)) {
          if (!payload.error || light !== 'unknown') {
            state.status = 'ready';
            state.message = '';
          }
          render();
        }
      }
    }

    function openAppUpdatePanel() {
      try {
        openSettings();
        const card = document.getElementById('app-update-card');
        if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (_) {}
    }

    function render() {
      const status = document.getElementById('app-update-status');
      const version = document.getElementById('app-update-version');
      const check = document.getElementById('app-check-update');
      const download = document.getElementById('app-download-update');
      if (!status || !version || !check || !download) return;
      const result = state.result;
      version.textContent = result?.remoteVersion ? `v${result.remoteVersion}` : '—';
      const busy = state.status === 'checking' || state.status === 'downloading';
      check.disabled = busy;
      download.disabled = busy;
      download.hidden = !(result && !result.upToDate && result.updateStatus !== 'unknown'
        && result.canDownload !== false && result.asset?.name && state.status !== 'downloading');
      if (state.message) {
        status.textContent = state.message;
        return;
      }
      if (state.status === 'checking') status.textContent = t('system.update.checking');
      else if (state.status === 'downloading') {
        const progress = state.progress;
        if (progress?.percent != null) status.textContent = t('system.update.downloadingPercent', { percent: progress.percent });
        else if (progress?.received && progress?.total) status.textContent = t('system.update.downloadingBytes', { received: formatBytes(progress.received), total: formatBytes(progress.total) });
        else status.textContent = t('system.update.downloading');
      }
      else if (result?.supported && result.upToDate) status.textContent = t('system.update.latest', { version: result.currentVersion });
      else if (result?.supported && !result.upToDate && result.updateStatus !== 'unknown') status.textContent = t('system.update.available', { current: result.currentVersion, version: result.remoteVersion });
      else if (result && !result.supported) status.textContent = t('system.update.unsupported');
      else status.textContent = t('system.update.idle');
    }

    async function checkAppUpdate() {
      Object.assign(state, { status: 'checking', result: null, message: '', progress: null });
      applyStatus({ light: 'checking', currentVersion: document.getElementById('app-version')?.textContent?.replace(/^v/i, '') });
      render();
      try {
        state.result = await ops.checkAppUpdate();
        state.status = 'ready';
        const result = state.result || {};
        applyStatus({ ...result, light: versionLight(result, true) });
      } catch (error) {
        state.status = 'error';
        state.message = t('system.update.error', { message: error.message });
        applyStatus({ light: 'unknown', error: error.message });
      }
      render();
    }

    async function downloadAppUpdate() {
      Object.assign(state, { status: 'downloading', message: '', progress: null });
      render();
      try {
        const result = await ops.downloadAppUpdate();
        state.status = 'ready';
        state.message = result.upToDate
          ? t('system.update.latest', { version: result.version })
          : t('system.update.downloaded', { path: result.path });
      } catch (error) {
        state.status = 'error';
        state.message = t('system.update.error', { message: error.message });
      }
      render();
    }

    function formatBytes(value) {
      const bytes = Number(value) || 0;
      if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    }

    document.getElementById('app-version-wrap')?.addEventListener('click', () => {
      const light = document.getElementById('app-version-wrap')?.dataset?.light;
      if (light === 'red') openAppUpdatePanel();
      else checkAppUpdate();
    });
    document.getElementById('app-check-update')?.addEventListener('click', () => checkAppUpdate());
    document.getElementById('app-download-update')?.addEventListener('click', () => downloadAppUpdate());

    return {
      applyStatus,
      applyProgress(value) {
        state.progress = value;
        render();
      },
      render,
    };
  }

  const api = { createAppUpdate };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.OpenBrowserAppUpdate = api;
})();
