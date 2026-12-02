'use strict';

const { trayIconImage } = require('./desktop-chrome');

function closeActionStrings(locale) {
  const zh = /^zh/i.test(String(locale || ''));
  if (zh) {
    return {
      message: '最小化到托盘，还是退出程序？',
      minimize: '最小化到托盘',
      quit: '退出程序',
      remember: '记住我的选择',
      trayShow: '显示主窗口',
      trayQuit: '退出 OpenBrowser',
      trayTooltip: 'OpenBrowser 正在后台运行，点击恢复主窗口',
    };
  }
  return {
    message: 'Minimize to tray, or quit?',
    minimize: 'Minimize to tray',
    quit: 'Quit',
    remember: 'Remember my choice',
    trayShow: 'Show OpenBrowser',
    trayQuit: 'Quit OpenBrowser',
    trayTooltip: 'OpenBrowser is running in the background — click to restore',
  };
}

function createWindowTray({ app, dialog, Menu, nativeImage, Tray, showMainWindow,
  platform = process.platform, warn = console.warn }) {
  let tray = null;

  function ensureTray() {
    if (tray || platform === 'darwin') return;
    const strings = closeActionStrings(app.getLocale?.());
    const candidate = new Tray(trayIconImage(nativeImage, platform));
    try {
      candidate.setToolTip(strings.trayTooltip);
      candidate.setContextMenu(Menu.buildFromTemplate([
        { label: strings.trayShow, click: () => showMainWindow() },
        { type: 'separator' },
        { label: strings.trayQuit, click: () => app.quit() },
      ]));
      // Windows: left click restores the window, right click opens the menu.
      candidate.on('click', () => showMainWindow());
      tray = candidate;
    } catch (error) {
      try { candidate.destroy(); } catch (_) {}
      throw error;
    }
  }

  function destroyTray() {
    try { tray?.destroy(); } catch (_) {}
    tray = null;
  }

  function hideMainWindowToTray(win) {
    try { ensureTray(); }
    catch (error) {
      warn('[OpenBrowser] tray setup failed; minimizing the window:', error?.message || error);
      win.minimize();
      return;
    }
    win.hide();
  }

  async function askCloseAction(win) {
    const strings = closeActionStrings(app.getLocale?.());
    const { response, checkboxChecked } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: [strings.minimize, strings.quit],
      defaultId: 0,
      cancelId: 1,
      message: strings.message,
      checkboxLabel: strings.remember,
      checkboxChecked: false,
      noLink: true,
    });
    return { mode: response === 0 ? 'tray' : 'exit', remember: Boolean(checkboxChecked) };
  }

  return { ask: askCloseAction, hide: hideMainWindowToTray, destroy: destroyTray };
}

module.exports = { createWindowTray };
