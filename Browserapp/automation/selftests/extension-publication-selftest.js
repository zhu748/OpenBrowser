'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { BrowserEngine } = require('../../engine');
const { ProfileStoreSqlite } = require('../profile-store-sqlite');
const { persistProfileSync } = require('../../engine/profile-publication');
const { prepareProfileSync } = require('../../engine/profile-sync');
const credentialCrypto = require('../../credential-crypto');
const turn = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

function fixture(count = 2) {
  return Object.assign(Object.create(BrowserEngine.prototype), {
    profiles: new Map(Array.from({ length: count }, (_, n) => ['p' + n, { id: 'p' + n, name: 'Profile ' + n }])),
    extensions: new Map([['ext', { id: 'ext', name: 'Extension', path: 'fixture', storeId: 'store-id', source: 'chrome-store' }]]),
    preferIndependentKernel: true, allowSystemBrowserFallback: false, systemBrowserPath: '',
    assignments: new Map(), running: new Map(), networkInfo: new Map(), events: [],
    persist: async () => {}, emit(event) { this.events.push(event); }, publicRunning: () => ({ running: false }),
  });
}

async function checkStartupRefresh(root) {
  const userData = path.join(root, 'startup');
  const open = () => new BrowserEngine({ getPath: () => userData });
  const setup = open();
  const bundle = path.join(root, 'bundled-extension');
  const installed = path.join(root, 'installed');
  const damaged = path.join(root, 'damaged');
  const writeManifest = async (directory, name, version) => {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ manifest_version: 3, name, version }));
  };
  await writeManifest(bundle, 'Marker', '1');
  await writeManifest(installed, 'Installed', '1');
  await fs.mkdir(damaged);
  let reopened;
  try {
    await setup.init(bundle);
    const [marker] = setup.extensions.values();
    const item = await setup.readExtension(installed);
    setup.extensions.set('legacy-id', { ...item, id: 'legacy-id', source: 'chrome-store', storeId: 'store-id', enabledByDefault: true });
    setup.extensions.set('old-marker', { ...marker, id: 'old-marker', path: path.join(root, 'old', 'bundled-extension') });
    setup.extensions.set('missing', { ...item, id: 'missing', path: path.join(root, 'missing') });
    setup.extensions.set('damaged', { ...item, id: 'damaged', path: damaged });
    for (let index = 0; index < 6; index++) {
      const directory = path.join(root, `installed-${index}`);
      await writeManifest(directory, `Extension ${index}`, '1');
      const extension = await setup.readExtension(directory);
      setup.extensions.set(extension.id, extension);
    }
    setup.profiles.set('p', setup.sanitizeProfile({ id: 'p', name: 'Fixture' }));
    setup.assignments.set('p', new Set(['old-marker', 'legacy-id', 'missing', 'damaged']));
    await setup._persistNow();
    setup.sqliteStore.close();
    await writeManifest(installed, '__MSG_extensionName__', '2');
    await fs.mkdir(path.join(installed, '_locales', 'en'), { recursive: true });
    await fs.writeFile(path.join(installed, '_locales', 'en', 'messages.json'), '{"extensionName":{"message":"Updated"}}');

    reopened = open();
    const readExtension = reopened.readExtension.bind(reopened);
    let active = 0, peak = 0, bundleReads = 0;
    reopened.readExtension = async (directory, builtIn) => {
      peak = Math.max(peak, ++active);
      if (directory === bundle) bundleReads++;
      try { return await readExtension(directory, builtIn); }
      finally { active--; }
    };
    await reopened.init(bundle);
    assert.equal(bundleReads, 1, 'startup verifies the installed bundle once');
    assert.ok(peak > 1 && peak <= 8, 'extension directory reads use bounded concurrency');
    assert.deepEqual(reopened.extensions.get('legacy-id'), {
      ...item, id: 'legacy-id', source: 'chrome-store', storeId: 'store-id', enabledByDefault: true, name: 'Updated', version: '2',
    });
    assert.equal(reopened.extensions.has('missing'), false);
    assert.equal(reopened.extensions.has('old-marker'), false);
    assert.equal(reopened.extensions.has('damaged'), true, 'an existing directory with no readable manifest keeps its record');
    const expected = new Set([marker.id, 'legacy-id', 'damaged']);
    assert.deepEqual(reopened.assignments.get('p'), expected);
    assert.deepEqual(reopened.sqliteStore.getAssignments().get('p'), expected);
    const before = reopened.extensions.size;
    assert.equal((await reopened.addExtension(installed)).id, 'legacy-id');
    assert.equal(reopened.extensions.size, before, 'adding the same path reuses its stored id');
  } finally {
    setup.sqliteStore?.close();
    reopened?.sqliteStore?.close();
  }
}

async function main() {
  const engine = fixture();
  const original = new Set(['other']); engine.assignments.set('p0', original);
  engine.persist = async () => { throw new Error('disk failure'); };
  await assert.rejects(engine.assignExtension('ext', ['p0'], true), /disk failure/);
  assert.equal(engine.assignments.get('p0'), original, 'failed writes restore the original independent Set');
  assert.equal(original.has('ext'), false);
  await assert.rejects(engine.removeExtension('ext'), /disk failure/);
  assert.equal(engine.extensions.get('ext').storeId, 'store-id');
  engine.persist = async () => {};
  await assert.rejects(engine.assignExtension('ext', ['p0', 'missing'], true), { code: 'PROFILE_NOT_FOUND' });
  assert.equal(engine.assignments.get('p0'), original);
  engine.profileMaintenance = new Map([['p0', Symbol('restore')]]);
  await assert.rejects(engine.assignExtension('ext', ['p0'], true), { code: 'PROFILE_MAINTENANCE' });
  engine.profileMaintenance.clear();
  const gate = deferred(); let writes = 0;
  engine.persist = async () => { if (++writes === 1) await gate.promise; };
  const ids = ['p0']; const first = engine.assignExtension('ext', ids, true);
  ids[0] = 'missing';
  const second = engine.assignExtension('ext', ['p0'], false);
  await turn(); assert.equal(writes, 1);
  gate.resolve(); await Promise.all([first, second]);
  assert.equal(engine.assignments.get('p0').has('ext'), false); assert.equal(writes, 2);
  await engine.assignExtension('ext', ['p0'], false); assert.equal(writes, 2, 'no-op assignments do not write');

  // A failed profile and failed extension publication share assignment lineage.
  const overlap = fixture(1), profileWrite = deferred(), extensionWrite = deferred();
  const before = new Set(['original']); overlap.assignments.set('p0', before);
  let write = 0; overlap.persist = () => ++write === 1 ? profileWrite.promise : extensionWrite.promise;
  const profile = persistProfileSync(overlap, { profiles: new Map([['p0', { id: 'p0', name: 'Pending' }]]),
    assignments: new Map([['p0', new Set(['original', 'provisional'])]]), networkInvalidations: new Set() }).catch((error) => error);
  const extension = overlap.assignExtension('ext', ['p0'], true).catch((error) => error);
  await turn(); profileWrite.reject(new Error('profile failed')); await profile;
  extensionWrite.reject(new Error('extension failed')); await extension;
  assert.equal(overlap.assignments.get('p0'), before, 'overlapping failed domains restore their shared baseline');
  assert.equal(overlap.profiles.get('p0').name, 'Profile 0');

  const fleet = fixture(1201); let saves = 0; fleet.persist = async () => { saves += 1; };
  await fleet.setExtensionEnabledAll('ext', true);
  assert.equal(fleet.assignments.size, 1201); assert.equal(saves, 1);
  assert.equal(fleet.listExtensions()[0].enabledAll, true);
  await fleet.setExtensionEnabledAll('ext', true); assert.equal(saves, 1);
  const empty = fixture(0); await empty.setExtensionEnabledAll('ext', true);
  assert.equal(empty.listExtensions()[0].enabledAll, true);
  const staged = prepareProfileSync(empty, [{ id: 'new', name: 'New' }]);
  assert.equal(staged.assignments.get('new').has('ext'), true, 'global enable on an empty fleet applies to the first profile');

  const pinned = fixture(0);
  pinned.extensions.get('ext').builtIn = true;
  pinned.readExtension = async () => ({id:'ext',name:'Pinned',builtIn:false});
  await pinned.addExtension('fixture');
  assert.equal(pinned.extensions.get('ext').builtIn,true,'adding a built-in folder cannot downgrade its removal protection');
  await assert.rejects(pinned.removeExtension('ext'),/Built-in/);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-ext-publication-'));
  const keyFile = process.env.OPENBROWSER_MASTER_KEY_FILE;
  process.env.OPENBROWSER_MASTER_KEY_FILE = path.join(root, 'master.key'); credentialCrypto.resetLocalMasterKeyCache();
  const store = new ProfileStoreSqlite({ dbPath: path.join(root, 'state.db') });
  try {
    await store.init();
    const durable = fixture(1); durable.extensions.get('ext').path = root;
    durable.readExtension = async () => ({ id: 'path-derived-new-id', name: 'Reloaded', version: '2', path: root });
    await durable.reloadExtension('ext');
    assert.equal(durable.extensions.get('ext').storeId, 'store-id');
    assert.equal(durable.extensions.get('ext').source, 'chrome-store');
    assert.equal(durable.extensions.get('ext').id, 'ext', 'reload preserves the stable engine id even for legacy path hashes');
    durable.extensions.set('other', {id:'other',name:'Other',path:root});
    let reloadSaves = 0; durable.persist = async () => { reloadSaves += 1; };
    await durable.reloadAllExtensions(); assert.equal(reloadSaves, 1, 'reload-all uses one publication for multiple extensions');
    durable.extensions.delete('other');
    durable.persist = async () => store.saveEngineState(durable._engineStateSnapshot());
    await durable.assignExtension('ext', ['p0'], true);
    const saveAssignments = store.saveAssignmentsDiffed;
    store.saveAssignmentsDiffed = () => { throw new Error('transaction failed after extension deletion'); };
    await assert.rejects(durable.removeExtension('ext'), /transaction failed/);
    assert.equal(store.listExtensions().length, 1, 'failed remove rolls back the database and live metadata together');
    assert.equal(durable.extensions.has('ext'), true);
    assert.equal(durable.assignments.get('p0').has('ext'), true);
    store.saveAssignmentsDiffed = saveAssignments;
    await durable.removeExtension('ext');
    assert.equal(store.listExtensions().length, 0);
    assert.equal(store.getAssignments().get('p0')?.has('ext') || false, false);
    await checkStartupRefresh(root);
    console.log('EXTENSION_PUBLICATION_SELFTEST OK (rollback, shared provenance, serialized writes, maintenance, metadata, 1201 profiles, SQLite removal and startup refresh)');
  } finally {
    store.close();
    if (keyFile === undefined) delete process.env.OPENBROWSER_MASTER_KEY_FILE; else process.env.OPENBROWSER_MASTER_KEY_FILE = keyFile;
    credentialCrypto.resetLocalMasterKeyCache(); await fs.rm(root, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
