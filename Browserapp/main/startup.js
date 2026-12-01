'use strict';

function createDesktopStartup({ prepare, createWindow, loadSettings, validateRoot, initialize, onReady, onFailure }) {
  const { promise: ready, resolve, reject } = Promise.withResolvers();
  ready.catch(() => {});
  let pending = true;
  const isPending = () => pending;

  function fail(error) {
    if (!pending) return;
    pending = false;
    reject(error);
    onFailure(error);
  }

  return {
    ready,
    async run() {
      if (!pending) return;
      try {
        prepare();
        const settings = loadSettings();
        const windowReady = createWindow().catch(fail);
        const localSettings = await settings;
        if (!pending) return;
        const root = await validateRoot(localSettings.profileDataRoot);
        if (!pending) return;
        if (!root.ok) throw new Error(root.message);
        await Promise.all([windowReady, initialize(localSettings, isPending)]);
      } catch (error) {
        fail(error);
      }
      if (!pending) return;
      pending = false;
      resolve();
      onReady();
    },
    cancel() {
      if (!pending) return;
      pending = false;
      reject(Object.assign(new Error('应用正在退出'), { code: 'APP_SHUTTING_DOWN' }));
    },
  };
}

module.exports = { createDesktopStartup };
