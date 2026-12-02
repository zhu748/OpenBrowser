"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const credentials = require("../credential-crypto");
const { writeRawAtomically } = require("../engine/state-storage");

const preferenceFields = new Set(["settings", "filters", "activity", "notifications"]);
const partitionFormat = "OpenBrowserLocalStore";
const preferencesFormat = "OpenBrowserLocalPreferences";
const localStorePath = root => path.join(root, "rebuild-local.json");
const preferenceFile = (file, slot) => `${file}.preferences-${slot}.enc`;
const record = value => value && typeof value === "object" && !Array.isArray(value);
const incomplete = (message, cause) => Object.assign(Error(message, { cause }), { code: "LOCAL_STORE_INCOMPLETE" });

async function readPrimary(file) {
  try { return await fs.readFile(file); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    for (const slot of [0, 1]) {
      const companion = await fs.lstat(preferenceFile(file, slot)).catch(cause => {
        if (cause.code !== "ENOENT") throw cause;
        return null;
      });
      if (companion) throw incomplete("工作台主存储缺失，已保留加密偏好文件", error);
    }
    throw error;
  }
}

function decodePrimary(bytes) {
  const legacy = credentials.getFormat(bytes) === "plaintext";
  const value = legacy ? JSON.parse(bytes.toString("utf8")) : credentials.decryptCredentialJson(bytes);
  if (value?.version === 1) return { data: value, legacy, layout: null };
  if (legacy || value?.version !== 2 || value.format !== partitionFormat)
    throw Error("Unsupported local store version");
  const { preferences: layout, data } = value;
  if (!record(layout) || ![0, 1].includes(layout.slot) || typeof layout.id !== "string" || !layout.id ||
      !record(data) || data.version !== 1 || Object.keys(data).some(key => preferenceFields.has(key)))
    throw incomplete("工作台主存储索引无效");
  return { data, legacy, layout };
}

async function readPreferences(file, layout) {
  try {
    const bytes = await fs.readFile(preferenceFile(file, layout.slot));
    if (credentials.getFormat(bytes) === "plaintext") throw Error("Preferences must be encrypted");
    const value = credentials.decryptCredentialJson(bytes);
    if (value?.version !== 1 || value.format !== preferencesFormat || value.id !== layout.id ||
        !record(value.data) || Object.keys(value.data).some(key => !preferenceFields.has(key)))
      throw Error("Invalid preference document");
    return value.data;
  } catch (error) {
    throw incomplete("工作台偏好文件缺失、损坏或与主存储不匹配", error);
  }
}

async function readLocalStore(file) {
  let bytes = await readPrimary(file);
  for (let attempt = 0; ; attempt++) {
    const state = decodePrimary(bytes);
    if (!state.layout) return state;
    try {
      return { ...state, data: { ...state.data, ...await readPreferences(file, state.layout) } };
    } catch (error) {
      // A reader may hold an old index while a later checkpoint reuses its slot.
      if (attempt >= 2) throw error;
      const current = await readPrimary(file);
      if (current.equals(bytes)) throw error;
      bytes = current;
    }
  }
}

function prepareLocalStore(root, { prefetch = true } = {}) {
  const file = localStorePath(root);
  let prepared = prefetch ? readLocalStore(file) : undefined;
  // A failed startup read must not pin the failure for the first workbench request.
  function release() { prepared = undefined; }
  prepared?.catch(release);
  function read() { return prepared ?? readLocalStore(file); }
  return {
    read,
    take() {
      const opening = read();
      release();
      return opening;
    },
    release,
  };
}

function encodeLocalStore(data) {
  return credentials.encryptCredentialJson(data);
}

function selectFields(data, preferences) {
  return Object.fromEntries(Object.entries(data).filter(([key]) => preferenceFields.has(key) === preferences));
}

async function writeLocalStore(file, data, layout, section = "all") {
  if (!["all", "metadata", "preferences"].includes(section)) throw Error("Unknown local store section");
  // Create a readable primary before installing any companion, even in a new workspace.
  if (layout === undefined || (!layout && section !== "preferences")) {
    await writeRawAtomically(file, encodeLocalStore(data));
    return null;
  }
  const changeLayout = !layout || section === "all";
  const next = changeLayout ? { slot: layout ? 1 - layout.slot : 0, id: randomUUID() } : layout;
  if (section !== "metadata") {
    const preferences = { version: 1, format: preferencesFormat, id: next.id, data: selectFields(data, true) };
    await writeRawAtomically(preferenceFile(file, next.slot), encodeLocalStore(preferences));
  }
  if (section !== "preferences" || changeLayout) {
    const primary = { version: 2, format: partitionFormat, preferences: next, data: selectFields(data, false) };
    await writeRawAtomically(file, encodeLocalStore(primary));
  }
  return next;
}

module.exports = { localStorePath, prepareLocalStore, readLocalStore, encodeLocalStore, writeLocalStore };
