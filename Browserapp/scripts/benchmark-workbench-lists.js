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
const { queryProfiles, queryProfileReferences } = require(path.join(app, 'rebuild/profile-query'));
const { LocalService } = require(path.join(app, 'rebuild/local-service'));
const { BrowserEngine } = require(path.join(app, 'engine'));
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
    const proxyEncryptedCheckBatch = await medianMs(async () => {
      const ip = '192.0.2.' + ++revision;
      const checked = await Promise.all(Array.from({ length: 100 }, (_, index) =>
        store.markCheck('write-' + index, { ip, countryCode: 'US' })));
      assert.ok(checked.every(row => row.lastIp === ip && row.lastCheckOk));
    }, 1);
    return { proxyUnchangedSave, proxyEncryptedUpdate, proxyEncryptedCheckBatch };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function measureAccountLoad(size) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-account-list-bench-'));
  const file = path.join(root, 'accounts.enc');
  try {
    const store = new AccountStore(file);
    await store.import(Array.from({ length: size }, (_, index) => ({
      id: 'read-' + index, username: 'User ' + index, url: 'https://example.test/',
    })), { includeList: false });
    return await medianMs(async () => {
      const opened = new AccountStore(file);
      await opened.load();
      assert.equal(opened.accounts.size, size);
      assert.equal(opened.get('read-0').username, 'User 0');
    }, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function main() {
  // The benchmark subprocess owns its temporary encrypted fixtures.
  process.env.OPENBROWSER_MASTER_KEY = 'openbrowser-synthetic-list-benchmark';
  const size = 5000;
  const snapshot = Array.from({ length: size }, (_, i) => ({
    id: 'p' + i, name: 'Profile ' + i, number: size - i, groupId: 'g' + i % 100,
    tag: '1,2,3', platform: { accounts: [{ accountId: 'a' + i, url: 'https://example.test/' }] },
  }));
  const labels = ['Office', 'Blue', 'Green'].map((name, i) => ({ id: i + 1, name }));
  const groups = Array.from({ length: 100 }, (_, index) => ({ id: 'g' + index, projectName: 'Project ' + index }));
  const build = () => buildProfileIndex({ snapshot, groups: [], labels });
  const index = build();
  const service = { profileIndex: () => index, decorate: row => row.id };
  const { createSelectOptionModel } = await import(pathToFileURL(path.join(app,
    'frontend/src/workbench/shared/inputs/select-options.mjs')).href);
  const select = createSelectOptionModel({ filterFields: ['name', 'id', 'note', 'groupId'] });
  const store = new AccountStore();
  for (let i = 0; i < size; i++) {
    const id = 'a' + i;
    store.accounts.set(id, { id, username: 'User ' + i, url: `https://group-${i % 10}.example.test/`,
      remark: i % 2 ? 'Primary fixture' : 'Secondary fixture', password: 'test-only', totpSecret: 'test-only' });
  }
  const profiles = new TrackedProfileMap(snapshot.map(profile => [profile.id, profile]));
  const accounts = { accountStore: () => store, engine: {
    profiles, profileForEdit: id => ({ profile: profiles.get(id), rev: profiles.revisionOf(id) }),
  } };
  const windowProfiles = new TrackedProfileMap(profiles);
  const open = new Map([['p1111', { running: true }], ['p2222', { running: true }], ['p3333', { running: true }]]);
  const profileEngine = {
    profiles: windowProfiles, running: open, publicRunning: id => open.get(id), publicProfileView: row => row,
  };
  const serviceWithProfiles = () => Object.assign(Object.create(LocalService.prototype), {
    engine: profileEngine, data: { groups, labels, settings: {} },
  });
  const paging = serviceWithProfiles();
  paging.decorate = row => row.id;
  const proxyStore = new ProxyStore();
  proxyStore.data.items = snapshot.map((_, i) => ({
    id: 'proxy-' + i, name: 'Proxy ' + i, host: 'example.test', port: 8080, remark: 'fixture',
    protocol: i % 2 ? 'http' : 'socks5', username: 'test-only',
    create_time: new Date(Date.UTC(2026, 0, 1) + (i * 1559 % size) * 1000).toISOString(),
    update_time: new Date(Date.UTC(2026, 0, 1) + (i * 3571 % size) * 1000).toISOString(),
  }));
  const proxyOrder = proxyStore.data.items.slice().sort((a, b) => b.update_time.localeCompare(a.update_time));
  const proxyService = { ...service, proxyStore: () => proxyStore };
  const queryProxies = resolveLocalRoute('proxies:query').handle;
  const queryGroups = resolveLocalRoute('groups:query').handle;
  const openProfileRows = resolveLocalRoute('profiles:open-rows').handle;
  const listLabels = resolveLocalRoute('labels:list').handle;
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
  results.projectFilteredPage = await medianMs(() => {
    for (let j = 0; j < 200; j++) {
      const project = j % 100;
      const result = queryProfiles(service, { projectIds: ['g' + project], pageSize: 10, pageIndex: 2 });
      assert.equal(result.total, 50);
      assert.equal(result.rows[0], 'p' + (1000 + project));
    }
  }, 200);
  results.firstProjectCountPage = await medianMs(() => {
    for (let j = 0; j < 12; j++) {
      const result = queryGroups(serviceWithProfiles(), { pageIndex: j + 1, pageSize: 5 });
      assert.equal(result.total, groups.length);
      assert.deepEqual(result.rows.map(row => [row.id, row.windowCount]),
        groups.slice(j * 5, (j + 1) * 5).map(row => [row.id, 50]));
    }
  }, 12);
  const relationProfiles = new TrackedProfileMap(snapshot.map((profile, i) => [profile.id, {
    ...profile, proxyId: 'proxy-' + i % 50,
    platform: { startUrl: 'https://site-' + i % 200 + '.example.test/' },
  }]));
  const relationService = () => Object.assign(serviceWithProfiles(), {
    engine: { ...profileEngine, profiles: relationProfiles },
  });
  async function checkLabelBindings(local) {
    const result = await listLabels(local);
    assert.equal(result.length, labels.length);
    assert.equal(result[0].bindWindowIds.length, size);
    assert.equal(result[0].bindWindowIds[0], 'p0');
  }
  let coldRelations;
  results.firstLabelBindings = await medianMs(() => checkLabelBindings(coldRelations), 1, () => {
    coldRelations = relationService();
    coldRelations.profileIndex();
  });
  results.firstAllRelations = await medianMs(() => {
    const { proxyProfiles, labelProfiles, platformUrls } = coldRelations.profileIndex();
    assert.equal(proxyProfiles.size, 50);
    assert.equal(labelProfiles.get(1).length, size);
    assert.equal(platformUrls.size, 200);
  }, 1, () => {
    coldRelations = relationService();
    coldRelations.profileIndex();
  });
  const warmedRelations = relationService();
  await checkLabelBindings(warmedRelations);
  warmedRelations.profileIndex().proxyProfiles.get('proxy-0');
  results.labelBindingsAfterProxyRowRename = await medianMs(() => checkLabelBindings(warmedRelations), 1, i => {
    relationProfiles.set('p0', { ...relationProfiles.get('p0'), name: 'Renamed ' + i });
  });
  results.runningPage = await medianMs(() => {
    for (let j = 0; j < 100; j++) {
      const result = queryProfiles(paging, { openStatus: true });
      assert.equal(result.total, 3);
      assert.deepEqual(result.rows, ['p1111', 'p2222', 'p3333']);
    }
  }, 100);
  const activeList = serviceWithProfiles();
  results.openRowsFromSavedRoster = await medianMs(() => {
    for (let j = 0; j < 100; j++) {
      const rows = openProfileRows(activeList, {});
      assert.deepEqual(rows.map(row => row.id), ['p1111', 'p2222', 'p3333']);
    }
  }, 100);

  const referenceEngine = Object.assign(Object.create(BrowserEngine.prototype), {
    profiles: windowProfiles, running: new Map(), starting: new Set(), stopping: new Set(),
  });
  const referenceService = Object.assign(serviceWithProfiles(), { engine: referenceEngine });
  const dirIds = snapshot.slice(0, 500).map(row => row.id);
  const referenceQuery = { dirIds, page_size: dirIds.length };
  let referenceRuntimeReads = 0;
  const describeRuntime = referenceEngine.publicRunning.bind(referenceEngine);
  referenceEngine.publicRunning = id => { referenceRuntimeReads++; return describeRuntime(id); };
  queryProfileReferences(referenceService, referenceQuery);
  delete referenceEngine.publicRunning;
  results.idleBatchReferences = await medianMs(() => {
    for (let i = 0; i < 100; i++) {
      const { rows, total } = queryProfileReferences(referenceService, referenceQuery);
      assert.equal(total, dirIds.length);
      assert.equal(rows[0].dirId, dirIds[0]);
      assert.equal(rows.at(-1).dirId, dirIds.at(-1));
    }
  }, 100);

  const sortedPage = { orderName: 'windowSortNum', orderType: 'desc' };
  queryProfiles(paging, sortedPage);
  let edited;
  results.sortedPageAfterEdit = await medianMs(() => {
    const result = queryProfiles(paging, sortedPage);
    assert.equal(result.total, size);
    assert.equal(result.rows[0], 'p0');
    assert.equal(paging.profileIndex().snapshot[0].note, edited);
  }, 1, i => {
    edited = 'Profile revision ' + i;
    windowProfiles.set('p0', { ...snapshot[0], note: edited, updatedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString() });
  });
  results.decorateColdEditor = await medianMs(() => {
    for (let j = 0; j < 10; j++) assert.equal(serviceWithProfiles().decorate(snapshot[0]).id, 'p0');
  }, 10);
  results.tagSearch = await medianMs(() => {
    for (let j = 0; j < 60; j++) assert.equal(queryProfiles(service, { queryKey: 'tag', queryValue: 'green' }).total, size);
  }, 60);
  const projectSearchIndex = buildProfileIndex({ snapshot, groups, labels });
  const projectSearch = { profileIndex: () => projectSearchIndex, decorate: row => row.id };
  results.projectNameSearch = await medianMs(() => {
    for (let i = 0; i < 90; i++) {
      const group = i + 10;
      const result = queryProfiles(projectSearch, { queryKey: 'project_name', queryValue: 'project ' + group });
      assert.equal(result.total, 50);
      assert.equal(result.rows[0], 'p' + group);
    }
  }, 90);
  const searchOrder = { orderName: 'windowSortNum', orderType: 'asc' };
  queryProfiles(service, searchOrder);
  const search = { ...searchOrder, queryValue: 'profile', labelIds: [3] };
  results.combinedProfileSearch = await medianMs(() => {
    for (let j = 0; j < 60; j++) {
      const result = queryProfiles(service, search);
      assert.equal(result.total, size);
      assert.equal(result.rows[0], 'p' + (size - 1));
    }
  }, 60);
  const matching = snapshot.filter(row => row.name.includes('Profile 1')).reverse();
  const filteredPage = { ...search, queryValue: 'profile 1' };
  function checkFilteredPage(local, pageIndex) {
    const result = queryProfiles(local, { ...filteredPage, pageIndex });
    assert.equal(result.total, matching.length);
    assert.equal(result.rows[0], matching[(pageIndex - 1) * 10].id);
  }
  let coldSearch;
  results.firstFilteredPage = await medianMs(() => checkFilteredPage(coldSearch, 1), 1, () => {
    coldSearch = serviceWithProfiles();
    coldSearch.decorate = row => row.id;
    coldSearch.profileIndex();
  });
  queryProfiles(paging, searchOrder);
  const terms = [1, 2, 3, 4].map(n => {
    const text = 'profile ' + n;
    const expected = snapshot.filter(row => row.name.toLowerCase().includes(text));
    return { text, total: expected.length, first: expected.at(-1).id };
  });
  results.newFilterOnSortedRoster = await medianMs(() => {
    for (let i = 0; i < 80; i++) {
      const { text, total, first } = terms[i % terms.length];
      const result = queryProfiles(paging, { ...search, queryValue: text });
      assert.equal(result.total, total);
      assert.equal(result.rows[0], first);
    }
  }, 80);
  checkFilteredPage(paging, 1);
  results.repeatedFilteredPages = await medianMs(() => {
    for (let page = 1; page <= 80; page++) checkFilteredPage(paging, page);
  }, 80);
  const taggedPage = { ...searchOrder, queryKey: 'tag', queryValue: 'blue' };
  results.interleavedFilteredPages = await medianMs(() => {
    for (let pageIndex = 1; pageIndex <= 80; pageIndex++) {
      checkFilteredPage(paging, pageIndex);
      for (const params of [searchOrder, taggedPage]) {
        const result = queryProfiles(paging, { ...params, pageIndex });
        assert.equal(result.total, size);
        assert.equal(result.rows[0], 'p' + (size - 1 - (pageIndex - 1) * 10));
      }
    }
  }, 240);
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
  async function filteredAccountPage(params, total, first) {
    const result = await requestAccounts(accounts, 'list', { page_size: 20, ...params });
    assert.equal(result.total, total);
    assert.equal(result.rows.length, Math.min(total, 20));
    assert.equal(result.rows[0].id, 'a' + first);
    assert.equal(result.rows[0].platformPassword, undefined);
  }
  results.accountFilteredPages = await medianMs(async () => {
    for (let i = 0; i < 50; i++) {
      await filteredAccountPage({ queryValue: 'Primary', page_index: i + 1 }, size / 2, 40 * i + 1);
      await filteredAccountPage({ queryValue: 'Secondary', page_index: i + 1 }, size / 2, 40 * i);
    }
  }, 100);
  results.accountPlatformPages = await medianMs(async () => {
    for (let i = 0; i < 25; i++) {
      await filteredAccountPage({ platformUrl: 'https://group-6.example.test/', page_index: i + 1 }, size / 10, 200 * i + 6);
    }
  }, 25);
  results.accountFreshFilters = await medianMs(async () => {
    for (let i = 4500; i < 4550; i++) await filteredAccountPage({ queryValue: 'User ' + i }, 1, i);
  }, 50);
  results.accountPageAfterChange = await medianMs(() => accountPage(0), 1,
    i => profiles.set('p0', { ...snapshot[0], name: 'Updated ' + i }));
  let boundAccount;
  results.accountPageAfterBindingChange = await medianMs(async () => {
    const result = await requestAccounts(accounts, 'list', { page_size: 20 });
    assert.equal(result.total, size);
    assert.deepEqual(result.rows[0].boundProfileIds, boundAccount === 'a0' ? ['p0'] : []);
    assert.deepEqual(result.rows[1].boundProfileIds, boundAccount === 'a1' ? ['p0', 'p1'] : ['p1']);
  }, 1, i => {
    boundAccount = i % 2 ? 'a1' : 'a0';
    profiles.set('p0', { ...snapshot[0], platform: { accounts: [{ accountId: boundAccount, url: 'https://example.test/' }] } });
  });
  profiles.set('p0', snapshot[0]);
  results.accountUnchangedBinding = await medianMs(async () => {
    for (let index = 0; index < 100; index++) {
      const windowIds = ['p' + index];
      const result = await requestAccounts(accounts, 'bind', { platformId: 'a' + index, windowIds });
      assert.deepEqual(result.bound, windowIds);
    }
  }, 100);
  results.accountEncryptedLoad = await measureAccountLoad(size);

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
  const creationOrder = proxyStore.data.items.slice().sort((a, b) => a.create_time.localeCompare(b.create_time));
  function proxySortedPage(page) {
    const result = queryProxies(proxyService, { page_size: 20, page_index: page + 1, orderName: 'createTime' });
    assert.equal(result.total, size);
    assert.equal(result.rows.length, 20);
    assert.equal(result.rows[0].id, creationOrder[20 * page].id);
  }
  results.proxyCustomSortPage = await medianMs(() => {
    for (let page = 0; page < 50; page++) proxySortedPage(page);
  }, 50);
  results.proxyCustomSortAfterChange = await medianMs(() => proxySortedPage(0), 1, () => {
    proxyStore.data.items = proxyStore.data.items.slice();
  });
  function lookupProxy(index) {
    const id = 'proxy-' + index;
    assert.equal(proxyStore.get(id)?.id, id);
  }
  results.proxyLookup = await medianMs(() => {
    for (let index = 0; index < 200; index++) lookupProxy(index * 97 % size);
  }, 200);
  results.proxyLookupAfterChange = await medianMs(() => lookupProxy(size - 1), 1, () => {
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
  console.log(JSON.stringify({ node: process.version, platform: process.platform, size, referenceRuntimeReads,
    proxySummariesBytes: Buffer.byteLength(JSON.stringify(payload)), medianMs: results }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
