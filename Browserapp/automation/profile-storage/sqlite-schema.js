'use strict';

function createProfileSchema(db) {
  db.exec(`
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

function prepareProfileStatements(db) {
  const statements = {
    // Profile statements
    upsertProfile: db.prepare(`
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
    getProfile: db.prepare('SELECT id, data FROM profiles WHERE id = ?'),
    hasProfile: db.prepare('SELECT 1 FROM profiles WHERE id = ?'),
    getAllProfiles: db.prepare('SELECT id, data, created_at, updated_at FROM profiles ORDER BY number ASC, id ASC'),
    getStartupProfiles: db.prepare(`SELECT id, number, data, created_at, updated_at
      FROM profiles ORDER BY number, id LIMIT ?`),
    getStartupProfilesAfter: db.prepare(`SELECT id, number, data, created_at, updated_at
      FROM profiles WHERE (number, id) > (?, ?) ORDER BY number, id LIMIT ?`),
    getStartupNullNumberProfilesAfter: db.prepare(`SELECT id, number, data, created_at, updated_at
      FROM profiles WHERE number IS NULL AND id > ? ORDER BY id LIMIT ?`),
    getStartupNumberedProfiles: db.prepare(`SELECT id, number, data, created_at, updated_at
      FROM profiles WHERE number IS NOT NULL ORDER BY number, id LIMIT ?`),
    getProfileIds: db.prepare('SELECT id FROM profiles'),
    getProfileCount: db.prepare('SELECT count(*) as count FROM profiles'),
    deleteProfile: db.prepare('DELETE FROM profiles WHERE id = ?'),
    updateProfileTrash: db.prepare(`
      UPDATE profiles SET trashed = ?, trashed_at = ?, updated_at = ?, data = ? WHERE id = ?
    `),
    getTrashedProfileIds: db.prepare('SELECT id FROM profiles WHERE trashed = 1'),

    // Decode-failure quarantine: broken rows keep their raw bytes for manual
    // recovery instead of disappearing from every profile list silently.
    upsertDecodeFailure: db.prepare(`
      INSERT INTO profile_decode_failures (id, raw_data, error, context, failed_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        error = excluded.error,
        context = excluded.context,
        failed_at = excluded.failed_at;
    `),
    countDecodeFailures: db.prepare('SELECT count(*) as count FROM profile_decode_failures'),
    countStartupValidationFailures: db.prepare(`
      SELECT count(*) as count FROM profile_decode_failures AS failure
      JOIN profiles ON profiles.id = failure.id
      WHERE failure.context = 'startup-profile-validation'
    `),
    listStartupValidationFailureIds: db.prepare("SELECT id FROM profile_decode_failures WHERE context = 'startup-profile-validation'"),
    clearStartupValidationFailure: db.prepare(`
      DELETE FROM profile_decode_failures WHERE id = ? AND context = 'startup-profile-validation'
    `),
    pruneDecodeFailures: db.prepare('DELETE FROM profile_decode_failures WHERE failed_at < ?'),
    listDecodeFailures: db.prepare('SELECT id, error, context, failed_at FROM profile_decode_failures ORDER BY failed_at DESC'),
    upsertRecordFailure: db.prepare(`
      INSERT INTO record_decode_failures (kind, id, raw_data, failed_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, id) DO UPDATE SET raw_data = excluded.raw_data, failed_at = excluded.failed_at
    `),
    clearRecordFailure: db.prepare('DELETE FROM record_decode_failures WHERE kind = ? AND id = ?'),
    countRecordFailures: db.prepare('SELECT kind, count(*) AS count FROM record_decode_failures GROUP BY kind'),

    // Group statements
    upsertGroup: db.prepare(`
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
    getAllGroups: db.prepare('SELECT id, data FROM groups ORDER BY sort ASC, name ASC'),
    deleteGroup: db.prepare('DELETE FROM groups WHERE id = ?'),

    // Extension statements
    // Compare in SQLite so every caller, including direct saves and reopened
    // stores, skips unchanged rows without a second mutable cache to maintain.
    upsertExtension: db.prepare(`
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
    getAllExtensions: db.prepare('SELECT id, data FROM extensions'),
    deleteExtension: db.prepare('DELETE FROM extensions WHERE id = ?'),

    // Extension assignment statements
    addAssignment: db.prepare(`
      INSERT OR IGNORE INTO extension_assignments (profile_id, extension_id) VALUES (?, ?)
    `),
    removeAssignment: db.prepare(`
      DELETE FROM extension_assignments WHERE profile_id = ? AND extension_id = ?
    `),
    clearAssignmentsForProfile: db.prepare(`
      DELETE FROM extension_assignments WHERE profile_id = ?
    `),
    clearAssignmentsForExtension: db.prepare(`
      DELETE FROM extension_assignments WHERE extension_id = ?
    `),
    getAllAssignments: db.prepare('SELECT profile_id, extension_id FROM extension_assignments'),

    // Meta statements
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
      WHERE meta.value IS NOT excluded.value
    `),
    getAllMeta: db.prepare('SELECT key, value FROM meta'),
  };
  // Preserve every SQLite integer exactly when binding it as the next page's cursor.
  for (const key of ['getStartupProfiles', 'getStartupProfilesAfter', 'getStartupNullNumberProfilesAfter', 'getStartupNumberedProfiles']) {
    statements[key].setReadBigInts(true);
  }
  return statements;
}

module.exports = { createProfileSchema, prepareProfileStatements };
