//! SQLite schema, pragmas, and `PRAGMA user_version` migrations.

use rusqlite::{Connection, params};

use super::types::build_search_pinyin;

/// Current SQLite schema version recorded in `PRAGMA user_version`.
pub const CURRENT_SCHEMA_VERSION: u32 = 3;

/// Non-image format payloads up to this size are stored inline in `clip_formats.data`.
/// Larger payloads and images are stored on disk under `blobs/<prefix>/<sha256>`.
pub const INLINE_BLOB_THRESHOLD: usize = 64 * 1024;

/// Maximum UTF-8 byte length stored in `clips.search_text`.
pub const MAX_SEARCH_TEXT_BYTES: usize = 100 * 1024;

/// Maximum character count stored in `clips.preview`.
pub const MAX_PREVIEW_CHARS: usize = 200;

const MIGRATION_V1: &str = r#"
CREATE TABLE clips (
  id            INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL,
  hash          TEXT NOT NULL UNIQUE,
  preview       TEXT NOT NULL,
  search_text   TEXT NOT NULL,
  byte_size     INTEGER NOT NULL,
  meta          TEXT,
  source_app    TEXT,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL,
  use_count     INTEGER NOT NULL DEFAULT 0,
  pinned_at     INTEGER
);

CREATE INDEX clips_order ON clips (last_used_at DESC, id DESC);

CREATE TABLE clip_formats (
  clip_id   INTEGER NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  format    TEXT NOT NULL,
  data      BLOB,
  blob_path TEXT,
  size      INTEGER NOT NULL,
  PRIMARY KEY (clip_id, format)
);

CREATE INDEX clip_formats_blob_path ON clip_formats (blob_path)
  WHERE blob_path IS NOT NULL;

CREATE TABLE clip_files (
  clip_id INTEGER NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  idx     INTEGER NOT NULL,
  path    TEXT NOT NULL,
  name    TEXT NOT NULL,
  is_dir  INTEGER NOT NULL,
  size    INTEGER,
  mtime   INTEGER,
  PRIMARY KEY (clip_id, idx)
);

CREATE VIRTUAL TABLE clips_fts USING fts5(
  search_text, content='clips', content_rowid='id', tokenize='trigram'
);

CREATE TRIGGER clips_ai AFTER INSERT ON clips BEGIN
  INSERT INTO clips_fts(rowid, search_text) VALUES (new.id, new.search_text);
END;

CREATE TRIGGER clips_ad AFTER DELETE ON clips BEGIN
  INSERT INTO clips_fts(clips_fts, rowid, search_text)
    VALUES ('delete', old.id, old.search_text);
END;

CREATE TRIGGER clips_au AFTER UPDATE OF search_text ON clips BEGIN
  INSERT INTO clips_fts(clips_fts, rowid, search_text)
    VALUES ('delete', old.id, old.search_text);
  INSERT INTO clips_fts(rowid, search_text) VALUES (new.id, new.search_text);
END;
"#;

const MIGRATION_V2_REBUILD_FTS: &str = r#"
DROP TRIGGER IF EXISTS clips_ai;
DROP TRIGGER IF EXISTS clips_ad;
DROP TRIGGER IF EXISTS clips_au;
DROP TABLE IF EXISTS clips_fts;

CREATE VIRTUAL TABLE clips_fts USING fts5(
  search_text, search_pinyin, content='clips', content_rowid='id', tokenize='trigram'
);

CREATE TRIGGER clips_ai AFTER INSERT ON clips BEGIN
  INSERT INTO clips_fts(rowid, search_text, search_pinyin)
    VALUES (new.id, new.search_text, new.search_pinyin);
END;

CREATE TRIGGER clips_ad AFTER DELETE ON clips BEGIN
  INSERT INTO clips_fts(clips_fts, rowid, search_text, search_pinyin)
    VALUES ('delete', old.id, old.search_text, old.search_pinyin);
END;

CREATE TRIGGER clips_au AFTER UPDATE OF search_text, search_pinyin ON clips BEGIN
  INSERT INTO clips_fts(clips_fts, rowid, search_text, search_pinyin)
    VALUES ('delete', old.id, old.search_text, old.search_pinyin);
  INSERT INTO clips_fts(rowid, search_text, search_pinyin)
    VALUES (new.id, new.search_text, new.search_pinyin);
END;

INSERT INTO clips_fts(clips_fts) VALUES('rebuild');
"#;

const MIGRATION_V3_ALLOW_DUPLICATE_HASH: &str = r#"
DROP TRIGGER IF EXISTS clips_ai;
DROP TRIGGER IF EXISTS clips_ad;
DROP TRIGGER IF EXISTS clips_au;

CREATE TABLE clips_new (
  id            INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL,
  hash          TEXT NOT NULL,
  preview       TEXT NOT NULL,
  search_text   TEXT NOT NULL,
  search_pinyin TEXT NOT NULL DEFAULT '',
  byte_size     INTEGER NOT NULL,
  meta          TEXT,
  source_app    TEXT,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL,
  use_count     INTEGER NOT NULL DEFAULT 0,
  pinned_at     INTEGER
);

INSERT INTO clips_new (
  id, kind, hash, preview, search_text, search_pinyin,
  byte_size, meta, source_app, created_at, last_used_at, use_count, pinned_at
)
SELECT
  id, kind, hash, preview, search_text, search_pinyin,
  byte_size, meta, source_app, created_at, last_used_at, use_count, pinned_at
FROM clips;

DROP TABLE clips;
ALTER TABLE clips_new RENAME TO clips;

CREATE INDEX clips_order ON clips (last_used_at DESC, id DESC);
CREATE INDEX clips_hash ON clips (hash);

CREATE TRIGGER clips_ai AFTER INSERT ON clips BEGIN
  INSERT INTO clips_fts(rowid, search_text, search_pinyin)
    VALUES (new.id, new.search_text, new.search_pinyin);
END;

CREATE TRIGGER clips_ad AFTER DELETE ON clips BEGIN
  INSERT INTO clips_fts(clips_fts, rowid, search_text, search_pinyin)
    VALUES ('delete', old.id, old.search_text, old.search_pinyin);
END;

CREATE TRIGGER clips_au AFTER UPDATE OF search_text, search_pinyin ON clips BEGIN
  INSERT INTO clips_fts(clips_fts, rowid, search_text, search_pinyin)
    VALUES ('delete', old.id, old.search_text, old.search_pinyin);
  INSERT INTO clips_fts(rowid, search_text, search_pinyin)
    VALUES (new.id, new.search_text, new.search_pinyin);
END;

INSERT INTO clips_fts(clips_fts) VALUES('rebuild');
"#;

/// Configures pragmas for the single serialized write connection.
pub fn configure_write_connection(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA auto_vacuum = INCREMENTAL;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA secure_delete = ON;
         PRAGMA busy_timeout = 5000;",
    )
}

/// Configures pragmas for the read-only query connection.
pub fn configure_read_connection(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA busy_timeout = 5000;",
    )
}

/// Runs any unapplied migrations in a single transaction based on `PRAGMA user_version`.
pub fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    let version: u32 = conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?;
    if version >= CURRENT_SCHEMA_VERSION {
        return Ok(());
    }

    // Disable foreign keys outside the transaction so V3 table rebuild cannot cascade-delete child rows.
    let toggle_fk = version < 3;
    if toggle_fk {
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
    }

    let result = (|| -> rusqlite::Result<()> {
        let tx = conn.transaction()?;
        if version < 1 {
            tx.execute_batch(MIGRATION_V1)?;
        }
        if version < 2 {
            tx.execute_batch(
                "ALTER TABLE clips ADD COLUMN search_pinyin TEXT NOT NULL DEFAULT '';",
            )?;
            let existing: Vec<(i64, String)> = {
                let mut stmt = tx.prepare("SELECT id, search_text FROM clips")?;
                let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                rows.collect::<rusqlite::Result<_>>()?
            };
            for (id, text) in existing {
                let pinyin = build_search_pinyin(&text);
                if !pinyin.is_empty() {
                    tx.execute(
                        "UPDATE clips SET search_pinyin = ?1 WHERE id = ?2",
                        params![pinyin, id],
                    )?;
                }
            }
            tx.execute_batch(MIGRATION_V2_REBUILD_FTS)?;
        }
        if version < 3 {
            tx.execute_batch(MIGRATION_V3_ALLOW_DUPLICATE_HASH)?;
        }
        tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)?;
        tx.commit()
    })();

    if toggle_fk {
        let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
    }

    result
}
