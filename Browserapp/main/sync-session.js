'use strict';

function createSyncSession({ getEngine, getController, sanitizeIds, tile, syncTabs, color, emit, isQuitting }) {
  let selection = [];
  let activeIds = [];
  let queue = Promise.resolve();
  let starting = false;

  function snapshot() {
    return { active: activeIds.length > 0, master: activeIds[0] ?? null, selected: [...selection] };
  }

  function publish(extra) {
    const state = snapshot();
    emit({ type: 'sync-state', ...state, ...extra });
    return state;
  }

  function enqueue(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  function enqueueStart(operation) {
    if (starting) return Promise.reject(new Error('同步操作正在执行，请稍候'));
    starting = true;
    return enqueue(operation).finally(() => { starting = false; });
  }

  function assertOpen() {
    if (isQuitting()) throw new Error('应用正在退出，无法启动同步');
  }

  async function startNow(ids, options) {
    assertOpen();
    const engine = getEngine();
    let selected = ids || selection;
    if (selected.length < 2) {
      selected = engine.runningWithCdp([...engine.running.keys()]).map(entry => entry.id);
      if (selected.length >= 2) {
        emit({ type: 'sync-notice', message: '未选择环境，已自动纳入全部运行中的环境进行同步' });
      }
    }
    if (selected.length < 2) throw new Error('请至少选择两个运行中的浏览器环境');
    const assertRunning = () => {
      assertOpen();
      if (engine.runningWithCdp(selected).length !== selected.length) {
        throw new Error('选中的窗口已关闭或无法同步，请重新选择');
      }
    };
    assertRunning();
    const controller = getController();
    if (options.settings) controller.updateSettings(options.settings);
    if (options.tile !== false) {
      await tile(selected, options.cascade === true);
      assertRunning();
    }
    const tabs = await syncTabs(selected);
    assertRunning();
    try {
      await controller.start(selected);
      assertOpen();
    } catch (error) {
      try { await stopNow(); }
      catch (cleanupError) { console.warn('[sync] startup cleanup failed:', cleanupError?.message || cleanupError); }
      throw error;
    }
    selection = selected;
    activeIds = selected;
    let colorError;
    try { await color('apply'); }
    catch (error) { colorError = error; }
    if (activeIds !== selected) throw new Error('同步会话已结束，请重新选择窗口');
    if (colorError) {
      const message = `同步已启动，主控窗口配色未应用：${colorError.message || colorError}`;
      emit({ type: 'sync-warning', action: 'master-color', message, channel: 'local:error', payload: message });
    }
    return { success: true, ...tabs, state: publish() };
  }

  async function stopNow() {
    await getController()?.stop();
    activeIds = [];
    try { await color('reset'); }
    catch (error) { console.warn('[sync] reset-color failed:', error?.message || error); }
    return { success: true, state: publish() };
  }

  return {
    snapshot,
    setSelection(ids) {
      selection = sanitizeIds(ids);
      return publish();
    },
    includes(id) { return activeIds.includes(id); },
    start(ids, options = {}) {
      const selected = ids === undefined ? undefined : sanitizeIds(ids);
      return enqueueStart(() => startNow(selected, options));
    },
    stop() { return enqueue(stopNow); },
    restart() {
      return enqueueStart(async () => {
        await stopNow();
        return startNow(undefined, {});
      });
    },
    remove(ids) {
      const removed = new Set(ids);
      return enqueue(async () => {
        selection = selection.filter(id => !removed.has(id));
        if (activeIds.some(id => removed.has(id))) await stopNow();
        else publish();
      });
    },
    handle(value) {
      emit(value);
      if (activeIds.length && (value.type === 'sync-disconnected' || (value.type === 'live-sync' && value.active === false))) {
        activeIds = [];
        publish({ reason: value.type });
      }
    },
  };
}

module.exports = { createSyncSession };
