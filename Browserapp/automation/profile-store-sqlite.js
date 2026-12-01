'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  EngineStateUnavailableError,
  inspectSQLiteDatabase,
  loadEngineStartupState,
  writeRawAtomically,
} = require('../engine/state-storage');
// profiles.data 含代理凭据/Cookies，落库前整体加密（与 state-storage 同一套 credential-crypto），读路径兼容明文
const credentialCrypto = require('../credential-crypto');
// Shared with engine/profile-revisions.js: one hash definition backs both the
// row-diff map here and the engine-side revision counters, so they can never
// drift apart (a change in either consumer silently invalidates the other's
// change detection otherwise).
const { profileDataHash: sharedProfileDataHash } = require('../engine/profile-revisions');

// Retained for older diagnostics consumers; plaintext writes are now refused.
let plaintextFallbackUsed = false;

function encodeProfileData(profile) {
  try {
    return credentialCrypto.encryptCredential(JSON.stringify(profile));
  } catch (error) {
    throw Object.assign(new Error('Profile encryption failed; existing data was preserved', { cause: error }), {
      code: 'CREDENTIAL_ENCRYPTION_FAILED',
    });
  }
}

/**
 * Decode with error detail. A row that fails to decrypt or parse used to
 * return null and vanish silently from every list; callers now get the reason
 * so they can quarantine the row and surface the loss to diagnostics.
 */
function tryDecodeProfileData(text) {
  try {
    // node:sqlite 对 BLOB 读回 Uint8Array（非 Buffer），必须归一后才能识别加密头
    const raw = (text instanceof Uint8Array && !Buffer.isBuffer(text)) ? Buffer.from(text) : text;
    if (credentialCrypto.isEncrypted(raw)) {
      return { profile: JSON.parse(credentialCrypto.decryptCredential(raw)), error: '' };
    }
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(Buffer.from(raw).toString('utf8'));
    return { profile: parsed, error: '' };
  } catch (error) {
    return { profile: null, error: String(error?.message || error) };
  }
}

class ProfileStoreSqlite {
  /**
   * @param {Object} options
   * @param {string} options.dbPath Path to openbrowser-data.db
   * @param {string} [options.legacyJsonPath] Path to openbrowser-engine.json
   * @param {boolean} [options.wal=true] Enable WAL journal mode
   * @param {boolean} [options.backupOldJson=true] Rename legacy json to .migrated.bak on success
   */
  constructor(options = {}) {
    if (!options.dbPath) {
      throw new Error('dbPath is required for ProfileStoreSqlite');
    }
    this.dbPath = path.resolve(options.dbPath);
    this.legacyJsonPath = options.legacyJsonPath ? path.resolve(options.legacyJsonPath) : null;
    this.enableWal = options.wal !== false;
    this.backupOldJson = options.backupOldJson !== false;
    this.db = null;
    this.isOpen = false;
    this._statements = {};
    this._assignmentSnapshot = null;
  }

  /**
   * Check whether node:sqlite is supported in the current runtime.
   * @returns {boolean}
   */
  static isSupported() {
    try {
      const sqlite = require('node:sqlite');
      return typeof sqlite?.DatabaseSync === 'function';
    } catch (_) {
      return false;
    }
  }

  /**
   * Initialize the SQLite store, performing migration from legacy JSON if needed.
   * Returns an object { migrated: boolean, error?: Error }.
   */
  async init({ beforeBackupMigration, validateLegacySnapshot } = {}) {
    if (this.isOpen && this.db) return { migrated: false };

    let migrated = false;
    const dbDir = path.dirname(this.dbPath);
    fs.mkdirSync(dbDir, { recursive: true });

    const current = inspectSQLiteDatabase(this.dbPath);
    if (this.legacyJsonPath && current?.size === 0) {
      throw new EngineStateUnavailableError(new Error('Existing SQLite file is zero bytes'), 'SQLite database');
    }
    // Never import over an existing SQLite database, even an intentionally empty store.
    const source = !current && this.legacyJsonPath ? await loadEngineStartupState(this.legacyJsonPath) : null;
    if (source) {
      // The desktop has an additional runtime shape contract. Standalone
      // archival callers can still retain historical records as-is.
      validateLegacySnapshot?.(source);
      if (source.recovered) {
        try { await beforeBackupMigration?.(source.saved); }
        catch (error) { throw new EngineStateUnavailableError(error, 'committed engine backup'); }
      }
      // Initial parsing and preflight yield. Do not adopt old state over a
      // database that appeared while checking the recovery source.
      if (inspectSQLiteDatabase(this.dbPath)) {
        throw new EngineStateUnavailableError(new Error('SQLite database appeared during the legacy import'), 'SQLite database');
      }
      try {
        await this._performMigration(source);
        migrated = true;
      } catch (err) {
        // The authoritative source could not be read, before any DB was opened.
        if (err instanceof EngineStateUnavailableError) throw err;
        // Safe rollback: clean up partial db files and re-throw so engine falls back to JSON
        this.close();
        this._removeDbFiles();
        throw new Error(`SQLite migration failed; safely reverting to legacy JSON: ${err.message}`);
      }
    }

    if (!this.isOpen) {
      if (!current) inspectSQLiteDatabase(this.dbPath);
      try {
        this._openDatabase();
        this._createSchema();
        this._prepareStatements();
      } catch (error) {
        this.close();
        throw error;
      }
    }

    try {
      await this._encryptLegacyMigrationBackups();
    } catch (error) {
      this.close();
      throw new Error('Cannot secure legacy migration backups; existing data was preserved', { cause: error });
    }
    return source?.recovered ? { migrated, recovered: true } : { migrated };
  }

  async _encryptLegacyMigrationBackups() {
    if (!this.legacyJsonPath) return;
    const directory = path.dirname(this.legacyJsonPath);
    const prefix = path.basename(this.legacyJsonPath) + '.migrated-';
    let entries;
    try { entries = await fs.promises.readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(prefix) || !/^\d+\.bak$/.test(entry.name.slice(prefix.length))) continue;
      const target = path.join(directory, entry.name);
      const raw = await fs.promises.readFile(target);
      if (!credentialCrypto.isEncrypted(raw)) {
        await writeRawAtomically(target, credentialCrypto.encryptCredential(raw));
      }
    }
  }

  _openDatabase() {
    this.db = new DatabaseSync(this.dbPath);
    if (this.enableWal) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.isOpen = true;
  }

  _createSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT,
        note TEXT,
        sort INTEGER DEFAULT 0,
        created_at TEXT,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        number INTEGER,
        name TEXT NOT NULL,
        group_id TEXT,
        trashed INTEGER DEFAULT 0,
        trashed_at TEXT,
        created_at TEXT,
        updated_at TEXT,
        data TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_profiles_trashed ON profiles(trashed);
      CREATE INDEX IF NOT EXISTS idx_profiles_group_id ON profiles(group_id);
      CREATE INDEX IF NOT EXISTS idx_profiles_number_id ON profiles(number, id);
      DROP INDEX IF EXISTS idx_profiles_number;
      CREATE INDEX IF NOT EXISTS idx_profiles_name ON profiles(name);
      CREATE INDEX IF NOT EXISTS idx_groups_sort ON groups(sort);

      CREATE TABLE IF NOT EXISTS extensions (
        id TEXT PRIMARY KEY,
        name TEXT,
        version TEXT,
        path TEXT,
        built_in INTEGER DEFAULT 0,
        added_at TEXT,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS extension_assignments (
        profile_id TEXT NOT NULL,
        extension_id TEXT NOT NULL,
        PRIMARY KEY (profile_id, extension_id)
      );

      CREATE INDEX IF NOT EXISTS idx_ext_assign_profile ON extension_assignments(profile_id);
      CREATE INDEX IF NOT EXISTS idx_ext_assign_ext ON extension_assignments(extension_id);

      CREATE TABLE IF NOT EXISTS profile_decode_failures (
        id TEXT PRIMARY KEY,
        raw_data BLOB,
        error TEXT,
        context TEXT,
        failed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS record_decode_failures (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        raw_data BLOB NOT NULL,
        failed_at TEXT NOT NULL,
        PRIMARY KEY (kind, id)
      );
    `);
  }

  _prepareStatements() {
    this._statements = {
      // Profile statements
      upsertProfile: this.db.prepare(`
        INSERT INTO profiles (id, number, name, group_id, trashed, trashed_at, created_at, updated_at, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          number = excluded.number,
          name = excluded.name,
          group_id = excluded.group_id,
          trashed = excluded.trashed,
          trashed_at = excluded.trashed_at,
          updated_at = excluded.updated_at,
          data = excluded.data;
      `),
      getProfile: this.db.prepare('SELECT id, data FROM profiles WHERE id = ?'),
      hasProfile: this.db.prepare('SELECT 1 FROM profiles WHERE id = ?'),
      getAllProfiles: this.db.prepare('SELECT id, data, created_at, updated_at FROM profiles ORDER BY number ASC, id ASC'),
      getStartupProfiles: this.db.prepare(`SELECT id, number, data, created_at, updated_at
        FROM profiles ORDER BY number, id LIMIT ?`),
      getStartupProfilesAfter: this.db.prepare(`SELECT id, number, data, created_at, updated_at
        FROM profiles WHERE (number, id) > (?, ?) ORDER BY number, id LIMIT ?`),
      getStartupNullNumberProfilesAfter: this.db.prepare(`SELECT id, number, data, created_at, updated_at
        FROM profiles WHERE number IS NULL AND id > ? ORDER BY id LIMIT ?`),
      getStartupNumberedProfiles: this.db.prepare(`SELECT id, number, data, created_at, updated_at
        FROM profiles WHERE number IS NOT NULL ORDER BY number, id LIMIT ?`),
      getProfileIds: this.db.prepare('SELECT id FROM profiles'),
      getProfileCount: this.db.prepare('SELECT count(*) as count FROM profiles'),
      deleteProfile: this.db.prepare('DELETE FROM profiles WHERE id = ?'),
      updateProfileTrash: this.db.prepare(`
        UPDATE profiles SET trashed = ?, trashed_at = ?, updated_at = ?, data = ? WHERE id = ?
      `),
      getTrashedProfileIds: this.db.prepare('SELECT id FROM profiles WHERE trashed = 1'),

      // Decode-failure quarantine: broken rows keep their raw bytes for manual
      // recovery instead of disappearing from every profile list silently.
      upsertDecodeFailure: this.db.prepare(`
        INSERT INTO profile_decode_failures (id, raw_data, error, context, failed_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          error = excluded.error,
          context = excluded.context,
          failed_at = excluded.failed_at;
      `),
      countDecodeFailures: this.db.prepare('SELECT count(*) as count FROM profile_decode_failures'),
      countStartupValidationFailures: this.db.prepare(`
        SELECT count(*) as count FROM profile_decode_failures AS failure
        JOIN profiles ON profiles.id = failure.id
        WHERE failure.context = 'startup-profile-validation'
      `),
      listStartupValidationFailureIds: this.db.prepare("SELECT id FROM profile_decode_failures WHERE context = 'startup-profile-validation'"),
      clearStartupValidationFailure: this.db.prepare(`
        DELETE FROM profile_decode_failures WHERE id = ? AND context = 'startup-profile-validation'
      `),
      pruneDecodeFailures: this.db.prepare('DELETE FROM profile_decode_failures WHERE failed_at < ?'),
      listDecodeFailures: this.db.prepare('SELECT id, error, context, failed_at FROM profile_decode_failures ORDER BY failed_at DESC'),
      upsertRecordFailure: this.db.prepare(`
        INSERT INTO record_decode_failures (kind, id, raw_data, failed_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(kind, id) DO UPDATE SET raw_data = excluded.raw_data, failed_at = excluded.failed_at
      `),
      clearRecordFailure: this.db.prepare('DELETE FROM record_decode_failures WHERE kind = ? AND id = ?'),
      countRecordFailures: this.db.prepare('SELECT kind, count(*) AS count FROM record_decode_failures GROUP BY kind'),

      // Group statements
      upsertGroup: this.db.prepare(`
        INSERT INTO groups (id, name, color, note, sort, created_at, data)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          color = excluded.color,
          note = excluded.note,
          sort = excluded.sort,
          created_at = excluded.created_at,
          data = excluded.data;
      `),
      getGroup: this.db.prepare('SELECT data FROM groups WHERE id = ?'),
      getAllGroups: this.db.prepare('SELECT id, data FROM groups ORDER BY sort ASC, name ASC'),
      deleteGroup: this.db.prepare('DELETE FROM groups WHERE id = ?'),

      // Extension statements
      // Compare in SQLite so every caller, including direct saves and reopened
      // stores, skips unchanged rows without a second mutable cache to maintain.
      upsertExtension: this.db.prepare(`
        INSERT INTO extensions (id, name, version, path, built_in, added_at, data)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          version = excluded.version,
          path = excluded.path,
          built_in = excluded.built_in,
          added_at = excluded.added_at,
          data = excluded.data
        WHERE extensions.data IS NOT excluded.data;
      `),
      getAllExtensions: this.db.prepare('SELECT id, data FROM extensions'),
      deleteExtension: this.db.prepare('DELETE FROM extensions WHERE id = ?'),

      // Extension assignment statements
      addAssignment: this.db.prepare(`
        INSERT OR IGNORE INTO extension_assignments (profile_id, extension_id) VALUES (?, ?)
      `),
      removeAssignment: this.db.prepare(`
        DELETE FROM extension_assignments WHERE profile_id = ? AND extension_id = ?
      `),
      clearAssignmentsForProfile: this.db.prepare(`
        DELETE FROM extension_assignments WHERE profile_id = ?
      `),
      clearAssignmentsForExtension: this.db.prepare(`
        DELETE FROM extension_assignments WHERE extension_id = ?
      `),
      getAllAssignments: this.db.prepare('SELECT profile_id, extension_id FROM extension_assignments'),

      // Meta statements
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare(`
        INSERT INTO meta (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        WHERE meta.value IS NOT excluded.value
      `),
      getAllMeta: this.db.prepare('SELECT key, value FROM meta'),
    };
    // Preserve every SQLite integer exactly when binding it as the next page's cursor.
    for (const key of ['getStartupProfiles', 'getStartupProfilesAfter', 'getStartupNullNumberProfilesAfter', 'getStartupNumberedProfiles']) {
      this._statements[key].setReadBigInts(true);
    }
  }

  async _performMigration({ saved, path: sourcePath }) {
    this._openDatabase();
    this._createSchema();
    this._prepareStatements();

    // Perform migration inside an atomic transaction
    this.withTransaction(() => {
      // 1. Profiles
      const profiles = Array.isArray(saved.profiles) ? saved.profiles : [];
      for (const profile of profiles) {
        if (!profile || typeof profile !== 'object' || !profile.id) continue;
        const number = Number.isInteger(profile.number) ? profile.number : (Number(profile.number) || null);
        const name = String(profile.name || profile.id);
        const groupId = profile.groupId != null ? String(profile.groupId) : null;
        const trashed = profile.trashed ? 1 : 0;
        const trashedAt = profile.trashedAt ? String(profile.trashedAt) : null;
        const createdAt = profile.createdAt ? String(profile.createdAt) : new Date().toISOString();
        const updatedAt = profile.updatedAt ? String(profile.updatedAt) : new Date().toISOString();
        const data = encodeProfileData(profile);

        this._statements.upsertProfile.run(
          String(profile.id),
          number,
          name,
          groupId,
          trashed,
          trashedAt,
          createdAt,
          updatedAt,
          data
        );
      }

      // 2. Groups (if present in saved state)
      const groups = Array.isArray(saved.groups) ? saved.groups : [];
      for (const group of groups) {
        if (!group || typeof group !== 'object' || !group.id) continue;
        this._statements.upsertGroup.run(
          String(group.id),
          String(group.name || ''),
          group.color || null,
          group.note || null,
          Number(group.sort) || 0,
          group.createdAt || new Date().toISOString(),
          JSON.stringify(group)
        );
      }

      // 3. Extensions
      const extensions = Array.isArray(saved.extensions) ? saved.extensions : [];
      for (const ext of extensions) {
        if (!ext || typeof ext !== 'object' || !ext.id) continue;
        this._statements.upsertExtension.run(
          String(ext.id),
          String(ext.name || ''),
          String(ext.version || ''),
          String(ext.path || ''),
          ext.builtIn ? 1 : 0,
          ext.addedAt || null,
          JSON.stringify(ext)
        );
      }

      // 4. Assignments
      const assignments = saved.assignments || {};
      for (const [profileId, extIds] of Object.entries(assignments)) {
        if (!Array.isArray(extIds)) continue;
        for (const extId of extIds) {
          this._statements.addAssignment.run(String(profileId), String(extId));
        }
      }

      // 5. Metadata & Settings
      if (saved.kernelPolicyVersion != null) {
        this._statements.setMeta.run('kernelPolicyVersion', JSON.stringify(saved.kernelPolicyVersion));
      }
      if (typeof saved.preferIndependentKernel === 'boolean') {
        this._statements.setMeta.run('preferIndependentKernel', JSON.stringify(saved.preferIndependentKernel));
      }
      if (typeof saved.allowSystemBrowserFallback === 'boolean') {
        this._statements.setMeta.run('allowSystemBrowserFallback', JSON.stringify(saved.allowSystemBrowserFallback));
      }
      if (saved.systemBrowserPath != null) {
        this._statements.setMeta.run('systemBrowserPath', JSON.stringify(saved.systemBrowserPath));
      }
      this._statements.setMeta.run('migrated_at', JSON.stringify(new Date().toISOString()));
      this._statements.setMeta.run('migrated_from', JSON.stringify(sourcePath));

    });

    // Integrity check
    const countRow = this._statements.getProfileCount.get();
    const insertedCount = Number(countRow?.count || 0);
    const expectedCount = (Array.isArray(saved.profiles) ? saved.profiles : []).filter(p => p && p.id).length;
    if (insertedCount !== expectedCount) {
      throw new Error(`Profile count mismatch after migration: inserted ${insertedCount}, expected ${expectedCount}`);
    }

    // Recovery copies must not retain plaintext credentials after migration.
    // Commit the encrypted backup durably before removing the original. Failure
    // aborts migration so init preserves the authoritative legacy file.
    if (this.backupOldJson && fs.existsSync(this.legacyJsonPath)) {
      const backupPath = `${this.legacyJsonPath}.migrated-${Date.now()}.bak`;
      const original = fs.readFileSync(this.legacyJsonPath);
      const backup = credentialCrypto.isEncrypted(original) ? original : credentialCrypto.encryptCredential(original);
      await writeRawAtomically(backupPath, backup);
      fs.unlinkSync(this.legacyJsonPath);
    }
  }

  _removeDbFiles() {
    try { fs.rmSync(this.dbPath, { force: true }); } catch (_) {}
    try { fs.rmSync(`${this.dbPath}-wal`, { force: true }); } catch (_) {}
    try { fs.rmSync(`${this.dbPath}-shm`, { force: true }); } catch (_) {}
  }

  close() {
    clearImmediate(this._legacySaltMigrationHandle);
    this._legacySaltMigrationHandle = null;
    this._legacySaltMigrationScheduled = false;
    if (this.db) {
      // Windows 下 WAL 的 -shm 映射在 close 后才释放，先 checkpoint 再关闭，确保临时目录可清理
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch (_) {}
      try {
        this.db.close();
      } catch (_) {}
      this.db = null;
    }
    this.isOpen = false;
    this._statements = {};
    this._assignmentSnapshot = null;
    this._rowHashes?.clear();
  }

  /** Synchronous transactions compose through savepoints; rollback invalidates derived caches. */
  withTransaction(work) {
    const depth = this._transactionDepth || 0;
    const savepoint = `openbrowser_${depth}`;
    this.db.exec(depth ? `SAVEPOINT ${savepoint};` : 'BEGIN TRANSACTION;');
    this._transactionDepth = depth + 1;
    try {
      const result = work();
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {});
        throw new TypeError('SQLite transaction callbacks must be synchronous');
      }
      this.db.exec(depth ? `RELEASE SAVEPOINT ${savepoint};` : 'COMMIT;');
      return result;
    } catch (error) {
      try {
        this.db.exec(depth ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};` : 'ROLLBACK;');
      } catch { /* preserve the original write/commit failure */ }
      this._rowHashes?.clear();
      this._assignmentSnapshot = null;
      throw error;
    } finally {
      this._transactionDepth = depth;
    }
  }

  /* ---------------- Profile operations ---------------- */

  saveProfile(profile) {
    if (!profile || typeof profile !== 'object' || !profile.id) {
      throw new Error('Invalid profile data');
    }
    const id = String(profile.id);
    const number = Number.isInteger(profile.number) ? profile.number : (Number(profile.number) || null);
    const name = String(profile.name || id);
    const groupId = profile.groupId != null ? String(profile.groupId) : null;
    const trashed = profile.trashed ? 1 : 0;
    const trashedAt = profile.trashedAt ? String(profile.trashedAt) : null;
    const createdAt = profile.createdAt ? String(profile.createdAt) : new Date().toISOString();
    const updatedAt = profile.updatedAt ? String(profile.updatedAt) : new Date().toISOString();
    const data = encodeProfileData(profile);

    this._statements.upsertProfile.run(
      id,
      number,
      name,
      groupId,
      trashed,
      trashedAt,
      createdAt,
      updatedAt,
      data
    );
    this._statements.clearStartupValidationFailure.run(id);
    // Direct writes can replace a row whose previous value is still memoized.
    // Diffed saves repopulate this entry only after their transaction commits.
    this._rowHashes?.delete(id);
  }

  saveProfiles(profiles) {
    if (!Array.isArray(profiles)) return;
    this.withTransaction(() => {
      for (const profile of profiles) {
        if (!profile || typeof profile !== 'object' || !profile.id) continue;
        this.saveProfile(profile);
      }
    });
  }

  // Deterministic change-detection hash over the plaintext (JSON of the
  // profile plus its dedicated columns). The ciphertext itself cannot be
  // used here: credential-crypto randomizes IV/salt per call, so two
  // encryptions of one unchanged profile never match.
  // Implementation lives in engine/profile-revisions.js and is shared with the
  // engine's TrackedProfileMap revisions.
  profileDataHash(profile) {
    return sharedProfileDataHash(profile);
  }

  // Row-accurate save: only profiles whose hash differs from the last
  // written/loaded state are encrypted and upserted. The hash map lives with
  // the store so both syncProfiles and the debounced persist() share it, and
  // deleteProfiles keeps it from going stale.
  saveProfilesDiffed(profiles) {
    if (!Array.isArray(profiles) || !profiles.length) return 0;
    if (!this._rowHashes) this._rowHashes = new Map();
    // Match SQLite's last-write-wins semantics for duplicate ids before
    // diffing. Filtering against the old hash first could discard the last
    // value and leave an earlier, superseded edit on disk.
    const finalProfiles = new Map();
    for (const profile of profiles) {
      if (profile && typeof profile === 'object' && profile.id) finalProfiles.set(String(profile.id), profile);
    }
    const changed = [];
    const nextHashes = new Map();
    for (const [id, profile] of finalProfiles) {
      const hash = this.profileDataHash(profile);
      if (this._rowHashes.get(id) === hash) continue;
      changed.push(profile);
      nextHashes.set(id, hash);
    }
    if (!changed.length) return 0;
    this.saveProfiles(changed);
    // Reuse the precomputed hashes only after the transaction has committed.
    for (const [id, hash] of nextHashes) this._rowHashes.set(id, hash);
    return changed.length;
  }

  /**
   * Decode one profile row. Undecodable rows are quarantined into
   * profile_decode_failures (raw bytes preserved for manual recovery) and
   * reported to the console, so a single corrupt profile can no longer
   * disappear from the UI without a trace.
   */
  _decodeProfileRow(row, context) {
    if (!row) return null;
    const { profile, error: decodeError } = tryDecodeProfileData(row.data);
    if (profile && typeof profile === 'object' && !Array.isArray(profile) && String(profile.id) === row.id) return profile;
    this._recordProfileFailure(row, context, decodeError || 'Invalid profile record or identity mismatch');
    return null;
  }

  _recordProfileFailure(row, context, error) {
    const id = String(row.id || 'unknown');
    try {
      const raw = Buffer.isBuffer(row.data) || row.data instanceof Uint8Array
        ? Buffer.from(row.data)
        : Buffer.from(String(row.data), 'utf8');
      this._statements.upsertDecodeFailure.run(id, raw, error, String(context || ''), new Date().toISOString());
      // Bounded retention: without a prune, one key-rotation incident copied
      // every profile's raw (credential-bearing) bytes into this table forever.
      try {
        const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        this._statements.pruneDecodeFailures.run(cutoff);
      } catch (_) { /* pruning must never break decoding */ }
    } catch (_) {}
    console.warn(`[profile-store] profile ${id} failed to decode (${context}); row quarantined for recovery: ${error}`);
  }

  /**
   * Report rows quarantined by _decodeProfileRow, for diagnostics and UI.
   */
  decodeFailureReport() {
    try {
      const count = Number(this._statements.countDecodeFailures.get()?.count || 0);
      const samples = count ? this._statements.listDecodeFailures.all().slice(0, 10) : [];
      return { count, samples };
    } catch (_) {
      return { count: 0, samples: [] };
    }
  }

  getProfile(id) {
    const row = this._statements.getProfile.get(String(id));
    if (!row || !row.data) return null;
    return this._decodeProfileRow(row, 'getProfile');
  }

  hasProfile(id) {
    return Boolean(this._statements.hasProfile.get(String(id)));
  }

  listProfileIds() {
    return this._statements.getProfileIds.all().map(row => row.id);
  }

  countProfileRows() {
    return Number(this._statements.getProfileCount.get().count);
  }

  getAllProfiles(options) {
    return [...this._scanProfileRows(options)].filter(Boolean);
  }

  async loadStartupProfiles(normalizeProfile, publishProfile) {
    const timeSliceMs = 8;
    let loaded = 0;
    let deadline = performance.now() + timeSliceMs;
    for (const profile of this._scanProfileRows({ withTimestamps: true, normalizeProfile, rows: this._startupProfileRows() })) {
      if (profile) {
        publishProfile(profile);
        loaded++;
      }
      if (performance.now() >= deadline) {
        await new Promise(resolve => setImmediate(resolve));
        deadline = performance.now() + timeSliceMs;
      }
    }
    return loaded;
  }

  *_startupProfileRows() {
    const batchSize = 128;
    const queries = this._statements;
    let rows = queries.getStartupProfiles.all(batchSize);
    while (rows.length) {
      yield* rows;
      const last = rows.at(-1);
      if (last.number !== null) {
        if (rows.length < batchSize) return;
        rows = queries.getStartupProfilesAfter.all(last.number, last.id, batchSize);
      } else {
        // SQLite sorts NULL first, but range comparisons never match a NULL key.
        rows = queries.getStartupNullNumberProfilesAfter.all(last.id, batchSize);
        if (!rows.length) rows = queries.getStartupNumberedProfiles.all(batchSize);
      }
    }
  }

  *_scanProfileRows({ withTimestamps = false, normalizeProfile, rows = this._statements.getAllProfiles.all() } = {}) {
    // Compare the next save against the decoded state as read from disk.
    this._rowHashes = new Map();
    const legacySaltRows = [];
    const knownFailures = normalizeProfile
      ? new Set(this._statements.listStartupValidationFailureIds.all().map(failure => failure.id))
      : null;
    for (const row of rows) {
      const decoded = this._decodeProfileRow(row, 'getAllProfiles');
      if (!decoded) {
        yield null;
        continue;
      }
      const profile = withTimestamps ? {
        ...decoded, createdAt: decoded.createdAt || row.created_at, updatedAt: decoded.updatedAt || row.updated_at,
      } : decoded;
      let normalized;
      try {
        normalized = normalizeProfile ? normalizeProfile(profile) : profile;
      } catch (_) {
        this._recordProfileFailure(row, 'startup-profile-validation', 'Invalid profile fields');
        yield null;
        continue;
      }
      if (knownFailures?.has(row.id)) this._statements.clearStartupValidationFailure.run(row.id);
      const raw = row.data instanceof Uint8Array ? Buffer.from(row.data) : row.data;
      // Plaintext rows are left unacknowledged so the next save encrypts them.
      if (credentialCrypto.isEncrypted(raw)) {
        this._rowHashes.set(String(decoded.id), this.profileDataHash(decoded));
        if (credentialCrypto.getFormat(raw) === 'OBE1' && !credentialCrypto.isUnifiedSaltEnvelope(raw)) {
          legacySaltRows.push({ id: row.id, data: row.data });
        }
      }
      yield normalized;
    }
    this._scheduleLegacySaltMigration(legacySaltRows);
  }

  hasPersistedProfileHash(id, hash) {
    return this._rowHashes?.get(id) === hash;
  }

  /**
   * Re-encrypt legacy per-row-salt rows under the current unified salt. Runs
   * once per load when such rows exist, off the critical path (setImmediate),
   * and never throws into the caller: a failed migration just leaves the rows
   * as they were (next load tries again).
   */
  _scheduleLegacySaltMigration(rows) {
    if (!rows.length || this._legacySaltMigrationScheduled) return;
    this._legacySaltMigrationScheduled = true;
    const database = this.db;
    let offset = 0;
    const migrate = () => {
      this._legacySaltMigrationHandle = null;
      if (this.db !== database || !this.isOpen) return;
      try {
        // Yield between bounded batches. Compare the original ciphertext in
        // the UPDATE: edits and deletions since the read always win, and a
        // migration can never reinsert a deleted profile or overwrite columns.
        const update = database.prepare('UPDATE profiles SET data=? WHERE id=? AND data=?');
        this.withTransaction(() => {
          for (const row of rows.slice(offset, offset + 50)) {
            const current = this._statements.getProfile.get(String(row.id));
            if (!current || !Buffer.from(current.data).equals(Buffer.from(row.data))) continue;
            const { profile, error } = tryDecodeProfileData(current.data);
            if (error) throw new Error(error);
            update.run(encodeProfileData(profile), String(row.id), row.data);
          }
        });
        offset += 50;
        if (offset < rows.length) this._legacySaltMigrationHandle = setImmediate(migrate);
        else this._legacySaltMigrationScheduled = false;
      } catch (error) {
        console.warn('[profile-store] legacy salt migration deferred:', error?.message || error);
        this._legacySaltMigrationScheduled = false;
      }
    };
    this._legacySaltMigrationHandle = setImmediate(migrate);
  }

  /**
   * Soft-delete profiles into the Recycle Bin (Issue #37)
   * @param {string[]} ids
   * @param {string} [nowIso]
   * @returns {string[]} trashed ids
   */
  trashProfiles(ids, nowIso = new Date().toISOString()) {
    if (!Array.isArray(ids) || !ids.length) return [];
    const trashedIds = [];
    this.withTransaction(() => {
      for (const id of ids) {
        const row = this._statements.getProfile.get(String(id));
        if (!row || !row.data) continue;
        const profile = this._decodeProfileRow(row, 'trashProfiles');
        if (!profile) continue;
        profile.trashed = true;
        profile.trashedAt = nowIso;
        profile.updatedAt = nowIso;
        const data = encodeProfileData(profile);

        this._statements.updateProfileTrash.run(1, nowIso, nowIso, data, String(id));
        // Keep the diff map in sync with the row just written, otherwise the
        // next saveProfilesDiffed sees a stale hash and rewrites the row.
        this._rowHashes?.set(String(id), this.profileDataHash(profile));
        trashedIds.push(String(id));
      }
    });
    return trashedIds;
  }

  /**
   * Restore profiles from the Recycle Bin (Issue #37)
   * @param {string[]} ids
   * @returns {string[]} restored ids
   */
  restoreProfiles(ids) {
    if (!Array.isArray(ids) || !ids.length) return [];
    const restoredIds = [];
    const nowIso = new Date().toISOString();
    this.withTransaction(() => {
      for (const id of ids) {
        const row = this._statements.getProfile.get(String(id));
        if (!row || !row.data) continue;
        const profile = this._decodeProfileRow(row, 'restoreProfiles');
        if (!profile) continue;
        profile.trashed = false;
        profile.trashedAt = null;
        profile.updatedAt = nowIso;
        const data = encodeProfileData(profile);

        this._statements.updateProfileTrash.run(0, null, nowIso, data, String(id));
        // Same as trashProfiles: sync the diff map with the written row.
        this._rowHashes?.set(String(id), this.profileDataHash(profile));
        restoredIds.push(String(id));
      }
    });
    return restoredIds;
  }

  /**
   * Permanently delete profiles and their extension assignments (Issue #37 purge)
   * @param {string[]} ids
   * @returns {string[]} deleted ids
   */
  deleteProfiles(ids, { durable = false } = {}) {
    if (!Array.isArray(ids) || !ids.length) return [];
    // A staged directory may be permanently removed after this commit. With
    // WAL + NORMAL, a power loss could roll back the database deletion after
    // its files had already been removed.
    const fullSync = durable && this.enableWal;
    if (fullSync) this.db.exec('PRAGMA synchronous = FULL;');
    try { return this.deleteProfileRows(ids); }
    finally {
      if (fullSync) {
        try { this.db.exec('PRAGMA synchronous = NORMAL;'); }
        catch (error) { console.warn('[profile-store] kept full sync after profile deletion:', error.code); }
      }
    }
  }

  deleteProfileRows(ids) {
    this._assignmentSnapshot = null;
    const deletedIds = [];
    this.withTransaction(() => {
      for (const id of ids) {
        const safeId = String(id);
        this._statements.clearAssignmentsForProfile.run(safeId);
        const res = this._statements.deleteProfile.run(safeId);
        if (res.changes > 0) {
          deletedIds.push(safeId);
          // Keep the diff map in sync: profile ids can be recycled (env-001
          // recreated after a delete), and a stale hash would make the new
          // row look unchanged and silently skip its write.
          this._rowHashes?.delete(safeId);
        }
      }
    });
    return deletedIds;
  }

  /**
   * Empty all profiles from the Recycle Bin
   * @returns {string[]} deleted ids
   */
  emptyTrash() {
    const rows = this._statements.getTrashedProfileIds.all();
    const trashedIds = rows.map((r) => String(r.id));
    if (!trashedIds.length) return [];
    return this.deleteProfiles(trashedIds);
  }

  /* ---------------- Group operations ---------------- */

  _decodeMetadataRow(kind, row) {
    let value;
    try {
      value = JSON.parse(row.data);
      if (!value || typeof value !== 'object' || Array.isArray(value) || String(value.id) !== row.id)
        throw new Error('Invalid metadata record');
    } catch (_) {
      // Preserve exact original bytes. Do not put parse-error snippets, paths,
      // or record contents into the user-facing diagnostic or console.
      const raw = Buffer.from(row.data instanceof Uint8Array ? row.data : String(row.data));
      this._statements.upsertRecordFailure.run(kind, row.id, raw, new Date().toISOString());
      return null;
    }
    this._statements.clearRecordFailure.run(kind, row.id);
    return value;
  }

  recordDecodeFailureReport() {
    const rows = this._statements.countRecordFailures.all();
    return { count: rows.reduce((sum, row) => sum + Number(row.count), 0),
      byKind: Object.fromEntries(rows.map(row => [row.kind, Number(row.count)])) };
  }

  saveGroup(group) {
    if (!group || typeof group !== 'object' || !group.id) return;
    this._statements.upsertGroup.run(
      String(group.id),
      String(group.name || ''),
      group.color || null,
      group.note || null,
      Number(group.sort) || 0,
      group.createdAt || new Date().toISOString(),
      JSON.stringify(group)
    );
  }

  saveGroups(groups) {
    if (!Array.isArray(groups)) return;
    this.withTransaction(() => {
      for (const group of groups) {
        this.saveGroup(group);
      }
    });
  }

  listGroups() {
    const rows = this._statements.getAllGroups.all();
    return rows.map(row => this._decodeMetadataRow('group', row)).filter(Boolean);
  }

  deleteGroup(id) {
    this.withTransaction(() => {
      this._statements.deleteGroup.run(String(id));
      this._statements.clearRecordFailure.run('group', String(id));
    });
  }

  /* ---------------- Extension operations ---------------- */

  saveExtension(extension) {
    if (!extension || typeof extension !== 'object' || !extension.id) return;
    this._statements.upsertExtension.run(
      String(extension.id),
      String(extension.name || ''),
      String(extension.version || ''),
      String(extension.path || ''),
      extension.builtIn ? 1 : 0,
      extension.addedAt || null,
      JSON.stringify(extension)
    );
  }

  saveExtensions(extensions) {
    if (!Array.isArray(extensions)) return;
    this.withTransaction(() => {
      for (const ext of extensions) {
        this.saveExtension(ext);
      }
    });
  }

  replaceExtensions(extensions) {
    const ids = new Set(extensions.map((extension) => String(extension.id)));
    this.withTransaction(() => {
      for (const row of this._statements.getAllExtensions.all()) {
        // A startup read may have quarantined an extension. Its absence from
        // memory is not a deletion command; retain it and its assignments.
        if (!ids.has(String(row.id)) && this._decodeMetadataRow('extension', row)) this.deleteExtension(row.id);
      }
      this.saveExtensions(extensions);
    });
  }

  listExtensions() {
    const rows = this._statements.getAllExtensions.all();
    return rows.map(row => this._decodeMetadataRow('extension', row)).filter(Boolean);
  }

  deleteExtension(id) {
    const safeId = String(id);
    this._assignmentSnapshot = null;
    this.withTransaction(() => {
      this._statements.clearAssignmentsForExtension.run(safeId);
      this._statements.deleteExtension.run(safeId);
      this._statements.clearRecordFailure.run('extension', safeId);
    });
  }

  /* ---------------- Assignment operations ---------------- */

  getAssignments() {
    const rows = this._statements.getAllAssignments.all();
    const map = new Map();
    for (const row of rows) {
      const pid = String(row.profile_id);
      const eid = String(row.extension_id);
      if (!map.has(pid)) map.set(pid, new Set());
      map.get(pid).add(eid);
    }
    // Callers mutate their returned Sets (engine.init retains them), so the
    // persisted snapshot must own independent copies.
    this._assignmentSnapshot = new Map([...map].map(([id, ids]) => [id, new Set(ids)]));
    return map;
  }

  /** Replace only changed profile assignments in one transaction. */
  saveAssignmentsDiffed(assignments) {
    if (!this._assignmentSnapshot) this.getAssignments();
    const final = new Map();
    for (const [profileId, ids] of assignments) {
      final.set(String(profileId), new Set([...ids].map(String)));
    }
    const changed = [];
    for (const [profileId, ids] of final) {
      const previous = this._assignmentSnapshot.get(profileId);
      if ((previous?.size || 0) === ids.size && [...ids].every((id) => previous?.has(id))) continue;
      changed.push([profileId, ids]);
    }
    if (!changed.length) return 0;
    this.withTransaction(() => {
      for (const [profileId, ids] of changed) {
        this._statements.clearAssignmentsForProfile.run(profileId);
        for (const id of ids) this._statements.addAssignment.run(profileId, id);
      }
    });
    // Publish only committed values, including empty sets after a clear.
    for (const [profileId, ids] of changed) this._assignmentSnapshot.set(profileId, ids);
    return changed.length;
  }

  setAssignments(profileId, extensionIds) {
    const safePid = String(profileId);
    this._assignmentSnapshot = null;
    this.withTransaction(() => {
      this._statements.clearAssignmentsForProfile.run(safePid);
      for (const eid of extensionIds) {
        this._statements.addAssignment.run(safePid, String(eid));
      }
    });
  }

  assignExtension(extensionId, profileIds, enabled) {
    const safeEid = String(extensionId);
    this._assignmentSnapshot = null;
    this.withTransaction(() => {
      for (const pid of profileIds) {
        const safePid = String(pid);
        if (enabled) {
          this._statements.addAssignment.run(safePid, safeEid);
        } else {
          this._statements.removeAssignment.run(safePid, safeEid);
        }
      }
    });
  }

  /* ---------------- Metadata & Settings ---------------- */

  getMeta(key, defaultValue = null) {
    const row = this._statements.getMeta.get(String(key));
    if (!row || row.value == null) return defaultValue;
    try {
      return JSON.parse(row.value);
    } catch (_) {
      return row.value;
    }
  }

  setMeta(key, value) {
    this._statements.setMeta.run(String(key), JSON.stringify(value));
  }

  getAllMeta() {
    const rows = this._statements.getAllMeta.all();
    const result = {};
    for (const row of rows) {
      try {
        result[row.key] = JSON.parse(row.value);
      } catch (_) {
        result[row.key] = row.value;
      }
    }
    return result;
  }

  /* ---------------- Export & Cloud compatibility ---------------- */

  /** Persist the engine-owned tables together; unrelated groups are retained. */
  saveEngineState(state) {
    return this.withTransaction(() => {
      for (const key of ['kernelPolicyVersion', 'preferIndependentKernel', 'allowSystemBrowserFallback', 'systemBrowserPath']) {
        this.setMeta(key, state[key]);
      }
      this.replaceExtensions(state.extensions);
      this.saveAssignmentsDiffed(new Map(Object.entries(state.assignments)));
      return this.saveProfilesDiffed(state.profiles);
    });
  }

  /**
   * Export the complete engine state formatted identically to the legacy JSON file.
   * Compatible with cloud-sync.js and external tooling.
   */
  exportEngineState() {
    const profiles = this.getAllProfiles({ withTimestamps: true });
    const missingProfiles = this.countProfileRows() - profiles.length
      + Number(this._statements.countStartupValidationFailures.get().count);
    if (missingProfiles) throw Object.assign(
      new Error('Cannot export incomplete storage: damaged profile records were preserved for recovery'),
      { code: 'STORAGE_DECODE_FAILED', count: missingProfiles },
    );
    const groups = this.listGroups();
    const extensions = this.listExtensions();
    const failures = this.recordDecodeFailureReport();
    if (failures.count) throw Object.assign(
      new Error('Cannot export incomplete storage: damaged group/extension records were preserved for recovery'),
      { code: 'STORAGE_DECODE_FAILED', count: failures.count },
    );
    const assignmentMap = this.getAssignments();
    const assignments = Object.fromEntries(
      [...assignmentMap.entries()].map(([pid, set]) => [pid, [...set]])
    );
    const meta = this.getAllMeta();

    return {
      profiles,
      groups,
      extensions,
      assignments,
      kernelPolicyVersion: meta.kernelPolicyVersion ?? 1,
      preferIndependentKernel: meta.preferIndependentKernel ?? true,
      allowSystemBrowserFallback: meta.allowSystemBrowserFallback ?? false,
      systemBrowserPath: meta.systemBrowserPath ?? null,
    };
  }

  /**
   * Serialize exported state to JSON string.
   */
  dumpToJson(indent = 2) {
    return JSON.stringify(this.exportEngineState(), null, indent);
  }
}

module.exports = {
  ProfileStoreSqlite,
  /** True when any row was stored as plaintext because encryption failed. */
  plaintextFallbackUsed: () => plaintextFallbackUsed,
  /** Test hook: clear the plaintext-fallback flag. */
  _resetPlaintextFallbackForTests: () => { plaintextFallbackUsed = false; },
};
