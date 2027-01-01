'use strict';

const assert = require('assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('node:events');
const { BrowserEngine } = require('../../engine');
const { createQuitCleanup } = require('../../main/quit-cleanup');
const { drainOwnedBrowsers } = require('../../main/quit-browser-drain');
const {
  acquireProfileLock,
  updateProfileLock,
  releaseProfileLock,
  isProfileLockOwner,
  isPidAlive,
  lockPath,
} = require('../../automation/isolation');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let fixtureDataRoot;

function makeEngine() {
  const engine = Object.create(BrowserEngine.prototype);
  engine.profileDataRootPath = fixtureDataRoot;
  engine.running = new Map();
  engine.starting = new Map();
  engine.stopping = new Map();
  engine.lifecycleGenerations = new Map();
  engine.lifecycleStopRequests = new Map();
  engine.stopAllPromise = null;
  engine.stopAllInProgress = false;
  engine.profiles = new Map();
  // These unit fixtures do not launch OS processes. Model a completed helper
  // drain explicitly; the unknown-scan case below overrides this and verifies
  // that production cleanup retains the lock when process inspection fails.
  engine.drainProfileHelpers = async () => ({ known: true, pids: [], attempts: 1, timedOut: false });
  engine.emit = () => {};
  engine.sanitizeProfile = (value) => ({ ...value });
  engine.restoreStoredProxyCredentials = (value) => value;
  engine.publicRunning = (id) => ({
    id,
    running: Boolean(engine.running.get(id) && !engine.running.get(id).cleanedUp && !engine.running.get(id).stopping),
  });
  return engine;
}

async function testStateRecovery() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbrowser-engine-state-'));
  const app = { getPath: (name) => (name === 'userData' ? root : '') };
  const stateFile = path.join(root, 'openbrowser-engine.json');
  const profile = {
    id: 'recovered-env', name: 'Recovered environment', browser: 'Google Chrome',
    networkMode: 'proxy', proxy: 'socks5://recover-user:recover-pass@proxy.test:1080',
    platform: { type: 'other', startUrl: 'https://example.com/' },
  };
  try {
    await fs.writeFile(stateFile, '{broken json', 'utf8');
    await fs.writeFile(stateFile + '.bak', JSON.stringify({ version: 1, profiles: [profile] }), 'utf8');
    const engine = new BrowserEngine(app);
    await engine.init(null);
    assert.strictEqual(engine.profiles.get(profile.id).proxy, profile.proxy, 'valid .bak must recover proxy credentials');
    await engine.flushPersistence();
    const persisted = engine.usingSqlite
      ? JSON.parse(engine.dumpToJson())
      : JSON.parse(await fs.readFile(stateFile, 'utf8'));
    assert.strictEqual(persisted.profiles[0].proxy, profile.proxy, 'recovered state must be rewritten durably');
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

function deadPid() {
  let candidate = Math.max(100000, process.pid + 100000);
  while (isPidAlive(candidate)) candidate += 1;
  return candidate;
}

async function testProfileLockRecovery() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbrowser-profile-lock-'));
  const profileRoot = path.join(root, 'env-a');
  const otherRoot = path.join(root, 'env-other');
  const file = lockPath(profileRoot);
  const stale = {
    profileId: 'env-a',
    profileRoot: path.resolve(profileRoot),
    pid: deadPid(),
    token: 'stale-token',
    createdAt: new Date(0).toISOString(),
  };
  try {
    await fs.mkdir(profileRoot, { recursive: true });
    await fs.writeFile(file, JSON.stringify(stale), 'utf8');
    const recovered = await acquireProfileLock(profileRoot, { profileId: 'env-a' });
    assert.strictEqual(recovered.profileId, 'env-a');
    assert.strictEqual(path.resolve(recovered.profileRoot), path.resolve(profileRoot));
    assert.strictEqual(await releaseProfileLock(profileRoot, recovered), true);
    assert.strictEqual(await fs.stat(file).then(() => true, () => false), false, 'recovered lock must be released');

    await fs.writeFile(file, JSON.stringify({ ...stale, profileRoot: path.resolve(otherRoot) }), 'utf8');
    await assert.rejects(
      acquireProfileLock(profileRoot, { profileId: 'env-a' }),
      (error) => error.code === 'PROFILE_LOCK_UNRECOVERABLE',
    );
    assert.strictEqual(await fs.readFile(file, 'utf8'), JSON.stringify({ ...stale, profileRoot: path.resolve(otherRoot) }), 'foreign lock must be retained');

    await fs.writeFile(file, '{broken lock', 'utf8');
    await assert.rejects(
      acquireProfileLock(profileRoot, { profileId: 'env-a' }),
      (error) => error.code === 'PROFILE_LOCK_UNRECOVERABLE',
    );
    assert.strictEqual(await fs.readFile(file, 'utf8'), '{broken lock', 'corrupt lock must be retained');
    await fs.rm(file, { force: true });

    const guard = `${file}.guard`;
    await fs.mkdir(guard, { recursive: true });
    await fs.writeFile(path.join(guard, 'owner.json'), JSON.stringify({
      profileId: 'env-a',
      profileRoot: path.resolve(profileRoot),
      pid: deadPid(),
    }), 'utf8');
    const recoveredAfterGuard = await acquireProfileLock(profileRoot, { profileId: 'env-a' });
    assert.ok(recoveredAfterGuard.token);
    assert.strictEqual(await releaseProfileLock(profileRoot, recoveredAfterGuard), true);

    // A crash between legacy guard mkdir() and owner.json write must no longer
    // deadlock the profile. The unknown guard is retained because no PID can be
    // safely verified, while the new atomic lock remains usable.
    await fs.mkdir(guard, { recursive: true });
    const recoveredAfterEmptyGuard = await acquireProfileLock(profileRoot, { profileId: 'env-a' });
    assert.ok(recoveredAfterEmptyGuard.token);
    assert.strictEqual(await releaseProfileLock(profileRoot, recoveredAfterEmptyGuard), true);
    assert.strictEqual(await fs.stat(guard).then(() => true, () => false), true, 'unknown legacy guard must not be deleted');
    await fs.rm(guard, { recursive: true, force: true });

    const live = await acquireProfileLock(profileRoot, { profileId: 'env-a' });
    await assert.rejects(
      acquireProfileLock(profileRoot, { profileId: 'env-a' }),
      (error) => error.code === 'PROFILE_LOCKED' && error.lock?.pid === process.pid,
    );
    assert.strictEqual(await releaseProfileLock(profileRoot, live), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function testBrowserPidPreventsRecovery() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbrowser-browser-lock-'));
  const profileRoot = path.join(root, 'env-browser-live');
  const file = lockPath(profileRoot);
  const electronDeadPid = deadPid();
  const browserDeadPid = deadPid();
  try {
    const owner = await acquireProfileLock(profileRoot, { profileId: 'env-browser-live' });
    assert.strictEqual(owner.browserPid, null, 'new locks must be fail-closed before browser pid binding');
    const bound = await updateProfileLock(profileRoot, owner, {
      browserPid: process.pid,
      browserProfileRoot: path.resolve(profileRoot),
      browserExecutable: process.execPath,
    });
    assert.strictEqual(bound.browserPid, process.pid, 'lock must record the Chromium child pid');
    assert.strictEqual(bound.pid, process.pid, 'top-level pid must remain the Electron owner pid');
    assert.strictEqual(await updateProfileLock(profileRoot, { ...bound, token: 'wrong-token' }, { browserPid: browserDeadPid }), false);
    assert.strictEqual(JSON.parse(await fs.readFile(file, 'utf8')).browserPid, process.pid, 'foreign update must not overwrite lock');
    assert.strictEqual(await releaseProfileLock(profileRoot, bound), true);

    // Simulate a crash after lock creation but before spawn() returned a child
    // pid. Process-list inspection proves no browser owns this profile, so the
    // pending lock is recoverable instead of becoming a permanent tombstone.
    const pending = {
      profileId: 'env-browser-live',
      profileRoot: path.resolve(profileRoot),
      pid: electronDeadPid,
      browserPid: null,
      token: 'pending-owner',
      createdAt: new Date(0).toISOString(),
    };
    await fs.writeFile(file, JSON.stringify(pending), 'utf8');
    const recoveredPending = await acquireProfileLock(profileRoot, { profileId: 'env-browser-live' });
    assert.ok(recoveredPending.token, 'pending lock with no live browser must be recoverable');
    assert.strictEqual(await releaseProfileLock(profileRoot, recoveredPending), true);

    // Simulate an app restart: the old Electron pid is gone, but its Chromium
    // child is still alive. Recovery must retain the lock and refuse the opener.
    const childStillLive = {
      profileId: 'env-browser-live',
      profileRoot: path.resolve(profileRoot),
      pid: electronDeadPid,
      browserPid: process.pid,
      token: 'old-owner',
      createdAt: new Date(0).toISOString(),
    };
    await fs.writeFile(file, JSON.stringify(childStillLive), 'utf8');
    await assert.rejects(
      acquireProfileLock(profileRoot, { profileId: 'env-browser-live' }),
      (error) => error.code === 'PROFILE_LOCKED' && error.lock?.browserPid === process.pid,
    );
    assert.deepStrictEqual(JSON.parse(await fs.readFile(file, 'utf8')), childStillLive, 'live browser lock must be retained byte-for-byte semantically');

    // Once both recorded owners are definitely gone, the lock remains
    // recoverable for compatibility with normal crash recovery.
    const staleChild = { ...childStillLive, browserPid: browserDeadPid };
    await fs.writeFile(file, JSON.stringify(staleChild), 'utf8');
    const recovered = await acquireProfileLock(profileRoot, { profileId: 'env-browser-live' });
    assert.strictEqual(await releaseProfileLock(profileRoot, recovered), true);

    // A present but malformed browserPid is not safe to recover.
    await fs.writeFile(file, JSON.stringify({ ...staleChild, browserPid: 'unknown' }), 'utf8');
    await assert.rejects(
      acquireProfileLock(profileRoot, { profileId: 'env-browser-live' }),
      (error) => error.code === 'PROFILE_LOCK_UNRECOVERABLE',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function testStartupResourceCleanup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbrowser-startup-cleanup-'));
  const profileRoot = path.join(root, 'env-startup');
  const engine = makeEngine();
  engine.markProfileCleanExit = async () => {};
  engine.clearRunningWatch = () => {};
  let connectionClosed = 0;
  let proxyClosed = 0;
  const profileLock = await acquireProfileLock(profileRoot, { profileId: 'env-startup' });
  const resources = {
    root: profileRoot,
    profileLock,
    child: { exitCode: 0, signalCode: null },
    connection: {
      close() { connectionClosed += 1; },
    },
    proxyForwarder: {
      async close() { proxyClosed += 1; },
    },
  };
  try {
    const first = engine.cleanupStartupResources(resources);
    const second = engine.cleanupStartupResources(resources);
    assert.strictEqual(first, second, 'startup cleanup must be idempotent and share one promise');
    await first;
    assert.strictEqual(connectionClosed, 1);
    assert.strictEqual(proxyClosed, 1);
    assert.strictEqual(await fs.stat(lockPath(profileRoot)).then(() => true, () => false), false, 'startup failure must release profile lock');
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function testCloseFollowsChildExit() {
  for (const [stage, method, timeout] of [
    ['startup', 'Browser.close', 2500], ['chromium', 'Browser.close', 5000], ['firefox', 'browser.close', 5000],
  ]) {
    const engine = makeEngine();
    const child = Object.assign(new EventEmitter(), { exitCode: null });
    const call = [];
    const response = Promise.withResolvers();
    const connection = {
      command(name, params, budget) {
        call.push(name, params, budget, child.listenerCount('exit'));
        child.exitCode = 0;
        child.emit('exit', 0);
        return response.promise;
      },
    };
    if (stage === 'startup') {
      const result = await engine.cleanupStartupResources({ child, connection });
      assert.equal(result.exited, true);
    } else {
      engine.cleanupRunningItem = async (_id, _item, options) => { assert.equal(options.kill, false); };
      const result = await engine._stop('close-fixture', { child, engine: stage, cdpConnection: connection, bidiConnection: connection });
      assert.equal(result.graceful, true);
    }
    assert.deepEqual(call, [method, {}, timeout, 1], 'the exit listener is registered before sending the bounded close request');
    assert.equal(child.listenerCount('exit'), 0);
    response.reject(new Error('transport closed before acknowledgement'));
  }

  const engine = makeEngine();
  engine.waitForChildExit = () => assert.fail('do not wait for a graceful exit without an owned connection');
  engine.cleanupRunningItem = async (_id, _item, options) => { assert.equal(options.kill, true); };
  const result = await engine._stop('close-fixture', { child: { exitCode: null }, port: 23456 });
  assert.equal(result.graceful, false);
}

async function testCleanupFailsClosedWhenChildSurvives() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbrowser-fail-closed-'));
  const profileRoot = path.join(root, 'env-live-child');
  const engine = makeEngine();
  engine.emit = () => {};
  engine.markProfileCleanExit = async () => {};
  const profile = { id: 'env-live-child' };
  const profileLock = await acquireProfileLock(profileRoot, { profileId: profile.id });
  const child = {
    pid: null,
    exitCode: null,
    signalCode: null,
    once() {},
    removeListener() {},
  };
  const item = {
    child,
    pid: null,
    profile,
    root: profileRoot,
    profileLock,
    cleanedUp: false,
    stopping: false,
    cleanupPromise: null,
  };
  engine.running.set(profile.id, item);
  try {
    await assert.rejects(
      engine.cleanupRunningItem(profile.id, item, { waitForExit: true, exitTimeout: 10 }),
      (error) => error.code === 'BROWSER_EXIT_UNCONFIRMED',
    );
    assert.strictEqual(item.cleanupPromise, null, 'failed cleanup promise must be cleared for an explicit retry');
    assert.strictEqual(item.cleanedUp, false, 'failed cleanup must not claim the item is cleaned');
    assert.strictEqual(item.stopping, true, 'failed cleanup must remain visibly stopping');
    assert.strictEqual(await fs.stat(lockPath(profileRoot)).then(() => true, () => false), true, 'unconfirmed child must retain profile lock');
    assert.strictEqual(engine.running.get(profile.id), item, 'unconfirmed child must remain in running map');
    await assert.rejects(
      engine.start(profile),
      (error) => error.code === 'BROWSER_EXIT_UNCONFIRMED',
      'restart must remain blocked while child exit is unconfirmed',
    );

    child.exitCode = 137;
    const retried = await engine.stop(profile.id);
    assert.strictEqual(retried.running, false, 'confirmed exit must allow public stop retry');
    assert.strictEqual(await fs.stat(lockPath(profileRoot)).then(() => true, () => false), false, 'confirmed exit may release profile lock');
    assert.strictEqual(engine.running.has(profile.id), false, 'confirmed exit may remove running item');
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function testStopAllDrainsLateRestart() {
  const engine = makeEngine();
  const calls = [];
  engine.running.set('first-env', { cleanedUp: false, stopping: false });
  engine._stop = async (id, item) => {
    calls.push(id);
    item.stopping = true;
    await sleep(5);
    if (engine.running.get(id) === item) engine.running.delete(id);
    item.cleanedUp = true;
    if (id === 'first-env') engine.running.set('late-restart', { cleanedUp: false, stopping: false });
    return { id, running: false, graceful: true };
  };
  await engine.stopAll();
  assert.deepStrictEqual(calls, ['first-env', 'late-restart'], 'stopAll must drain a restart queued during cleanup');
  assert.strictEqual(engine.running.size, 0);
  assert.strictEqual(engine.starting.size, 0);
  assert.strictEqual(engine.stopping.size, 0);
}

async function testStopCancelsInFlightStart() {
  const engine = makeEngine();
  const profile = { id: 'cancel-start', name: 'Cancel start' };
  let releasePrepare;
  const prepareGate = new Promise((resolve) => { releasePrepare = resolve; });
  let enteredPrepare;
  const preparing = new Promise((resolve) => { enteredPrepare = resolve; });
  engine._start = async (raw, generation) => {
    enteredPrepare();
    await prepareGate;
    engine.assertStartGenerationActive(raw.id, generation);
    engine.running.set(raw.id, {
      profile: raw,
      lifecycleGeneration: generation,
      cleanedUp: false,
      stopping: false,
    });
    return engine.publicRunning(raw.id);
  };

  const starting = engine.start(profile);
  await preparing;
  const stopping = engine.stop(profile.id);
  releasePrepare();
  await assert.rejects(starting, (error) => error.code === 'BROWSER_START_CANCELLED');
  const stopped = await stopping;
  assert.strictEqual(stopped.running, false, 'stop during startup must converge to stopped');
  assert.strictEqual(engine.running.size, 0);
  assert.strictEqual(engine.starting.size, 0);
  assert.strictEqual(engine.stopping.size, 0);
  assert.strictEqual(engine.lifecycleStopRequests.size, 0, 'cancel request must be cleared after stop');
}

async function testLateOldGenerationExitIsolation() {
  const engine = makeEngine();
  const oldItem = { lifecycleGeneration: 1, cleanupPromise: null };
  const newItem = { lifecycleGeneration: 2, cleanupPromise: null };
  engine.running.set('generation-env', newItem);
  const newStop = new Promise(() => {});
  newStop.lifecycleItem = newItem;
  newStop.lifecycleGeneration = 2;
  engine.stopping.set('generation-env', newStop);
  let cleanupOptions = null;
  engine.cleanupRunningItem = async (_id, item, options) => {
    assert.strictEqual(item, oldItem);
    cleanupOptions = options;
    return { id: 'generation-env', running: false };
  };

  await engine.handleBrowserGone('generation-env', oldItem, 'late-old-exit');
  assert.strictEqual(engine.running.get('generation-env'), newItem, 'old exit must not remove the new generation');
  assert.strictEqual(engine.stopping.get('generation-env'), newStop, 'old exit must not replace the new stop barrier');
  assert.strictEqual(cleanupOptions.emitStatus, false, 'old generation must not emit current status');
}

async function testLateExitWhileReplacementStarts() {
  const engine = makeEngine();
  const oldItem = { lifecycleGeneration: 1, cleanupPromise: null };
  const replacementStart = new Promise(() => {});
  replacementStart.lifecycleGeneration = 2;
  engine.lifecycleGenerations.set('replacement-env', 2);
  engine.starting.set('replacement-env', replacementStart);
  let cleanupOptions = null;
  engine.cleanupRunningItem = async (_id, item, options) => {
    assert.strictEqual(item, oldItem);
    cleanupOptions = options;
    return { id: 'replacement-env', running: false };
  };

  await engine.handleBrowserGone('replacement-env', oldItem, 'late-exit-during-restart');
  assert.strictEqual(engine.starting.get('replacement-env'), replacementStart, 'old exit must not disturb replacement start');
  assert.strictEqual(engine.stopping.has('replacement-env'), false, 'old exit must not install a stop barrier for replacement start');
  assert.strictEqual(cleanupOptions.emitStatus, false, 'old exit must stay silent while replacement starts');
}

async function withRestartFixture(run) {
  const data = await fs.mkdtemp(path.join(fixtureDataRoot, 'restart-'));
  try {
    const engine = new BrowserEngine({ getPath: () => data });
    const id = 'restart';
    const profile = engine.sanitizeProfile({ id, name: id, engine: 'firefox', advanced: { saveIndexedDB: false } });
    const candidate = { ...profile, engine: 'chromium' };
    engine.profiles.set(id, candidate);
    engine.lifecycleGenerations.set(id, 1);
    const root = engine.profileRoot(id);
    const profileLock = await acquireProfileLock(root, { profileId: id, lifecycleGeneration: 1 });
    const item = { root, profileLock, profile, engine: 'firefox', lifecycleGeneration: 1, child: { exitCode: 0 } };
    engine.running.set(id, item);
    const firefoxData = path.join(root, 'storage', 'default', 'https+++fixture.invalid', 'idb', 'record');
    const chromiumData = path.join(root, 'Default', 'IndexedDB', 'record');
    for (const file of [firefoxData, chromiumData]) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'fixture');
    }
    engine.drainProfileHelpers = async () => ({ known: true, pids: [] });
    await run({ engine, id, item, candidate, root, profileLock, firefoxData, chromiumData });
  } finally {
    await fs.rm(data, { recursive: true, force: true });
  }
}

async function testQueuedRestartWaitsForRetention(cancelQueued) {
  await withRestartFixture(async ({ engine, id, item, candidate, root, profileLock, firefoxData, chromiumData }) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const trace = [];
    engine.on(event => {
      if (event.type === 'profile-stop-progress' && event.phase === 'done') trace.push('stop-complete');
      if (event.type === 'profile-start-progress' && event.phase === 'prepare') trace.push('launch-active');
    });
    engine.drainProfileHelpers = async () => {
      trace.push('drain');
      entered.resolve();
      await release.promise;
      return { known: true, pids: [] };
    };
    const retain = engine.enforceDataRetention.bind(engine);
    engine.enforceDataRetention = async (...args) => {
      assert.equal(args[2], 'firefox', 'old engine owns the on-disk retention rules');
      assert.ok(isProfileLockOwner(root, profileLock), 'retention runs under the old token');
      trace.push('retain');
      return retain(...args);
    };
    item.proxyForwarder = { close: async () => { trace.push('close'); } };
    engine._start = async (_raw, generation) => {
      trace.push('replacement');
      assert.equal(generation, 2);
      assert.equal(engine.lifecycleGenerations.get(id), 2);
      assert.ok(item.cleanedUp);
      await assert.rejects(fs.access(lockPath(root)), { code: 'ENOENT' });
      await assert.rejects(fs.access(firefoxData), { code: 'ENOENT' });
      assert.equal(await fs.readFile(chromiumData, 'utf8'), 'fixture');
      return { running: true };
    };

    const stop = engine.stop(id);
    void stop.catch(() => {});
    await entered.promise;
    const restart = engine.start(candidate);
    void restart.catch(() => {});
    const cancel = cancelQueued ? engine.stop(id) : null;
    void cancel?.catch(() => {});
    try {
      assert.equal(engine.lifecycleGenerations.get(id), 1, 'queued start must not take ownership');
      assert.ok(isProfileLockOwner(root, profileLock));
      assert.equal(await fs.readFile(firefoxData, 'utf8'), 'fixture');
      assert.deepEqual(trace, ['drain']);
      release.resolve();
      assert.equal((await stop).running, false);
      if (cancelQueued) {
        await assert.rejects(restart, { code: 'BROWSER_START_CANCELLED' });
        assert.equal((await cancel).running, false);
        assert.equal(engine.lifecycleGenerations.get(id), 1, 'a canceled reservation is never an owner');
        assert.deepEqual(trace, ['drain', 'close', 'retain', 'stop-complete']);
      } else {
        assert.equal((await restart).running, true);
        assert.deepEqual(trace, ['drain', 'close', 'retain', 'stop-complete', 'launch-active', 'replacement']);
      }
      assert.ok(item.cleanedUp);
      await assert.rejects(fs.access(lockPath(root)), { code: 'ENOENT' });
      assert.equal(engine.lifecycleStopRequests.size, 0);
    } finally {
      release.resolve();
      await Promise.allSettled([stop, restart, cancel]);
    }
  });
}

async function testRestartIntent() {
  for (const outcome of ['close', 'stop-all', 'restart', 'failed-close']) {
    const engine = makeEngine();
    const id = `restart-${outcome}`;
    const original = { id, name: 'Before close' };
    const item = { lifecycleGeneration: 1 };
    engine.profiles.set(id, original);
    engine.running.set(id, item);
    engine.profileForEdit = id => ({ profile: engine.profiles.get(id) });
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let closes = 0, launches = 0;
    engine._stop = async (_id, current) => {
      assert.equal(current, item);
      closes++;
      current.stopping = true;
      entered.resolve();
      await release.promise;
      if (outcome === 'failed-close') return { running: true, cleanupBlocked: true };
      engine.profiles.set(id, { ...original, name: 'Saved during close' });
      engine.running.delete(id);
      return { id, running: false };
    };
    engine.start = async profile => {
      launches++;
      assert.equal(profile.name, 'Saved during close');
      return { running: true };
    };

    const restart = engine.restart(id);
    const expectedError = outcome === 'failed-close' ? 'BROWSER_EXIT_UNCONFIRMED' : 'BROWSER_START_CANCELLED';
    const receipt = outcome === 'restart' ? restart : assert.rejects(restart, { code: expectedError });
    await entered.promise;
    assert.equal(launches, 0);
    const next = outcome === 'close' ? engine.stop(id) : outcome === 'stop-all' ? engine.stopAll()
      : outcome === 'restart' ? engine.restart(id) : null;
    release.resolve();
    await Promise.all([receipt, next]);
    assert.equal(closes, 1);
    assert.equal(launches, outcome === 'restart' ? 1 : 0);
    assert.equal(engine.restarting.size, 0);
  }
}

async function testRestartCannotBypassFailedRetention() {
  await withRestartFixture(async ({ engine, id, item, candidate, root, profileLock, firefoxData, chromiumData }) => {
    const retain = engine.enforceDataRetention.bind(engine);
    const failure = Object.assign(new Error('temporary retention failure'), { code: 'EBUSY' });
    let blocked = true;
    let attempts = 0;
    engine.enforceDataRetention = async (...args) => { attempts++; if (blocked) throw failure; return retain(...args); };
    let launched = 0;
    engine._start = async () => { launched++; return { running: true }; };
    await assert.rejects(engine.stop(id), error => error === failure);
    await assert.rejects(engine.start(candidate), error => error === failure);
    assert.equal(launched, 0);
    assert.equal(attempts, 2);
    assert.equal(engine.running.get(id), item);
    assert.equal(engine.lifecycleGenerations.get(id), 1);
    assert.ok(isProfileLockOwner(root, profileLock));
    assert.equal(await fs.readFile(firefoxData, 'utf8'), 'fixture');

    blocked = false;
    const rm = fs.rm, lockFile = lockPath(root);
    fs.rm = async (...args) => {
      if (args[0] === lockFile) throw Object.assign(new Error('temporary lock release failure'), { code: 'EBUSY' });
      return rm(...args);
    };
    try {
      await assert.rejects(engine.start(candidate), { code: 'PROFILE_LOCK_RELEASE_FAILED' });
      assert.equal(launched, 0);
      assert.equal(attempts, 3);
      assert.ok(isProfileLockOwner(root, profileLock));
      await assert.rejects(fs.access(firefoxData), { code: 'ENOENT' });
    } finally { fs.rm = rm; }
    assert.equal((await engine.start(candidate)).running, true);
    assert.equal(launched, 1);
    assert.equal(attempts, 3, 'a lock release retry does not repeat successful retention');
    assert.ok(item.cleanedUp);
    await assert.rejects(fs.access(lockPath(root)), { code: 'ENOENT' });
    await assert.rejects(fs.access(firefoxData), { code: 'ENOENT' });
    assert.equal(await fs.readFile(chromiumData, 'utf8'), 'fixture');
  });
}

async function testStopAllBoundsHungEnvironment() {
  const engine = makeEngine();
  engine.stopAllItemTimeoutMs = 35;
  const stop = engine.stop.bind(engine);
  const waits = [];
  engine.stop = id => { waits.push(id); return stop(id); };
  engine.starting.set('hung-start', new Promise(() => {}));
  engine.running.set('hung-env', { cleanedUp: false, stopping: false });
  engine.running.set('fast-env', { cleanedUp: false, stopping: false });
  engine._stop = async (id, item) => {
    item.stopping = true;
    if (id === 'hung-env') return new Promise(() => {});
    engine.running.delete(id);
    item.cleanedUp = true;
    return { id, running: false };
  };

  const startedAt = Date.now();
  const result = await engine.stopAll();
  assert.strictEqual(waits.filter(id => id === 'hung-env').length, 1, 'do not wait again on the same unresolved stop');
  assert.strictEqual(waits.filter(id => id === 'hung-start').length, 1, 'do not reattach to a stuck launch');
  assert.ok(result.remaining.includes('hung-start'));
  assert.ok(Date.now() - startedAt < 500, 'one hung environment must not hang stopAll');
  assert.strictEqual(engine.running.has('fast-env'), false, 'healthy environments must still stop');
  assert.strictEqual(engine.running.has('hung-env'), true, 'timed-out environment remains visible for diagnostics');
  assert.ok(result.remaining.includes('hung-env'));
  assert.ok(result.errors.some((message) => message.includes('Timed out stopping browser environment hung-env')));
}

async function testStopAllAccountsForLateCompletion() {
  const engine = makeEngine();
  const gate = Promise.withResolvers();
  engine.stopAllItemTimeoutMs = 50;
  engine.running.set('late-stop', {});
  engine._stop = async id => {
    await gate.promise;
    engine.running.delete(id);
  };
  engine.startPageServer = {
    server: {},
    async stop() {
      const stopping = engine.stopping.get('late-stop');
      assert.ok(stopping);
      gate.resolve();
      await stopping;
    },
  };
  const result = await engine.stopAll();
  assert.equal(engine.running.size, 0);
  assert.equal(engine.stopping.size, 0);
  assert.deepStrictEqual(result.remaining, []);
  assert.equal(result.stopped, true);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /Timed out stopping browser environment late-stop/);
}

async function testStopAllRetriesReplacementsAfterTimeout() {
  const engine = makeEngine();
  engine.stopAllItemTimeoutMs = 50;
  const first = {}, replacement = {}, stuck = new Promise(() => {});
  const attempts = [];
  engine.running.set('same-id', first);
  engine.stop = async id => {
    const item = engine.running.get(id);
    attempts.push(item);
    if (item === first) {
      // Another owner appears before the deadline for the first one.
      await Promise.resolve();
      engine.running.set(id, replacement);
      return stuck;
    }
    engine.running.delete(id);
    return { running: false };
  };
  const result = await engine.stopAll();
  assert.equal(result.stopped, true);
  assert.equal(attempts.length, 2);
  assert.strictEqual(attempts[0], first);
  assert.strictEqual(attempts[1], replacement);
  assert.deepStrictEqual(result.remaining, []);
  assert.ok(result.errors.some(message => message.includes('Timed out stopping browser environment same-id')));
}

async function testAppQuitCleanupContract() {
  const source = await fs.readFile(path.join(__dirname, '..', '..', 'main.js'), 'utf8');
  assert.ok(source.includes("app.on('window-all-closed'"), 'closing the final control window must enter application shutdown');
  assert.ok(!source.includes("if (process.platform !== 'darwin' && !quitting) app.quit();"), 'macOS final-window close must not bypass browser cleanup');

  const running = new Map([['still-owned', { pid: 1234, root: '/synthetic/browser' }]]);
  let retries = 0;
  let checks = 0;
  const engine = {
    running,
    async stopAll() { return { stopped: true, remaining: [] }; },
    async stop(id) { assert.equal(id, 'still-owned'); retries++; return { running: false, cleanupBlocked: true }; },
    async drainProfileHelpers(root) { assert.equal(root, '/synthetic/browser'); checks++; },
  };
  const unconfirmed = await drainOwnedBrowsers(engine, { warn() {} });
  assert.equal(retries, 2);
  assert.equal(checks, 1);
  assert.deepStrictEqual(unconfirmed, { stopped: false, remaining: ['still-owned'], errors: [] });
  engine.stop = async id => { running.delete(id); return { running: false }; };
  assert.deepStrictEqual(await drainOwnedBrowsers(engine), { stopped: true, remaining: [], errors: [] });
  engine.stopAll = () => new Promise(() => {});
  const timedOut = await drainOwnedBrowsers(engine, { async timeout(_pending, budget, label) {
    assert.equal(budget, 40000);
    throw Error(label);
  } });
  assert.deepStrictEqual(timedOut, { stopped: false, remaining: [], errors: ['Quit browser drain timed out'] });
}

async function testShutdownRejectsNewAndPendingStarts() {
  const engine = makeEngine();
  engine.beginShutdown();
  engine.beginShutdown();
  assert.throws(() => engine.assertStartGenerationActive('closing-env', 1), { code: 'BROWSER_START_CANCELLED' });
  await assert.rejects(engine.start({ id: 'closing-env', name: 'Closing' }), { code: 'ENGINE_SHUTTING_DOWN' });
  assert.equal((await engine.stopAll()).stopped, true, 'closing still permits resource cleanup');
  assert.equal(engine.stopAllInProgress, false);
  await assert.rejects(engine.start({ id: 'closing-env', name: 'Closing' }), { code: 'ENGINE_SHUTTING_DOWN' });
}

async function testCookieSnapshotCadence() {
  const engine = makeEngine();
  const profile = { id: 'cookie-snapshot', cookies: '[]' };
  const item = { profile, cdpConnection: {}, child: { exitCode: null, signalCode: null } };
  engine.profiles.set(profile.id, profile);
  engine.running.set(profile.id, item);
  engine.assignments = new Map();
  engine.networkInfo = new Map();
  engine.persist = async () => {};
  let reads = 0;
  const closingSnapshot = '[{"name":"during-close","value":"latest"}]';
  const firstSnapshot = Promise.withResolvers();
  engine.exportProfileCookies = async () => ++reads === 1 ? firstSnapshot.promise : closingSnapshot;

  const initialCapture = engine.captureRunningCookies(item);
  assert.strictEqual(engine.captureRunningCookies(item), initialCapture, 'in-flight reads must coalesce');
  const closing = engine.saveClosingCookies(profile.id, item);
  item.stopping = true;
  assert.strictEqual(reads, 1, 'close waits for the active capture before reading again');
  firstSnapshot.resolve('[]');
  assert.strictEqual(await closing, true);
  assert.strictEqual(reads, 2);
  assert.strictEqual(engine.profiles.get(profile.id).cookies, closingSnapshot);
  item.stopping = false;
  await engine.captureRunningCookies(item);
  assert.strictEqual(reads, 2, 'periodic reads honor the snapshot interval');

  const newSnapshot = '[{"name":"set-cookie","value":"updated"}]';
  const refreshed = Promise.withResolvers();
  engine.exportProfileCookies = async () => {
    reads++;
    refreshed.resolve();
    return newSnapshot;
  };
  engine.scheduleCookieChangeCapture(item);
  const scheduled = item.cookieChangeTimer;
  assert.ok(scheduled);
  engine.scheduleCookieChangeCapture(item);
  assert.equal(item.cookieChangeTimer, scheduled, 'a burst shares one pending snapshot');
  const deadline = setTimeout(() => refreshed.reject(new Error('cookie refresh did not run')), 1500);
  try { await refreshed.promise; }
  finally { clearTimeout(deadline); }
  await item.cookieCapture;
  assert.equal(reads, 3, 'a cookie response can refresh before the periodic deadline');
  assert.equal(item.cookieSnapshot, newSnapshot);
  engine.scheduleCookieChangeCapture(item);
  assert.ok(item.cookieChangeTimer);
  engine.clearRunningWatch(item);
  assert.equal(item.cookieChangeTimer, null, 'teardown clears a deferred snapshot');
}

async function testClosingCookieDeadline() {
  const engine = makeEngine();
  engine.networkInfo = new Map();
  engine.assignments = new Map();
  engine.persist = async () => {};
  const profile = { id: 'cookie-close-deadline', cookies: '[]' };
  const cached = '[{"name":"cached","value":"last-complete"}]';
  const item = { profile, cdpConnection: {}, child: { exitCode: null }, cookieSnapshot: cached };
  engine.profiles.set(profile.id, profile);
  engine.running.set(profile.id, item);
  const prior = Promise.withResolvers(), final = Promise.withResolvers();
  const timeouts = [];
  engine.exportProfileCookies = async (_connection, _engine, timeout) => {
    timeouts.push(timeout);
    return timeouts.length === 1 ? prior.promise : final.promise;
  };
  void engine.captureRunningCookies(item);
  item.stopping = true;
  const finished = engine.saveClosingCookies(profile.id, item);
  const releasePrior = setTimeout(() => prior.resolve(''), 50);
  const watchdog = Promise.withResolvers();
  const limit = setTimeout(() => watchdog.reject(new Error('closing waited indefinitely for Cookie reads')), 3000);
  try {
    assert.equal(await Promise.race([finished, watchdog.promise]), true);
    assert.equal(engine.profiles.get(profile.id).cookies, cached);
    assert.equal(timeouts.length, 2);
    assert.ok(timeouts[1] > 0 && timeouts[1] < 1500, 'the fresh capture only receives the remaining budget');
    assert.ok(item.cookieCapture, 'close completed before the stalled final read settled');
    assert.equal(await engine.saveClosingCookies(profile.id, item), false, 'an updated saved profile never waits for an obsolete Cookie snapshot');
    assert.equal(timeouts.length, 2);
  } finally {
    clearTimeout(releasePrior);
    clearTimeout(limit);
    prior.resolve('');
    final.resolve('');
  }
}

async function main() {
  await testCookieSnapshotCadence();
  await testClosingCookieDeadline();
  await testStateRecovery();
  await testProfileLockRecovery();
  await testBrowserPidPreventsRecovery();
  await testStartupResourceCleanup();
  await testCloseFollowsChildExit();
  await testCleanupFailsClosedWhenChildSurvives();
  await testStopAllDrainsLateRestart();
  await testStopCancelsInFlightStart();
  await testLateOldGenerationExitIsolation();
  await testLateExitWhileReplacementStarts();
  await testQueuedRestartWaitsForRetention(false);
  await testQueuedRestartWaitsForRetention(true);
  await testRestartIntent();
  await testRestartCannotBypassFailedRetention();
  await testStopAllBoundsHungEnvironment();
  await testStopAllRetriesReplacementsAfterTimeout();
  await testStopAllAccountsForLateCompletion();
  await testAppQuitCleanupContract();
  await testShutdownRejectsNewAndPendingStarts();
  await testLockReleaseFailureRetainsRunningItem();
  await testStartupResourceCleanupUnknownScan();
  await testRestartRetainsLockWhenProcessScanUnknown();
  await testQuitFlushFailureStillCleansUp();
  const profile = { id: 'lifecycle-env', name: 'Lifecycle environment' };
  const engine = makeEngine();
  let startCount = 0;
  let stopCount = 0;
  let failNextStart = false;

  engine._start = async (raw) => {
    startCount += 1;
    await sleep(20);
    if (failNextStart) {
      failNextStart = false;
      throw new Error('synthetic startup failure');
    }
    engine.running.set(raw.id, { cleanedUp: false, stopping: false });
    return engine.publicRunning(raw.id);
  };
  engine.profiles.set(profile.id, { ...profile, trashed: true });
  await assert.rejects(engine.start(profile), { code: 'PROFILE_INACTIVE' });
  assert.equal(startCount, 0, 'a stale form cannot open a profile in the recycle bin');
  assert.equal(engine.starting.size, 0);
  engine.profiles.set(profile.id, profile);
  const starts = await Promise.all(Array.from({ length: 20 }, () => engine.start(profile)));
  assert.strictEqual(startCount, 1, 'concurrent starts must share one promise');
  assert.ok(starts.every((value) => value.running === true), 'all start callers receive a running result');

  engine._stop = async (id, item) => {
    stopCount += 1;
    item.stopping = true;
    await sleep(30);
    if (engine.running.get(id) === item) engine.running.delete(id);
    item.cleanedUp = true;
    return { id, running: false, graceful: true };
  };
  const stopPromise = engine.stop(profile.id);
  await sleep(5);
  const startAfterStop = engine.start(profile);
  const [stopped, restarted] = await Promise.all([stopPromise, startAfterStop]);
  assert.strictEqual(stopCount, 1, 'one stop must execute one cleanup task');
  assert.strictEqual(startCount, 2, 'restart must happen after the previous stop completes');
  assert.strictEqual(stopped.running, false);
  assert.strictEqual(restarted.running, true);

  const stopResults = await Promise.all([engine.stop(profile.id), engine.stop(profile.id)]);
  assert.strictEqual(stopCount, 2, 'concurrent stops must share one promise');
  assert.ok(stopResults.every((value) => value.running === false));
  assert.strictEqual(engine.running.size, 0);

  // Exercise repeated close/reopen cycles and prove one failed start does not
  // poison the next attempt or leave a lifecycle barrier behind.
  for (let cycle = 1; cycle <= 5; cycle += 1) {
    const started = await engine.start(profile);
    assert.strictEqual(started.running, true, `cycle ${cycle} must start`);
    const stoppedCycle = await engine.stop(profile.id);
    assert.strictEqual(stoppedCycle.running, false, `cycle ${cycle} must stop`);
    assert.strictEqual(engine.running.size, 0, `cycle ${cycle} must clear running map`);
    assert.strictEqual(engine.starting.size, 0, `cycle ${cycle} must clear starting map`);
    assert.strictEqual(engine.stopping.size, 0, `cycle ${cycle} must clear stopping map`);
  }

  failNextStart = true;
  await assert.rejects(engine.start(profile), /synthetic startup failure/);
  assert.strictEqual(engine.running.size, 0, 'failed start must not publish a running item');
  assert.strictEqual(engine.starting.size, 0, 'failed start must clear starting map');
  assert.strictEqual(engine.stopping.size, 0, 'failed start must not leave stopping map');
  const startedAfterFailure = await engine.start(profile);
  assert.strictEqual(startedAfterFailure.running, true, 'start after failure must recover');
  await engine.stop(profile.id);
  assert.strictEqual(engine.running.size, 0);
  assert.strictEqual(engine.starting.size, 0);
  assert.strictEqual(engine.stopping.size, 0);

  process.stdout.write(`LIFECYCLE_SELFTEST_OK concurrent_start=1 start_waits_stop=1 restart_retention=1 cancel_queued_start=1 concurrent_stop=1 restart_cycles=5 failed_start_recovery=1 starts=${startCount} stops=${stopCount}\n`);
}

async function runWithDataRoot() {
  fixtureDataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-lifecycle-fixture-'));
  try { await main(); }
  finally { await fs.rm(fixtureDataRoot, { recursive: true, force: true }); }
}

runWithDataRoot().catch((error) => {
  process.stderr.write((error && error.stack) || String(error));
  process.exitCode = 1;
});


async function testLockReleaseFailureRetainsRunningItem() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbrowser-lock-fail-'));
  const profileRoot = path.join(root, 'env-lock-fail');
  const engine = makeEngine();
  engine.emit = () => {};
  engine.markProfileCleanExit = async () => {};
  const profile = { id: 'env-lock-fail' };
  const _profileLock = await acquireProfileLock(profileRoot, { profileId: profile.id });
  const item = {
    child: { pid: 1234, exitCode: 0, signalCode: null, once() {}, removeListener() {} },
    pid: 1234,
    profile,
    root: profileRoot,
    profileLock: { pid: process.pid, token: 'invalid-token-to-fail-release' },
    cleanedUp: false,
    stopping: false,
    cleanupPromise: null,
  };
  engine.running.set(profile.id, item);
  try {
    await assert.rejects(
      engine.cleanupRunningItem(profile.id, item, { expected: true }),
      (error) => error.code === 'PROFILE_LOCK_RELEASE_FAILED',
    );
    assert.strictEqual(engine.running.get(profile.id), item, 'failed lock release must retain running item in memory');
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function testStartupResourceCleanupUnknownScan() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbrowser-startup-scan-'));
  const profileRoot = path.join(root, 'env-startup-scan');
  const engine = makeEngine();
  const profileLock = await acquireProfileLock(profileRoot, { profileId: 'env-startup-scan' });
  const resources = {
    root: profileRoot,
    profileLock,
    child: { exitCode: 0, signalCode: null },
  };
  const originalDrain = engine.drainProfileHelpers;
  engine.drainProfileHelpers = async () => ({ known: false, pids: [], attempts: 1, timedOut: false });
  try {
    const res = await engine.cleanupStartupResources(resources);
    assert.strictEqual(res.lockReleased, false, 'unknown scan must keep lock');
    assert.strictEqual(res.cleanupBlocked, true, 'unknown scan must block cleanup');
    assert.strictEqual(await fs.stat(lockPath(profileRoot)).then(() => true, () => false), true, 'lock file must be retained');
  } finally {
    engine.drainProfileHelpers = originalDrain;
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function testRestartRetainsLockWhenProcessScanUnknown() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-restart-unknown-'));
  const profileRoot = path.join(root, 'env-restart');
  const profile = { id: 'env-restart' };
  const engine = makeEngine();
  const profileLock = await acquireProfileLock(profileRoot, { profileId: profile.id });
  const previous = { child: { exitCode: 0 }, cleanupFailed: true, root: profileRoot, profileLock };
  engine.running.set(profile.id, previous);
  let launches = 0;
  engine._start = async () => { launches += 1; return { running: true }; };
  engine.drainProfileHelpers = async () => ({ known: false, pids: [] });
  try {
    await assert.rejects(engine.start(profile), (error) => error.code === 'BROWSER_HELPERS_EXIT_UNCONFIRMED');
    assert.strictEqual(launches, 0);
    assert.strictEqual(engine.running.get(profile.id), previous);
    assert.strictEqual(await fs.stat(lockPath(profileRoot)).then(() => true, () => false), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testQuitFlushFailureStillCleansUp() {
  const calls = [];
  const warnings = [];
  const failedWrite = (label) => async () => { calls.push(label); throw new Error(label + ' failed'); };
  const makeQuit = (scenario) => createQuitCleanup({
    services: () => [
      ['live-sync cleanup', () => calls.push('sync-stop')],
      ['automation cleanup', scenario.startsWith('automation') ? failedWrite('automation-stop') : () => calls.push('automation-stop')],
    ],
    drain: async () => { calls.push('drain'); return { stopped: scenario !== 'unconfirmed-stop', remaining: [] }; },
    flushEngine: scenario === 'automation-and-flush-failure' ? failedWrite('engine') : () => calls.push('engine'),
    flushSettings: scenario === 'automation-and-flush-failure' ? failedWrite('settings') : () => calls.push('settings'),
    canBackUp: () => true,
    backUp: () => calls.push('backup'),
    finish: () => calls.push('exit'),
    warn: (...args) => warnings.push(args.join(' ')),
  });
  const broken = makeQuit('automation-and-flush-failure');
  const cleanup = broken.start();
  assert.strictEqual(broken.start(), cleanup);
  await cleanup;
  assert.deepStrictEqual(calls, ['sync-stop', 'automation-stop', 'drain', 'engine', 'settings', 'exit']);
  assert.strictEqual(warnings.length, 3, 'every failed stage must be reported');
  assert.strictEqual(broken.isSettled(), true);
  for (const scenario of ['automation-failure', 'unconfirmed-stop', 'healthy']) {
    calls.length = 0;
    await makeQuit(scenario).start();
    assert.equal(calls.includes('backup'), scenario === 'healthy', 'backup eligibility: ' + scenario);
  }
}
