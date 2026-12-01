'use strict';

const { existsSync } = require('node:fs');
const { join } = require('node:path');

const assets = join(__dirname, '..', 'assets');
const pixelLogo = join(assets, 'logo-pixel.png');
const pngLogo = join(assets, 'logo.png');
const macLogo = join(assets, 'logo.icns');
const windowsLogo = join(assets, 'logo.ico');

function rasterIconPath(exists) {
  return [pixelLogo, pngLogo].find(file => exists(file)) ?? windowsLogo;
}

function windowIconPath(platform = process.platform, exists = existsSync) {
  return platform === 'darwin' && exists(macLogo) ? macLogo : rasterIconPath(exists);
}

function trayIconImage(nativeImage, platform = process.platform, exists = existsSync) {
  const image = nativeImage.createFromPath(rasterIconPath(exists));
  return platform === 'win32' && !image.isEmpty() ? image.resize({ width: 16, height: 16 }) : image;
}

function applyDockIcon(dock, exists = existsSync, warn = console.warn) {
  for (const file of [pixelLogo, pngLogo, macLogo]) {
    try {
      if (!exists(file)) continue;
      dock.setIcon(file);
      return;
    } catch (error) {
      warn('OpenBrowser Dock icon could not be applied:', error.message);
    }
  }
}

function windowBackground(colorMode) {
  return colorMode === 'dark' ? '#0c111b' : '#ffffff';
}

function mainWindowBounds(workArea) {
  const minWidth = 960;
  const minHeight = 680;
  if (!workArea?.width || !workArea.height) return { width: 1280, height: 860, minWidth, minHeight };

  // Leave visible desktop space around the workbench and give the default profile columns room on smaller displays.
  const preferredWidth = Math.max(1240, Math.round(workArea.width * 0.84));
  const availableWidth = Math.max(minWidth, workArea.width - 24);
  const width = Math.min(workArea.width, availableWidth, preferredWidth, 1920);
  const height = Math.min(workArea.height, 1280, Math.max(minHeight, Math.round(workArea.height * 0.90)));
  return {
    x: workArea.x + Math.floor((workArea.width - width) / 2),
    y: workArea.y + Math.floor((workArea.height - height) / 2),
    width,
    height,
    minWidth: Math.min(width, minWidth),
    minHeight: Math.min(height, minHeight),
  };
}

// Keep themeId in the IPC callback contract; native chrome follows color mode only.
function applyWindowChrome(win, _themeId, colorMode, platform = process.platform) {
  if (!win || win.isDestroyed()) return;
  // Keep the window opaque even when the platform supports native backdrops.
  try { win.setBackgroundColor(windowBackground(colorMode)); } catch (_) {}
  if (platform === 'darwin') {
    try { win.setVibrancy?.(null); } catch (_) {}
  } else if (platform === 'win32') {
    try { win.setBackgroundMaterial?.('none'); } catch (_) {}
  }
}

module.exports = { applyDockIcon, applyWindowChrome, mainWindowBounds, trayIconImage, windowBackground, windowIconPath };
