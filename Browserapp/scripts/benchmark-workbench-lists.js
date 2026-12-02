'use strict';

// Run the same fixture against this checkout or pass another Browserapp directory.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { pathToFileURL } = require('node:url');
const app = path.resolve(process.argv[2] ?? path.join(__dirname, '..'));
const { buildProfileIndex } = require(path.join(app, 'rebuild/profile-index'));
const { queryProfiles } = require(path.join(app, 'rebuild/profile-query'));
const { AccountStore } = require(path.join(app, 'automation/account-store'));
const { requestAccounts } = require(path.join(app, 'rebuild/accounts'));
const { TrackedProfileMap } = require(path.join(app, 'engine/profile-revisions'));
const { ProxyStore } = require(path.join(app, 'automation/proxy-store'));
const { resolveLocalRoute } = require(path.join(app, 'rebuild/local-route-registry'));

// Four warm-up batches, followed by seven timed batches. Each batch checks
// its results, so an empty or incorrectly scoped response cannot win.
async function medianMs(batch, operations, prepare) {
  const samples = [];
  for (let i = 0; i < 11; i++) {
    prepare?.(i);
    const start = performance.now();
    await batch();
    if (i >= 4) samples.push((performance.now() - start) / operations);
  }
  return Number(samples.sort((a, b) => a - b)[3].toFixed(4));
}

async function measureProxyWrites(size) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-list-bench-'));
  const store = new ProxyStore(path.join(root, 'proxies.json'));
  // The benchmark subprocess owns its temporary encrypted fixture.
  process.env.OPENBROWSER_MASTER_KEY = 'openbrowser-synthetic-list-benchmark';
  try {
    await store.replaceAll(Array.from({ length: size }, (_, index) => ({
      id: 'write-' + index, raw: `http://proxy-${index}.example.test:8080`,
    })));
    const proxyUnchangedSave = await medianMs(async () => {
      assert.equal((await store.save()).items.length, size);
    }, 1);
    let revision = 0;
    const proxyEncryptedUpdate = await medianMs(async () => {
      const remark = 'Update ' + ++revision;
      assert.equal((await store.update('write-0', { remark })).remark, remark);
    }, 1);
    return { proxyUnchangedSave, proxyEncryptedUpdate };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function main() {
  const size = 5000;
  const snapshot = Array.from({ length: size }, (_, i) => ({
    id: 'p' + i, name: 'Profile ' + i, number: size - i, groupId: 'g' + i % 100,
    tag: '1,2,3', platform: { accounts: [{ accountId: 'a' + i, url: 'https://example.test/' }] },
  }));
  const labels = ['Office', 'Blue', 'Green'].map((name, i) => ({ id: i + 1, name }));
  const build = () => buildProfileIndex({ snapshot, groups: [], labels });
  const index = build();
  const service = { profileIndex: () => index, decorate: row => row.id };
  const { createSelectOptionModel } = await import(pathToFileURL(path.join(app,
    'frontend/src/workbench/shared/inputs/select-options.mjs')).href);
  const select = createSelectOptionModel({ filterFields: ['name', 'id', 'note', 'groupId'] });
  const store = new AccountStore();
  for (let i = 0; i < size; i++) {
    const id = 'a' + i;
    store.accounts.set(id, { id, username: 'User ' + i, url: 'https://example.test/',
      remark: 'fixture', password: 'test-only', totpSecret: 'test-only' });
  }
  const profiles = new TrackedProfileMap(snapshot.map(profile => [profile.id, profile]));
  const accounts = { accountStore: () => store, engine: { profiles } };
  const proxyStore = new ProxyStore();
  proxyStore.data.items = snapshot.map((_, i) => ({
    id: 'proxy-' + i, name: 'Proxy ' + i, host: 'example.test', port: 8080, remark: 'fixture',
    protocol: i % 2 ? 'http' : 'socks5', username: 'test-only',
    update_time: new Date(Date.UTC(2026, 0, 1) + (i * 3571 % size) * 1000).toISOString(),
  }));
  const proxyOrder = proxyStore.data.items.slice().sort((a, b) => b.update_time.localeCompare(a.update_time));
  const proxyService = { ...service, proxyStore: () => proxyStore };
  const queryProxies = resolveLocalRoute('proxies:query').handle;
  const results = {};
  results.buildIndex = await medianMs(() => {
    for (let j = 0; j < 12; j++) assert.equal(build().activeCount, size);
  }, 12);
  results.projectPage = await medianMs(() => {
    for (let j = 0; j < 200; j++) {
      const project = j % 100;
      const result = queryProfiles(service, { scopeProjectId: 'g' + project, pageSize: 10, pageIndex: 2 });
      assert.equal(result.total, 50);
      assert.equal(result.rows[0], 'p' + (1000 + project));
    }
  }, 200);
  results.tagSearch = await medianMs(() => {
    for (let j = 0; j < 60; j++) assert.equal(queryProfiles(service, { queryKey: 'tag', queryValue: 'green' }).total, size);
  }, 60);
  results.selectSearch = await medianMs(() => {
    for (let j = 0; j < 60; j++) assert.equal(select.filterOptions(snapshot, 'profile').length, size);
  }, 60);
  async function accountPage(page) {
    const result = await requestAccounts(accounts, 'list', { page_size: 20, page_index: page + 1 });
    assert.equal(result.total, size);
    assert.equal(result.rows.length, 20);
    assert.equal(result.rows[0].id, 'a' + (20 * page));
    assert.equal(result.rows[0].platformPassword, undefined);
    assert.deepEqual(result.rows[0].boundProfileIds, ['p' + (20 * page)]);
  }
  results.accountPage = await medianMs(async () => {
    for (let page = 0; page < 50; page++) await accountPage(page);
  }, 50);
  results.accountPageAfterChange = await medianMs(() => accountPage(0), 1,
    i => profiles.set('p0', { ...snapshot[0], name: 'Updated ' + i }));

  function proxyPage(page) {
    const result = queryProxies(proxyService, { page_size: 20, page_index: page + 1 });
    assert.equal(result.total, size);
    assert.equal(result.rows.length, 20);
    assert.equal(result.rows[0].id, proxyOrder[20 * page].id);
    assert.equal(result.rows[0].username, undefined);
  }
  results.proxyPage = await medianMs(() => {
    for (let page = 0; page < 50; page++) proxyPage(page);
  }, 50);
  results.proxyPageAfterChange = await medianMs(() => proxyPage(0), 1, () => {
    proxyStore.data.items = proxyStore.data.items.slice();
  });
  results.proxyFilteredPage = await medianMs(() => {
    for (let page = 1; page <= 10; page++) {
      const result = queryProxies(proxyService, { page_size: 20, page_index: page, proxyProtocol: 'http' });
      assert.equal(result.total, size / 2);
      assert.equal(result.rows.length, 20);
      assert.ok(result.rows.every(row => row.protocol === 'http'));
    }
  }, 10);
  const full = await resolveLocalRoute('proxies:summaries').handle(proxyService, {});
  const pagedRoute = resolveLocalRoute('proxies:summaries-page');
  const payload = pagedRoute.name ? await pagedRoute.handle(proxyService, { size: 20 }) : full;
  if (pagedRoute.name) assert.deepEqual(payload, { rows: full.slice(0, 20), total: size });
  Object.assign(results, await measureProxyWrites(size));
  console.log(JSON.stringify({ node: process.version, platform: process.platform, size,
    proxySummariesBytes: Buffer.byteLength(JSON.stringify(payload)), medianMs: results }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
