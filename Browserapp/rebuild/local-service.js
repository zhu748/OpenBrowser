"use strict";
const { localStorePath, readLocalStore, writeLocalStore } = require("./local-store");
const clone = (v) => structuredClone(v);
const { fromRoxy, toRoxy } = require("./profile-dto");
const { buildProfileIndex, refreshProfileIndex, buildProfileLookups, decorateProfile } = require("./profile-index");
const { resolveLocalRoute } = require("./local-route-registry");

function removeLegacyActivityNotifications(data) {
  if (!Array.isArray(data.notifications) || !data.notifications.length || !Array.isArray(data.activity)) return false;
  const activity = data.activity.map(row => ({ action: row?.action, time: Date.parse(row?.at) }));
  const retained = data.notifications.filter(notice => {
    if (notice?.title !== "本地操作记录" || notice.source || typeof notice.message !== "string") return true;
    const time = Date.parse(notice.at);
    // Legacy writes created both timestamps in the same synchronous operation.
    return !activity.some(row => row.action === notice.message && Math.abs(row.time - time) <= 1000);
  });
  if (retained.length === data.notifications.length) return false;
  data.notifications = retained;
  return true;
}

function snapshotLocalFields(data, fields) {
  return clone(Object.fromEntries(fields.filter(field => Object.hasOwn(data, field)).map(field => [field, data[field]])));
}

class LocalService {
  constructor({
    engine,
    root,
    dialog,
    window,
    proxyStore,
    accountStore,
    automation,
    beforeRemove,
    isSynchronizing,
    readInitialStore,
  }) {
    Object.assign(this, {
      engine,
      root,
      dialog,
      window,
      proxyStore,
      accountStore,
      automation,
      beforeRemove,
      readInitialStore,
    });
    this.queue = Promise.resolve();
    this.extensions = new (require("./extensions").Extensions)(this);
    this.robot = new (require("./cookie-robot").CookieRobot)({
      root,
      engine,
      isSynchronizing,
      notify: (job) =>
        this.request("notifications:append", {
          title: "Cookie Robot",
          message: `${this.engine.profiles.get(job.profileId)?.name || job.profileId}: ${job.status}${job.error ? " — " + job.error : ""}`,
        }),
    });
    this.agent = new (require("./agent-service").AgentService)({
      root,
      engine,
      dialog,
      window,
      localRequest: (method, payload) => this.request(method, payload),
    });
    this.file = localStorePath(root);
  }
  resolveInputs(input) {
    const p = clone(input);
    const proxy = p.proxyInfoList?.[0] || p;
    const proxyId =
      proxy.moduleId || (proxy.proxyCategory !== "noproxy" && proxy.id);
    if (proxyId && (p.proxyInfoList?.length || p.moduleId)) {
      const record = this.proxyStore?.().get(String(proxyId));
      if (!record) throw Error("所选代理不存在，请重新选择");
      p.proxyInfoList = [{ ...record, moduleId: record.id }];
    }
    const accountIds = p.platformUrlIds || [];
    if (!Array.isArray(accountIds)) throw Error("平台账号 ID 必须是数组");
    if (accountIds.length) {
      const store = this.accountStore?.();
      if (!store) throw Error("账号库尚未就绪");
      // Resolve only explicitly selected IDs in the main process. List DTOs are redacted.
      const selected = new Set(accountIds);
      p.windowPlatformList = [
        ...(p.windowPlatformList || []).filter(
          (row) => !selected.has(row.accountId || row.id),
        ),
        ...accountIds.map((id) => {
          const account = store.get(String(id));
          return {
            accountId: account.id,
            id: account.id,
            platformUrl: account.url,
            platformUserName: account.username,
            platformPassword: account.password,
            platformEfa: account.totpSecret,
          };
        }),
      ];
    }
    return p;
  }
  async load() {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.loadOnce().catch((error) => {
      this.data = undefined;
      this.loadPromise = null;
      throw error;
    });
    return this.loadPromise;
  }
  async loadOnce() {
    if (this.data) return;
    let migrated = false;
    try {
      const readInitialStore = this.readInitialStore;
      this.readInitialStore = undefined;
      const loaded = await (readInitialStore ? readInitialStore() : readLocalStore(this.file));
      this.data = loaded.data;
      this.localStoreLayout = loaded.layout;
      migrated = loaded.legacy;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      this.localStoreLayout = undefined;
      this.data = {
        version: 1,
        groups: [],
        templates: [],
        filters: [],
        settings: {},
        skills: [],
        tasks: [],
      };
    }
    if (this.data.version !== 1) throw Error("Unsupported local store version");
    migrated = removeLegacyActivityNotifications(this.data) || migrated;
    if (Object.hasOwn(this.data, "pendingProfileRelations")) {
      await require("./profile-relations").restoreProfileRelations(this.engine, this.data.pendingProfileRelations);
      delete this.data.pendingProfileRelations;
      migrated = true;
    }
    // The old renderer kept group labels in its own origin's localStorage.
    // Recover groups still referenced by original backend profiles on first load.
    const knownGroups = new Set(this.data.groups.map(group => String(group.id)));
    for (const profile of this.engine.profiles.values()) {
      const groupId = String(profile.groupId || "");
      if (!groupId || knownGroups.has(groupId)) continue;
      this.data.groups.push({
        id: groupId,
        project_id: groupId,
        projectName: profile.group_name || groupId,
      });
      knownGroups.add(groupId);
      migrated = true;
    }
    if (migrated) await this.save();
  }
  async save(section) {
    this.localStoreLayout = await writeLocalStore(this.file, this.data, this.localStoreLayout, section);
  }
  readSetting(key) {
    return this.enqueueLocal(() => clone(this.data.settings?.[key]));
  }
  profileLookups() {
    const { groups, labels } = this.data;
    const cached = this.profileCatalog;
    if (cached && cached.groups === groups && cached.labels === labels) return cached;
    return this.profileCatalog = { groups, labels, ...buildProfileLookups(groups, labels) };
  }
  profileIndex() {
    const { profiles } = this.engine;
    const version = profiles?.version;
    const fromSavedProfiles = version !== undefined && typeof this.engine.publicProfileView === "function";
    const snapshot = fromSavedProfiles ? null : this.engine.status();
    const lookups = this.profileLookups();
    const cached = this.profileProjection;
    if (cached?.fromSavedProfiles === fromSavedProfiles) {
      const reusable = fromSavedProfiles
        ? cached.profiles === profiles && (cached.version === version || refreshProfileIndex(cached, version))
        : cached.snapshot === snapshot;
      if (reusable) {
        cached.lookups = lookups;
        return cached;
      }
    }
    return this.profileProjection = buildProfileIndex({
      snapshot: snapshot ?? [...profiles.values()], profiles, version, lookups, fromSavedProfiles,
    });
  }
  decorate(profile, lookups = this.profileLookups()) {
    return decorateProfile(profile, lookups);
  }
  request(method, payload = {}) {
    // The original engine owns process/proxy concurrency. Do not hold local JSON
    // writes or status reads behind a long browser launch or network probe.
    const route = resolveLocalRoute(method);
    const invoke = () => route.handle(this, payload, method);
    if (route.execution === "parallel")
      return route.requiresLocalData ? this.load().then(invoke) : Promise.resolve().then(invoke);
    return this.enqueueLocal(invoke, route.rollbackFields);
  }
  enqueueLocal(invoke, rollbackFields = []) {
    // Serializing local mutations prevents lost updates; failures never poison the queue.
    const run = this.queue.then(async () => {
      await this.load();
      // The queue also orders reads and operations whose store owns rollback.
      if (!rollbackFields.length) return invoke();
      const previous = snapshotLocalFields(this.data, rollbackFields);
      try {
        return await invoke();
      } catch (error) {
        if (error?.code === "PROFILE_RELATIONS_RECOVERY_PENDING") {
          this.data = undefined;
          this.loadPromise = null;
          this.profileProjection = undefined;
        } else {
          for (const field of rollbackFields) {
            if (Object.hasOwn(previous, field)) this.data[field] = previous[field];
            else delete this.data[field];
          }
        }
        throw error;
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  async dispatch(method, payload) {
    const route = resolveLocalRoute(method);
    return route.handle(this, payload, method);
  }
}
module.exports = { LocalService, fromRoxy, toRoxy };
