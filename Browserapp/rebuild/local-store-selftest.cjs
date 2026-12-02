"use strict";

const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { LocalService } = require("./local-service");
const { encodeLocalStore, prepareLocalStore, readLocalStore, writeLocalStore } = require("./local-store");
const { startupConfig } = require("./local-api");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ob-local-store-"));
  const file = path.join(root, "rebuild-local.json");
  const oldKey = process.env.OPENBROWSER_MASTER_KEY;
  process.env.OPENBROWSER_MASTER_KEY = randomBytes(32).toString("hex");
  t.after(async () => {
    if (oldKey === undefined) delete process.env.OPENBROWSER_MASTER_KEY;
    else process.env.OPENBROWSER_MASTER_KEY = oldKey;
    await fs.rm(root, { recursive: true, force: true });
  });
  const data = {
    version: 1,
    groups: [],
    templates: [{ id: 1, content: "template-secret-fixture".repeat(10000) }],
    filters: [{ filter_name: "Old" }],
    settings: {
      filterSort: [{ name: "Old", sort: 1 }],
      localApi: { open: false, port: 50327, apiAllowLan: false },
      defaultProfileId: "launch-fixture",
      quickTemplate: { cookie: "preference-secret-fixture" },
    },
    extraLegacyField: { keep: true },
  };
  await fs.writeFile(file, encodeLocalStore(data));
  const open = options => new LocalService({ root, engine: { profiles: new Map() }, ...options });
  return { root, file, data, open, companion: slot => `${file}.preferences-${slot}.enc` };
}

async function traceReplacement(operation, failTarget) {
  const rename = fs.rename, targets = [];
  fs.rename = async (from, to) => {
    targets.push(to);
    if (to === failTarget) throw Object.assign(Error("Injected workbench replacement failure"), { code: "ENOSPC" });
    return rename(from, to);
  };
  try { await operation(); }
  finally { fs.rename = rename; }
  return targets;
}

test("legacy preferences migrate and subsequent writes replace only their partition", async t => {
  const { root, file, data, open, companion } = await fixture(t);
  const service = open(), hot = companion(0);
  assert.deepEqual(await traceReplacement(() => service.request("settings:set", { language: "en" })), [hot, file]);
  const primary = await fs.readFile(file);
  assert.deepEqual(await traceReplacement(async () => {
    await service.request("activity:append", { action: "open-workbench" });
    await service.request("notifications:append", { title: "Fixture", message: "Saved" });
    await service.request("groups:save", { id: "local-default", pinStatus: 1 });
  }), [hot, hot, hot]);
  assert.deepEqual(await fs.readFile(file), primary);
  const preferences = await fs.readFile(hot);
  assert.ok(preferences.length < primary.length / 10);
  assert.ok(!preferences.includes(Buffer.from("preference-secret-fixture")));
  assert.ok(!primary.includes(Buffer.from("template-secret-fixture")));
  assert.deepEqual(await traceReplacement(() => service.request("groups:save", { projectName: "Stored group" })), [file]);
  assert.deepEqual(await fs.readFile(hot), preferences);
  const restarted = open();
  const settings = await restarted.request("settings:get");
  assert.deepEqual(settings, { ...data.settings, language: "en", defaultProjectPin: 1 });
  assert.deepEqual(await startupConfig(root), data.settings.localApi);
  assert.equal((await restarted.request("notifications:list"))[0].message, "Saved");
  const reopened = (await readLocalStore(file)).data;
  assert.equal(reopened.activity[0].action, "open-workbench");
  assert.deepEqual(reopened.templates, data.templates);
  assert.deepEqual(reopened.extraLegacyField, data.extraLegacyField);
});

test("migration publishes the index last and safely retries an interrupted replacement", async t => {
  const { file, data, open, companion } = await fixture(t);
  const primary = await fs.readFile(file), service = open();
  const targets = await traceReplacement(() => assert.rejects(
    service.request("settings:set", { language: "en" }), { code: "ENOSPC" }), file);
  assert.deepEqual(targets, [companion(0), file]);
  assert.deepEqual(await fs.readFile(file), primary);
  assert.deepEqual(await service.request("settings:get"), data.settings);
  const restarted = open();
  assert.deepEqual(await restarted.request("settings:get"), data.settings);
  await restarted.request("settings:set", { language: "zh-CN" });
  assert.equal((await open().request("settings:get")).language, "zh-CN");
});

test("filter and order updates roll back together on a preference replacement error", async t => {
  const { file, open, companion } = await fixture(t);
  const service = open(), rename = () => service.request("filters:save", { old_filter_name: "Old", new_filter_name: "New" });
  await service.request("settings:set", { language: "en" });
  const hot = companion(0), before = await fs.readFile(hot);
  assert.deepEqual(await traceReplacement(() => assert.rejects(rename(), { code: "ENOSPC" }), hot), [hot]);
  assert.deepEqual(await fs.readFile(hot), before);
  assert.deepEqual(await service.request("filters:list"), [{ filter_name: "Old" }]);
  assert.equal((await service.request("settings:get")).filterSort[0].name, "Old");
  await rename();
  const saved = (await readLocalStore(file)).data;
  assert.equal(saved.filters[0].filter_name, "New");
  assert.equal(saved.settings.filterSort[0].name, "New");
});

test("a full checkpoint leaves the committed slot readable until its index is replaced", async t => {
  const { file, open, companion } = await fixture(t);
  await open().request("settings:set", { language: "en" });
  const previous = await readLocalStore(file);
  const primary = await fs.readFile(file), active = await fs.readFile(companion(0));
  const next = { ...previous.data, groups: [{ id: "added", projectName: "Added" }], settings: { language: "fr" } };
  const checkpoint = () => writeLocalStore(file, next, previous.layout);
  assert.deepEqual(await traceReplacement(() => assert.rejects(checkpoint(), { code: "ENOSPC" }), file), [companion(1), file]);
  assert.deepEqual(await fs.readFile(file), primary);
  assert.deepEqual(await fs.readFile(companion(0)), active);
  assert.deepEqual(await readLocalStore(file), previous);
  const layout = await checkpoint();
  assert.equal(layout.slot, 1);
  assert.deepEqual((await readLocalStore(file)).data, next);
});

test("readers retry if two checkpoints reuse the slot of the index they opened", { timeout: 5000 }, async t => {
  const { file, open, companion } = await fixture(t);
  await open().request("settings:set", { language: "en" });
  const previous = await readLocalStore(file);
  const read = fs.readFile, entered = Promise.withResolvers(), release = Promise.withResolvers();
  fs.readFile = async (target, ...args) => {
    if (target === companion(0)) { entered.resolve(); await release.promise; }
    return read(target, ...args);
  };
  const opening = readLocalStore(file);
  try {
    await entered.promise;
    const next = { ...previous.data, settings: { language: "fr" } };
    const layout = await writeLocalStore(file, next, previous.layout);
    const newer = { ...previous.data, settings: { language: "de" } };
    await writeLocalStore(file, newer, layout);
    release.resolve();
    assert.deepEqual((await opening).data, newer);
  } finally {
    release.resolve();
    fs.readFile = read;
    await opening.catch(() => {});
  }
});

test("missing or damaged split documents are preserved and block replacement", async t => {
  const { file, open, companion } = await fixture(t);
  await open().request("settings:set", { language: "en" });
  const primary = await fs.readFile(file), hot = companion(0);
  const preferences = await fs.readFile(hot), damaged = Buffer.from(preferences);
  damaged[damaged.length - 1] ^= 1;
  await fs.writeFile(hot, damaged);
  const set = () => open().request("settings:set", { language: "fr" });
  await assert.rejects(set(), { code: "LOCAL_STORE_INCOMPLETE" });
  assert.deepEqual(await fs.readFile(hot), damaged);
  await fs.unlink(hot);
  await assert.rejects(set(), { code: "LOCAL_STORE_INCOMPLETE" });
  assert.deepEqual(await fs.readFile(file), primary);
  await fs.writeFile(hot, preferences);
  await fs.unlink(file);
  await assert.rejects(set(), { code: "LOCAL_STORE_INCOMPLETE" });
  assert.deepEqual(await fs.readFile(hot), preferences);
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
});

test("API, launcher and first workbench request share a single read in both disk formats", async t => {
  for (const split of [false, true]) {
    await t.test(split ? "split preferences" : "encrypted single file", async t => {
      const { root, file, data, open, companion } = await fixture(t);
      if (split) await open().request("settings:set", { language: "en" });
      const read = fs.readFile, reads = [];
      fs.readFile = (target, ...args) => { reads.push(target); return read(target, ...args); };
      try {
        const startup = prepareLocalStore(root);
        const config = startupConfig(root, startup.read);
        const launch = startup.read().then(({ data }) => data.settings.defaultProfileId);
        const service = open({ readInitialStore: startup.take });
        const [api, defaultId, settings] = await Promise.all([config, launch, service.request("settings:get")]);
        assert.deepEqual(api, data.settings.localApi);
        assert.equal(defaultId, data.settings.defaultProfileId);
        assert.equal(settings.defaultProfileId, defaultId);
        assert.deepEqual(reads, split ? [file, companion(0)] : [file]);
        const edit = service.request("settings:set", { defaultProfileId: "updated" });
        assert.equal(await service.readSetting("defaultProfileId"), "updated", "the launcher waits for queued edits");
        await edit;
        assert.equal((await startup.read()).data.settings.defaultProfileId, "updated", "the startup snapshot was released");
      } finally { fs.readFile = read; }
    });
  }
});

test("a prepared plaintext snapshot defers project recovery and a failed migration reads again", async t => {
  const { root, file, data, open } = await fixture(t);
  const plaintext = JSON.stringify(data);
  await fs.writeFile(file, plaintext);
  const startup = prepareLocalStore(root);
  assert.deepEqual(await startupConfig(root, startup.read), data.settings.localApi);
  assert.equal(await fs.readFile(file, "utf8"), plaintext, "the API startup read must not write before engine recovery");
  const engine = { profiles: new Map([["launch-fixture", { groupId: "recovered", group_name: "Recovered" }]]) };
  const service = open({ engine, readInitialStore: startup.take });
  await traceReplacement(() => assert.rejects(service.load(), { code: "ENOSPC" }), file);
  assert.equal(await fs.readFile(file, "utf8"), plaintext);
  const restored = { ...data, settings: { ...data.settings, defaultProfileId: "restored-from-disk" } };
  await fs.writeFile(file, JSON.stringify(restored));
  assert.equal(await service.readSetting("defaultProfileId"), "restored-from-disk");
  const saved = await readLocalStore(file);
  assert.equal(saved.legacy, false);
  assert.equal(saved.data.groups[0].projectName, "Recovered");
});

test("missing or temporarily unreadable startup data can be loaded later by the workbench", async t => {
  const { root, file, data, open } = await fixture(t);
  const read = fs.readFile;
  const error = Object.assign(Error("Injected workbench read failure"), { code: "EIO" });
  fs.readFile = async (target, ...args) => {
    if (target === file) throw error;
    return read(target, ...args);
  };
  const startup = prepareLocalStore(root);
  try { await assert.rejects(startupConfig(root, startup.read), cause => cause === error); }
  finally { fs.readFile = read; }
  assert.equal(await open({ readInitialStore: startup.take }).readSetting("defaultProfileId"), "launch-fixture");

  await fs.unlink(file);
  const uninitialized = prepareLocalStore(root);
  assert.deepEqual(await startupConfig(root, uninitialized.read), {});
  await fs.writeFile(file, encodeLocalStore(data));
  assert.equal(await open({ readInitialStore: uninitialized.take }).readSetting("defaultProfileId"), "launch-fixture");
});

test("invalid API preferences do not discard a usable workbench snapshot", async t => {
  const { root, file, data, open } = await fixture(t);
  data.settings.localApi.port = "invalid";
  await fs.writeFile(file, encodeLocalStore(data));
  const startup = prepareLocalStore(root);
  await assert.rejects(startupConfig(root, startup.read), /配置损坏/);
  const original = await startup.read();
  const service = open({ readInitialStore: startup.take });
  await service.load();
  assert.strictEqual(service.data, original.data);
  assert.equal(await service.readSetting("defaultProfileId"), "launch-fixture");
});
