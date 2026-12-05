"use strict";
const assert = require("node:assert/strict");
const { buildProfileIndex } = require("./profile-index");
const { queryProfiles, queryProfileReferences } = require("./profile-query");
const { LocalService } = require("./local-service");
const { TrackedProfileMap } = require("../engine/profile-revisions");

process.env.TZ = "America/New_York";
const start = "2026-03-08T00:00:00-05:00", end = "2026-03-09T00:00:00-04:00";
let snapshot = [
  { id: "first", createdAt: start, updatedAt: end },
  { id: "second", createdAt: "2026-03-08T23:59:59-04:00", updatedAt: start },
  { id: "next", createdAt: end, updatedAt: end },
  { id: "invalid", createdAt: "invalid", updatedAt: "invalid" },
];
const rebuild = () => buildProfileIndex({ snapshot, groups: [], labels: [] });
let projection = rebuild();
const service = { profileIndex: () => projection, decorate: row => row.id };
const day = { startDate: "2026-03-08", endDate: "2026-03-08", pageSize: 1 };
const parse = Date.parse;
let calls = 0;
Date.parse = input => { calls++; return parse(input); };
try {
  assert.equal(queryProfiles(service).total, 4);
  assert.equal(calls, 0, "plain pagination must not parse dates");
  assert.deepEqual(queryProfiles(service, day), { rows: ["first"], total: 2 });
  assert.equal(calls, 4);
  assert.deepEqual(queryProfiles(service, { ...day, pageIndex: 2 }), { rows: ["second"], total: 2 });
  assert.equal(calls, 4, "repeat pages must reuse even invalid parse results");
  assert.deepEqual(queryProfiles(service, { startTime: end, endTime: end }), { rows: ["next"], total: 1 });
  assert.deepEqual(queryProfiles(service, { startUpdateDate: day.startDate, endUpdateDate: day.endDate }),
    { rows: ["second"], total: 1 });
  assert.equal(calls, 8, "each field is cached separately");
  snapshot = [{ ...snapshot[0], createdAt: end }, ...snapshot.slice(1)];
  projection = rebuild();
  assert.deepEqual(queryProfiles(service, day), { rows: ["second"], total: 1 });
  assert.equal(calls, 12, "a rebuilt projection uses edited timestamps");
} finally {
  Date.parse = parse;
}

const earlier = "2026-06-01T12:00:00+08:00"; // 04:00Z, despite sorting later as text.
const later = "2026-06-01T06:00:00.000Z";
const sameAsLater = "2026-06-01T08:00:00+02:00";
const active = [
  { id: "later", lastOpenedAt: later, createdAt: later, updatedAt: later, os: "Linux" },
  { id: "same", lastOpenedAt: sameAsLater, createdAt: sameAsLater, updatedAt: sameAsLater, os: "Linux" },
  { id: "earlier", lastOpenedAt: earlier, createdAt: earlier, updatedAt: earlier, os: "Linux" },
  { id: "missing", os: "Linux" },
  { id: "invalid", lastOpenedAt: "invalid", createdAt: "invalid", updatedAt: "invalid", os: "Linux" },
];
snapshot = active.concat(active.map(row => ({
  ...row, id: "trash-" + row.id, trashed: true, trashedAt: row.lastOpenedAt,
})));
projection = rebuild();
const query = params => queryProfiles(service, params);
const ascending = ["missing", "invalid", "earlier", "later", "same"];
const descending = ["later", "same", "earlier", "missing", "invalid"];
assert.deepEqual(query({ orderName: "openTime" }), { rows: ascending, total: 5 },
  "last opened uses chronological order across UTC offsets, with stable ties");
assert.deepEqual(query({ orderName: "openTime", orderType: "desc" }).rows, descending);
assert.deepEqual(query({ orderName: "createTime", osList: ["Linux"] }).rows, ascending,
  "a cold filtered sort must use the same chronology");
assert.deepEqual(query({ orderName: "updateTime", dirIds: ["earlier", "same", "missing", "later"] }).rows,
  ["missing", "earlier", "later", "same"], "sorting selected IDs must use chronology and preserve snapshot ties");
assert.deepEqual(query({ orderName: "updateTime", orderType: "desc", isDelete: 1 }).rows,
  descending.map(id => "trash-" + id), "recycle rows are ordered by deletion time rather than edit time");

projection = rebuild();
calls = 0;
Date.parse = value => { calls++; return parse(value); };
try {
  assert.deepEqual(query({ orderName: "createTime", pageSize: 2 }).rows, ascending.slice(0, 2));
  assert.equal(calls, 4, "sorting parses each present timestamp only once");
  assert.deepEqual(query({ orderName: "createTime", pageSize: 2, pageIndex: 2 }).rows, ascending.slice(2, 4));
  assert.deepEqual(query({ orderName: "createTime", orderType: "desc" }).rows, descending);
  assert.deepEqual(query({ startTime: later, endTime: later }), { rows: ["later", "same"], total: 2 });
  assert.equal(calls, 4, "paging, reverse sorts and date filters share the per-field parse cache");
  snapshot = [{ ...snapshot[0], createdAt: "2026-06-01T00:00:00.000Z" }, ...snapshot.slice(1)];
  projection = rebuild();
  assert.deepEqual(query({ orderName: "createTime", orderType: "desc" }).rows,
    ["same", "earlier", "later", "missing", "invalid"], "a new projection must sort the edited timestamp");
  assert.equal(calls, 8);
} finally {
  Date.parse = parse;
}

function checkProfileIndexRefresh() {
  const records = [
    { id: "a", name: "Bravo", number: 1, groupId: "project,one", updatedAt: earlier,
      proxyId: "proxy", tag: "1", platform: { startUrl: "https://old.example.test/" } },
    { id: "b", name: "Alpha", number: 2, groupId: "project,one", updatedAt: later },
    { id: "c", name: "Charlie", number: 3 },
  ];
  const profiles = new TrackedProfileMap(records.map(row => [row.id, row]));
  const running = new Map([["b", { running: true, engine: "firefox" }], ["a", { running: true }], ["absent", {}]]);
  const runtimeReads = [];
  const local = Object.assign(Object.create(LocalService.prototype), {
    engine: {
      profiles, running,
      publicRunning(id) { runtimeReads.push(id); return running.get(id); },
      publicProfileView(profile, runtime) { return { ...profile, ...runtime }; },
    },
    data: { groups: [{ id: "project,one", projectName: "Original" }], labels: [{ id: 1, name: "Old", color: "#aaaaaa" }] },
  });
  assert.equal(local.decorate(records[0]).projectName, "Original");
  assert.equal(local.profileProjection, undefined, "one editor row only needs catalog lookups");

  const ids = params => queryProfiles(local, params).rows.map(row => row.id);
  const nameOrder = { orderName: "windowName" };
  const updateOrder = { orderName: "updateTime" };
  assert.deepEqual(ids(nameOrder), ["b", "a", "c"]);
  assert.deepEqual(ids(updateOrder), ["c", "a", "b"]);
  assert.deepEqual(ids({ ...nameOrder, scopeProjectId: "project,one" }), ["b", "a"]);
  assert.deepEqual(ids({ scopeProjectId: "project,one", projectIds: ["local-default"] }), []);
  assert.deepEqual(ids({ projectIds: ["local-default"] }), ["c"]);
  runtimeReads.length = 0;
  assert.deepEqual(ids({ openStatus: true, queryValue: "Bravo" }), ["a"]);
  assert.deepEqual(runtimeReads, ["a"], "metadata predicates run before browser state reads");
  runtimeReads.length = 0;
  assert.deepEqual(ids({ openStatus: true, coreType: ["Firefox"] }), ["b"]);
  assert.deepEqual(ids({ openStatus: true }), ["a", "b"], "open results retain saved order");

  const index = local.profileIndex();
  const labels = index.labelProfiles;
  assert.equal(index.relations.proxyProfiles, undefined, "label reads do not build proxy bindings");
  assert.equal(index.relations.platformUrls, undefined, "label reads do not collect platform URLs");
  const proxies = index.proxyProfiles, urls = index.platformUrls;
  const cachedOrders = [...index.sortOrders.values()];
  profiles.set("b", { ...profiles.get("b"), note: "edited remark" });
  assert.equal(local.profileIndex(), index);
  assert.equal(index.labelProfiles, labels);
  assert.deepEqual([...index.sortOrders.values()], cachedOrders);
  assert.deepEqual(ids({ queryValue: "edited remark" }), ["b"]);

  profiles.set("a", { ...profiles.get("a"), name: "Bravo revised" });
  assert.equal(local.profileIndex(), index);
  assert.equal(index.labelProfiles, labels);
  assert.equal(index.platformUrls, urls);
  const renamedProxies = index.proxyProfiles;
  assert.notEqual(renamedProxies, proxies);
  assert.equal(renamedProxies.get("proxy")[0].windowName, "Bravo revised");
  profiles.set("a", { ...profiles.get("a"), tag: "1,2" });
  assert.equal(local.profileIndex(), index);
  assert.deepEqual(index.labelProfiles.get(2), ["a"]);
  assert.equal(index.proxyProfiles, renamedProxies, "label edits do not rebuild proxy bindings");
  assert.equal(index.platformUrls, urls);

  // TrackedProfileMap also detects existing-object mutations once published.
  const first = profiles.get("a");
  Object.assign(first, { name: "Aardvark", updatedAt: "2026-06-02T06:00:00.000Z", tag: "2", proxyId: "new-proxy" });
  first.platform.startUrl = "https://new.example.test/";
  profiles.set("a", first);
  local.data.groups = [{ id: "project,one", projectName: "Renamed" }];
  local.data.labels = [{ id: 2, name: "Fresh", color: "#bbbbbb" }];
  assert.equal(local.profileIndex(), index);
  assert.deepEqual(ids(nameOrder), ["a", "b", "c"]);
  assert.deepEqual(ids(updateOrder), ["c", "b", "a"]);
  assert.deepEqual(ids({ startUpdateDate: "2026-06-02", endUpdateDate: "2026-06-02" }), ["a"]);
  assert.deepEqual(ids({ queryKey: "tag", queryValue: "fresh" }), ["a"]);
  assert.deepEqual(ids({ queryKey: "project_name", queryValue: "renamed" }), ["a", "b"]);
  assert.equal(index.proxyProfiles.has("proxy"), false);
  assert.deepEqual(index.proxyProfiles.get("new-proxy"), [{ id: "a", windowName: "Aardvark", windowSortNum: 1 }]);
  assert.deepEqual([...index.labelProfiles], [[2, ["a"]]]);
  assert.deepEqual([...index.platformUrls], ["https://new.example.test/"]);

  profiles.set("b", { ...profiles.get("b"), name: "Uncommitted index change" });
  profiles.set("a", { ...first, trashed: true });
  assert.deepEqual(ids({ isDelete: true, scopeProjectId: "project,one" }), ["a"]);
  assert.notEqual(local.profileIndex(), index);
  assert.equal(index.snapshot[1].name, "Alpha", "an unusable incremental batch must not partially update its index");
  const beforeGap = local.profileIndex();
  for (let i = 0; i <= 128; i++) profiles.set("c", { ...profiles.get("c"), note: String(i) });
  assert.deepEqual(ids({ queryValue: "128" }), ["c"]);
  assert.notEqual(local.profileIndex(), beforeGap);
  profiles.delete("b");
  assert.deepEqual(ids({}), ["c"]);
}

checkProfileIndexRefresh();

function checkFilteredPages() {
  const project = "ops,office";
  const records = [
    { id: "a", number: 1, groupId: project, tag: "1", os: "Linux", name: "Office A" },
    { id: "b", number: 2, groupId: project, tag: "1", os: "Windows", name: "Office B" },
    { id: "c", number: 3, groupId: "", tag: "1", os: "Linux" },
    { id: "d", number: 4, groupId: project, tag: "1", os: "Linux", trashed: true },
  ];
  const profiles = new TrackedProfileMap(records.map(row => [row.id, row]));
  const running = new Map();
  const local = Object.assign(Object.create(LocalService.prototype), {
    engine: { profiles, running, publicProfileView: row => row, publicRunning: id => running.get(id) },
    data: { groups: [], labels: [{ id: 1, name: "Green" }] },
    decorate: row => row.id,
  });
  const index = local.profileIndex();
  const labelById = index.lookups.labelById;
  let compilations = 0;
  labelById[Symbol.iterator] = () => {
    compilations++;
    return labelById.entries();
  };
  const filter = { queryKey: "tag", queryValue: "green", scopeProjectId: project, orderName: "windowSortNum" };
  const page = params => queryProfiles(local, { ...filter, pageSize: 1, ...params });
  queryProfiles(local, { scopeProjectId: project, orderName: "windowSortNum" });
  const [order] = index.sortOrders.values();
  const selectMatches = order.rows.filter.bind(order.rows);
  let materializations = 0;
  order.rows.filter = predicate => {
    materializations++;
    return selectMatches(predicate);
  };
  assert.equal(page({}).rows[0], "a");
  assert.equal(materializations, 0, "the first read keeps just its page of matches");
  assert.deepEqual(page({ pageIndex: 2 }), { rows: ["b"], total: 2 });
  const reference = () => queryProfileReferences(local, { ...filter, page_index: 2, page_size: 1 }).rows[0];
  assert.equal(reference().dirId, "b");
  assert.equal(reference().coreType, "Chrome");
  running.set("b", { running: true, engine: "firefox" });
  assert.equal(reference().coreType, "Firefox", "reference rows still use live data");
  assert.equal(compilations, 1, "paging and the reference projection reuse the same saved match order");
  assert.equal(materializations, 1, "only the first repeated search materializes all matches");

  assert.deepEqual(page({ queryValue: "gr" }).rows, ["a"]);
  assert.deepEqual(queryProfiles(local, { scopeProjectId: project, orderName: "windowSortNum" }).rows, ["a", "b"]);
  assert.deepEqual(page({ queryValue: "gree" }).rows, ["a"]);
  assert.deepEqual(page({ pageIndex: 2 }).rows, ["b"]);
  assert.equal(compilations, 3, "alternating filters and plain pages retain the earlier match order");
  page({ queryValue: "g" });
  page({ queryValue: "gree" });
  assert.equal(compilations, 4, "the recent filter survives capacity eviction");
  page({ queryValue: "gr" });
  assert.equal(compilations, 5, "adding a fourth filter evicts the least recently used order");

  assert.deepEqual(page({ openStatus: true }), { rows: ["b"], total: 1 });
  assert.deepEqual(page({ coreType: ["Firefox"] }).rows, ["b"]);
  running.clear();
  assert.deepEqual(page({ openStatus: true }).rows, []);
  assert.deepEqual(page({ coreType: ["Firefox"] }).rows, []);

  assert.deepEqual(page({ scopeProjectId: "local-default" }).rows, ["c"]);
  assert.deepEqual(page({ isDelete: true }).rows, ["d"]);
  const windowName = ["Office"];
  assert.deepEqual(page({ windowName }), { rows: ["a"], total: 2 });
  windowName[0] = "Office A";
  assert.deepEqual(page({ windowName: ["Office"], pageIndex: 2 }), { rows: ["b"], total: 2 },
    "reusing the filter must use the original input even if the first caller edited its array");
  const osList = ["Linux"];
  assert.deepEqual(page({ osList }).rows, ["a"]);
  osList[0] = "Windows";
  assert.deepEqual(page({ osList }).rows, ["b"]);
  assert.equal(page({}).total, 2);
  assert.equal(page({ queryValue: "gree" }).total, 2);
  profiles.set("a", { ...profiles.get("a"), tag: "" });
  assert.equal(local.profileIndex(), index);
  assert.deepEqual(page({}), { rows: ["b"], total: 1 }, "a saved edit invalidates reusable matches");
  assert.deepEqual(page({ queryValue: "gree" }), { rows: ["b"], total: 1 });
  local.data.labels = [{ id: 1, name: "Renamed" }];
  assert.deepEqual(page({}), { rows: [], total: 0 }, "a label rename uses the current catalogue");
  assert.deepEqual(page({ queryValue: "gree" }), { rows: [], total: 0 });
}

checkFilteredPages();

async function checkTableProjection() {
  const { publicProfileView } = require("../engine/status-api");
  const active = {
    id: "window", name: "Proxy window", number: 3, note: "Memo", groupId: "7", tag: "5", favorite: true,
    engine: "chromium", engineVersion: "latest", os: "Linux", osVersion: "Ubuntu",
    networkMode: "proxy", proxy: "http://example-user:example-pass@proxy.example.test:8080",
    advanced: { startUrls: "https://example.test/", blockUrls: "ignored.example.test" },
    privacy: { customArgs: "--headless" }, cookies: "fixture-cookie", prefs: { draft: "fixture" },
    platform: { accounts: [{ accountId: "account", url: "https://example.test", username: "account-user", password: "private", totpSecret: "private" }] },
  };
  const trash = { id: "trash", name: "Recycled window", number: 2, trashed: true, trashedAt: later };
  const profiles = new TrackedProfileMap([[active.id, active], [trash.id, trash]]);
  const running = new Map([[active.id, { running: true, engine: "firefox" }]]);
  const service = Object.assign(Object.create(LocalService.prototype), {
    engine: { profiles, running, publicProfileView, publicRunning: id => running.get(id) ?? { running: false },
      networkInfo: new Map([[active.id, { ip: "192.0.2.1", countryCode: "US" }]]), assignments: new Map(),
      status: () => assert.fail("a table query must not prepare a full status snapshot"),
    },
    data: { groups: [{ id: 7, projectName: "Project" }], labels: [{ id: 5, name: "Label", color: "#000000" }] },
    load: async () => {},
  });
  const request = options => service.request("profiles:query", options);
  const [full, table] = await Promise.all([request({}), request({ projection: "table", openStatus: true })]);
  const [row] = table.rows;
  assert.equal(table.total, full.total);
  assert.equal(row.openStatus, true);
  assert.equal(row.coreType, "Firefox");
  assert.equal(row.projectName, "Project");
  assert.equal(row.labelInfo[0].labelName, "Label");
  assert.equal(row.lastIp, "192.0.2.1");
  assert.equal(row.proxyUserName, "example-user", "row proxy actions still receive the normalized endpoint");
  assert.equal(row.windowPlatformList[0].platformPassword, "");
  assert.equal(row.windowPlatformList[0].accountId, "account");
  for (const key of Object.keys(row)) assert.deepEqual(row[key], full.rows[0][key], key);
  for (const key of ["advanced", "privacy", "prefs", "cookie", "cookies", "proxyInfoList", "platform", "defaultOpenUrl"])
    assert.ok(!Object.hasOwn(row, key), `the table does not ship ${key}`);
  assert.equal(full.rows[0].defaultOpenUrl[0], "https://example.test/");
  assert.ok(Buffer.byteLength(JSON.stringify(table)) < Buffer.byteLength(JSON.stringify(full)));
  const [recycled] = (await request({ projection: "table", isDelete: true })).rows;
  assert.equal(recycled.trashedAt, later);
  assert.equal(recycled.rev, profiles.revisionOf(trash.id));
}

async function checkStatusSnapshot(sqlite) {
  const fs = require("node:fs/promises");
  const os = require("node:os");
  const path = require("node:path");
  const { BrowserEngine } = require("../engine");
  const { ProfileStoreSqlite } = require("../automation/profile-store-sqlite");
  const { encryptCredentialJson } = require("../credential-crypto");
  const { KERNEL_POLICY_VERSION } = require("../engine/state-storage");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ob-status-query-"));
  const savedKey = process.env.OPENBROWSER_MASTER_KEY;
  const isSupported = ProfileStoreSqlite.isSupported;
  let engine, seed;
  try {
    process.env.OPENBROWSER_MASTER_KEY = "synthetic-test-status-query-key";
    engine = new BrowserEngine({ getPath: () => root });
    engine.kernelManager = { loadMeta: async () => {} };
    engine.sanitizeProfile = row => structuredClone(row);
    const records = [
      { id: "status-a", number: 1, name: "Bravo" },
      { id: "status-b", number: 2, name: "Alpha" },
      { id: "status-c", number: 3, name: "Charlie" },
    ];
    if (sqlite) {
      seed = new ProfileStoreSqlite({ dbPath: engine.dbFile, wal: true });
      await seed.init();
      seed.setMeta("kernelPolicyVersion", KERNEL_POLICY_VERSION);
      seed.saveProfiles(records);
      seed.close();
      seed = undefined;
    } else {
      ProfileStoreSqlite.isSupported = () => false;
      await fs.writeFile(engine.stateFile, encryptCredentialJson({ kernelPolicyVersion: KERNEL_POLICY_VERSION, profiles: records }));
    }
    await engine.init(null);
    assert.equal(engine.usingSqlite, sqlite);
    assert.deepEqual(Array.from(engine.profiles.values(), ({ id, number, name }) => ({ id, number, name })), records);
    const files = sqlite ? [engine.dbFile, engine.dbFile + "-wal"] : [engine.stateFile];
    const readFiles = () => Promise.all(files.map(file => fs.readFile(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    })));
    const disk = await readFiles();
    const profiles = engine.profiles;
    const version = profiles.version;
    const live = Array.from(profiles.values());
    const contents = structuredClone(live);
    const service = Object.assign(Object.create(LocalService.prototype), {
      file: path.join(root, "rebuild-local.json"), queue: Promise.resolve(), engine,
    });
    const backend = sqlite ? "sqlite" : "json";
    const attempted = [];
    const realPublicRunning = engine.publicRunning.bind(engine);
    const fault = Error("fixture status row 2 failed");
    let fail = true, temporaryRuntime = false;
    engine.publicRunning = id => {
      attempted.push(id);
      if (fail && id === "status-b") { fail = false; throw fault; }
      return temporaryRuntime && id === "status-a"
        ? { ...realPublicRunning(id), starting: true } : realPublicRunning(id);
    };
    const readPage = options => service.request("profiles:query", options);
    const statusState = () => [engine._statusCache, engine._statusPositions, engine._statusProfiles,
      engine._statusProfileVersion, engine._statusStamps, engine._statusInstance, engine._statusSequence];
    const beforeCold = statusState();
    await assert.rejects(readPage({}), error => error === fault);
    const afterColdFailure = statusState();
    const index = service.profileProjection;
    assert.ok(index, "saved metadata can be reused after a page runtime read fails");
    assert.deepEqual(attempted, ["status-a", "status-b"]);
    const retry = await readPage({ orderName: "windowName", orderType: "asc", pageSize: 2 });
    assert.equal(retry.total, 3, backend + ": a healthy retry must return the entire fleet, not the first partial row");
    assert.deepEqual(afterColdFailure, beforeCold, "a failed first read must not publish any status cache state");
    assert.deepEqual(retry.rows.map(row => row.id), ["status-b", "status-a"]);
    const nextPage = await readPage({ orderName: "windowName", orderType: "asc", pageSize: 2, pageIndex: 2 });
    assert.deepEqual(nextPage.rows.map(row => row.id), ["status-c"]);
    assert.equal(nextPage.total, 3);
    assert.equal(engine._statusCache, beforeCold[0], "pages never prepare the full status cache");
    assert.deepEqual(attempted, ["status-a", "status-b", "status-b", "status-a", "status-c"]);
    const describeRunning = engine.publicRunning;
    const publicProfileView = engine.publicProfileView;
    const decorate = service.decorate;
    const referenceReads = [];
    engine.running.set("status-c", { engine: "firefox" });
    engine.publicRunning = id => {
      referenceReads.push(id);
      return id === "status-c" ? { running: true, engine: "firefox" } : describeRunning(id);
    };
    engine.publicProfileView = () => { throw Error("reference reads do not copy full profiles"); };
    service.decorate = () => { throw Error("reference reads do not build full DTOs"); };
    try {
      assert.deepEqual(await service.request("profiles:references", { dirIds: ["status-c", "status-a"] }), {
        total: 2, rows: [
          { dirId: "status-a", windowSortNum: 1, coreType: "Chrome" },
          { dirId: "status-c", windowSortNum: 3, coreType: "Firefox" },
        ],
      });
      assert.deepEqual(await service.request("profiles:references", { sortNums: [2] }), {
        total: 1, rows: [{ dirId: "status-b", windowSortNum: 2, coreType: "Chrome" }],
      });
      assert.deepEqual(referenceReads, ["status-c"], "reference reads describe running windows only");
      assert.equal(engine._statusCache, beforeCold[0]);
    } finally {
      engine.running.delete("status-c");
      engine.publicRunning = describeRunning;
      engine.publicProfileView = publicProfileView;
      service.decorate = decorate;
    }
    const warm = engine.status();
    assert.equal(engine.status(), warm, "subsequent status reads reuse the completed snapshot");
    assert.equal(service.profileIndex(), index, "ordered pages preserve the existing search projection");

    // A rebuild after invalidation may also fail. An unpublished row with a
    // transient runtime value must not affect the last accepted cursor.
    const cursor = engine.statusDelta(null, { includeCursor: true }).cursor;
    const positions = engine._statusPositions;
    engine.invalidateStatusCache();
    fail = temporaryRuntime = true;
    assert.throws(() => engine.status(), error => error === fault);
    assert.equal(engine._statusCache, null);
    assert.equal(engine._statusPositions, positions, "a failed rebuild must not replace the accepted position index");
    assert.deepEqual(index.snapshot, live);
    temporaryRuntime = false;
    assert.equal((await readPage({})).total, 3);
    assert.equal(engine._statusCache, null);
    const delta = engine.statusDelta(cursor, { includeCursor: true, includeWatermark: false });
    assert.deepEqual({ full: delta.full, rows: delta.rows, removed: delta.removed }, { full: false, rows: [], removed: [] });
    assert.equal(service.profileProjection, index, "a same-version status rebuild does not rebuild membership and ordering");
    assert.equal(engine.profiles, profiles);
    assert.equal(profiles.version, version);
    assert.deepEqual(Array.from(profiles.values()), contents);
    assert.ok(Array.from(profiles.values()).every((row, index) => row === live[index]), "reads must not replace profile objects");
    assert.deepEqual(await readFiles(), disk, "projection and retry must not touch the durable store");
  } finally {
    seed?.close();
    engine?.sqliteStore?.close();
    ProfileStoreSqlite.isSupported = isSupported;
    if (savedKey === undefined) delete process.env.OPENBROWSER_MASTER_KEY;
    else process.env.OPENBROWSER_MASTER_KEY = savedKey;
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function main() {
  await checkTableProjection();
  const { ProfileStoreSqlite } = require("../automation/profile-store-sqlite");
  const errors = [];
  for (const sqlite of ProfileStoreSqlite.isSupported() ? [true, false] : [false]) {
    try { await checkStatusSnapshot(sqlite); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "status query recovery failed");
  console.log("PROFILE_QUERY_SELFTEST OK (ordered dates, table projection, paging and status snapshot recovery)");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
