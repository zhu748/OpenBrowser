-- Schema fixture from Browserapp/automation/profile-store-sqlite.js, main 229d6b4.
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
