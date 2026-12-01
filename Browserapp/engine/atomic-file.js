"use strict";

const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const TRANSIENT_WRITE_ERRORS = new Set(["ENOENT", "EEXIST", "EINVAL", "EBUSY", "EAGAIN"]);

// Directory handles are unsupported on some Windows filesystems.
async function syncDirectory(directory) {
  try {
    const handle = await fsp.open(directory, "r");
    try { await handle.sync(); }
    finally { await handle.close(); }
  } catch (_) {}
}

async function openedStageIdentity(handle) {
  try {
    const stat = await handle.stat({ bigint: true });
    const { dev, ino } = stat;
    if (stat.isFile() && typeof dev === "bigint" && dev >= 0n && typeof ino === "bigint" && ino > 0n)
      return { dev, ino };
  } catch (_) { /* Some filesystems cannot report a stable identity. */ }
  return null;
}

async function matchesStageIdentity(file, identity) {
  const stat = await fsp.lstat(file, { bigint: true });
  return stat.isFile() && stat.dev === identity.dev && stat.ino === identity.ino;
}

// An optional synchronous check authorizes this replacement immediately
// before dispatching rename. It must run again if a filesystem retry occurs.
async function writeRawAtomically(filePath, value, mode = 0o600, { beforeReplace, maxAttempts = 4 } = {}) {
  const directory = path.dirname(filePath);
  let payload = value;
  for (let attempt = 1; ; attempt += 1) {
    await fsp.mkdir(directory, { recursive: true });
    // Prepare a deferred payload only after the destination directory is usable,
    // and reuse those bytes if the replacement is retried.
    if (attempt === 1 && typeof value === "function") payload = value();
    const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
    let handle = null, stageIdentity = null, authorizing = false;
    try {
      handle = await fsp.open(temporary, "wx", mode);
      stageIdentity = await openedStageIdentity(handle);
      await handle.writeFile(payload, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      authorizing = true;
      if (stageIdentity && !await matchesStageIdentity(temporary, stageIdentity))
        throw Object.assign(Error("Atomic staging file changed before replacement"), { code: "ATOMIC_STAGE_CHANGED" });
      beforeReplace?.();
      authorizing = false;
      await fsp.rename(temporary, filePath);
      stageIdentity = null;
      await syncDirectory(directory);
      return;
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      // A path can change even after a successful exclusive open. Never
      // clean up without evidence that it still names the file we opened.
      if (stageIdentity) {
        try { if (await matchesStageIdentity(temporary, stageIdentity)) await fsp.unlink(temporary); }
        catch (_) { /* best effort: do not hide the original write failure */ }
      }
      if (authorizing || !TRANSIENT_WRITE_ERRORS.has(error?.code) || attempt >= maxAttempts) throw error;
      await delay(5 * attempt);
    }
  }
}

module.exports = { syncDirectory, writeRawAtomically };
