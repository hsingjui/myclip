//! SQLite storage engine with dedicated serialized writer and read-only reader threads.

use std::{
    collections::HashSet,
    fmt, fs, io,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{SystemTime, UNIX_EPOCH},
};

use nsh_core::prelude::JsError;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params, types::Value};
use tokio::sync::{broadcast, oneshot};

use super::{
    schema::{
        INLINE_BLOB_THRESHOLD, configure_read_connection, configure_write_connection, migrate,
    },
    types::{
        ClearOptions, ClipFilter, ClipItem, ClipKind, ClipListQuery, ClipListResult, NewClip,
        StoreChangeEvent, StoreChangeReason, StoreLimits, StoreUsage, StoredClipFile,
        StoredClipFormat, UpsertOutcome, normalize_search_text, sha256_hex,
    },
};

const MAX_LIST_LIMIT: u32 = 1000;
const MS_PER_DAY: i64 = 86_400_000;
const CHANGE_CHANNEL_CAPACITY: usize = 64;

/// Errors returned by [`StoreEngine`].
#[derive(Debug)]
pub enum StoreError {
    /// Underlying SQLite error.
    Sqlite(rusqlite::Error),
    /// Filesystem I/O error (creating directories, writing/removing blobs).
    Io(io::Error),
    /// Background worker thread shut down unexpectedly.
    Closed,
    /// Invalid or corrupted data encountered in the database.
    InvalidData(String),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sqlite(err) => write!(f, "sqlite error: {err}"),
            Self::Io(err) => write!(f, "io error: {err}"),
            Self::Closed => write!(f, "store worker is closed"),
            Self::InvalidData(msg) => write!(f, "invalid store data: {msg}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Sqlite(value)
    }
}

impl From<io::Error> for StoreError {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}

impl From<StoreError> for JsError {
    fn from(value: StoreError) -> Self {
        JsError::Error(value.to_string())
    }
}

/// Asynchronous SQLite clipboard store backed by separate read and write connections in WAL mode.
///
/// All writes run serially on a dedicated writer thread; all reads run on a dedicated
/// read-only connection thread so queries never block writes or the UI thread.
pub struct StoreEngine {
    data_dir: PathBuf,
    write_tx: Option<mpsc::Sender<WriteCmd>>,
    read_tx: Option<mpsc::Sender<ReadCmd>>,
    writer_thread: Option<JoinHandle<()>>,
    reader_thread: Option<JoinHandle<()>>,
    paused: Arc<AtomicBool>,
    limits: Arc<Mutex<StoreLimits>>,
    changes: broadcast::Sender<StoreChangeEvent>,
}

impl StoreEngine {
    /// Opens (or creates) `myclip.db` under `data_dir`, runs migrations, and starts worker threads.
    pub fn open(data_dir: impl Into<PathBuf>) -> Result<Self, StoreError> {
        let data_dir = data_dir.into();
        fs::create_dir_all(&data_dir)?;
        fs::create_dir_all(data_dir.join("blobs"))?;
        fs::create_dir_all(data_dir.join("thumbs"))?;

        let db_path = data_dir.join("myclip.db");

        let mut write_conn = Connection::open(&db_path)?;
        configure_write_connection(&write_conn)?;
        migrate(&mut write_conn)?;

        let read_conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        configure_read_connection(&read_conn)?;

        let paused = Arc::new(AtomicBool::new(false));
        let limits = Arc::new(Mutex::new(StoreLimits::default()));
        let (changes, _) = broadcast::channel(CHANGE_CHANNEL_CAPACITY);

        let (write_tx, write_rx) = mpsc::channel::<WriteCmd>();
        let (read_tx, read_rx) = mpsc::channel::<ReadCmd>();

        let writer_data_dir = data_dir.clone();
        let writer_paused = Arc::clone(&paused);
        let writer_limits = Arc::clone(&limits);
        let writer_changes = changes.clone();
        let writer_thread = thread::Builder::new()
            .name("myclip-store-writer".into())
            .spawn(move || {
                run_writer(
                    write_conn,
                    writer_data_dir,
                    writer_paused,
                    writer_limits,
                    writer_changes,
                    write_rx,
                );
            })?;

        let reader_data_dir = data_dir.clone();
        let reader_thread = thread::Builder::new()
            .name("myclip-store-reader".into())
            .spawn(move || {
                run_reader(read_conn, reader_data_dir, read_rx);
            })?;

        Ok(Self {
            data_dir,
            write_tx: Some(write_tx),
            read_tx: Some(read_tx),
            writer_thread: Some(writer_thread),
            reader_thread: Some(reader_thread),
            paused,
            limits,
            changes,
        })
    }

    /// Returns the root data directory containing `myclip.db`, `blobs/`, and `thumbs/`.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Toggles whether new clipboard captures should be ignored.
    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
    }

    /// Returns whether clipboard recording is currently paused.
    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    /// Returns a snapshot of the currently configured storage limits.
    pub fn limits(&self) -> StoreLimits {
        self.limits
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// Subscribes to store mutation events.
    pub fn subscribe_changes(&self) -> broadcast::Receiver<StoreChangeEvent> {
        self.changes.subscribe()
    }

    /// Queries clipboard history with optional search, category/pinned filter, and pagination.
    pub async fn list(&self, query: ClipListQuery) -> Result<ClipListResult, StoreError> {
        self.send_read(|reply| ReadCmd::List { query, reply }).await
    }

    /// Returns total clip count and aggregate stored bytes.
    pub async fn usage(&self) -> Result<StoreUsage, StoreError> {
        self.send_read(|reply| ReadCmd::Usage { reply }).await
    }

    /// Fetches a single clip by id, or `None` if it does not exist.
    pub async fn get_clip(&self, id: i64) -> Result<Option<ClipItem>, StoreError> {
        self.send_read(|reply| ReadCmd::GetClip { id, reply }).await
    }

    /// Loads all stored formats (including blob payloads from disk) for a clip.
    pub async fn get_formats(&self, clip_id: i64) -> Result<Vec<StoredClipFormat>, StoreError> {
        self.send_read(|reply| ReadCmd::GetFormats { clip_id, reply })
            .await
    }

    /// Loads all stored file references for a `files` clip in original order.
    pub async fn get_files(&self, clip_id: i64) -> Result<Vec<StoredClipFile>, StoreError> {
        self.send_read(|reply| ReadCmd::GetFiles { clip_id, reply })
            .await
    }

    /// Inserts a new clip or bumps an existing duplicate (matching `hash`) to the top.
    pub async fn upsert_clip(&self, clip: NewClip) -> Result<UpsertOutcome, StoreError> {
        self.send_write(|reply| WriteCmd::Upsert { clip, reply })
            .await
    }

    /// Blocking variant of [`Self::upsert_clip`] for dedicated OS threads (e.g. clipboard watcher).
    pub fn upsert_clip_blocking(&self, clip: NewClip) -> Result<UpsertOutcome, StoreError> {
        let tx = self.write_tx.as_ref().ok_or(StoreError::Closed)?;
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(WriteCmd::UpsertBlocking {
            clip,
            reply: reply_tx,
        })
        .map_err(|_| StoreError::Closed)?;
        reply_rx.recv().map_err(|_| StoreError::Closed)?
    }

    /// Removes a single clip, cascades related rows, and deletes unreferenced blobs/thumbs.
    pub async fn remove(&self, id: i64) -> Result<(), StoreError> {
        self.send_write(|reply| WriteCmd::Remove { id, reply })
            .await
    }

    /// Pins or unpins a clip.
    pub async fn set_pinned(&self, id: i64, pinned: bool) -> Result<(), StoreError> {
        self.send_write(|reply| WriteCmd::SetPinned { id, pinned, reply })
            .await
    }

    /// Clears clips matching `opts`, then cleans up unreferenced blobs and vacuums.
    pub async fn clear(&self, opts: ClearOptions) -> Result<(), StoreError> {
        self.send_write(|reply| WriteCmd::Clear { opts, reply })
            .await
    }

    /// Updates automatic retention/quota limits and immediately prunes excess unpinned clips.
    pub async fn set_limits(&self, limits: StoreLimits) -> Result<(), StoreError> {
        self.send_write(|reply| WriteCmd::SetLimits { limits, reply })
            .await
    }

    /// Updates `last_used_at` and increments `use_count` after a clip is pasted.
    pub async fn touch_used(&self, id: i64, now_ms: Option<i64>) -> Result<(), StoreError> {
        self.send_write(|reply| WriteCmd::TouchUsed { id, now_ms, reply })
            .await
    }

    /// Runs retention, count, and size pruning against the current limits.
    pub async fn prune(&self, now_ms: Option<i64>) -> Result<usize, StoreError> {
        self.send_write(|reply| WriteCmd::Prune { now_ms, reply })
            .await
    }

    /// Scans `blobs/` and `thumbs/` and removes any files not referenced in SQLite.
    pub async fn cleanup_orphan_files(&self) -> Result<usize, StoreError> {
        self.send_write(|reply| WriteCmd::CleanupOrphans { reply })
            .await
    }

    async fn send_read<T>(
        &self,
        build: impl FnOnce(oneshot::Sender<Result<T, StoreError>>) -> ReadCmd,
    ) -> Result<T, StoreError> {
        let tx = self.read_tx.as_ref().ok_or(StoreError::Closed)?;
        let (reply_tx, reply_rx) = oneshot::channel();
        tx.send(build(reply_tx)).map_err(|_| StoreError::Closed)?;
        reply_rx.await.map_err(|_| StoreError::Closed)?
    }

    async fn send_write<T>(
        &self,
        build: impl FnOnce(oneshot::Sender<Result<T, StoreError>>) -> WriteCmd,
    ) -> Result<T, StoreError> {
        let tx = self.write_tx.as_ref().ok_or(StoreError::Closed)?;
        let (reply_tx, reply_rx) = oneshot::channel();
        tx.send(build(reply_tx)).map_err(|_| StoreError::Closed)?;
        reply_rx.await.map_err(|_| StoreError::Closed)?
    }
}

impl Drop for StoreEngine {
    fn drop(&mut self) {
        self.write_tx.take();
        self.read_tx.take();
        if let Some(handle) = self.writer_thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.reader_thread.take() {
            let _ = handle.join();
        }
    }
}

enum ReadCmd {
    List {
        query: ClipListQuery,
        reply: oneshot::Sender<Result<ClipListResult, StoreError>>,
    },
    Usage {
        reply: oneshot::Sender<Result<StoreUsage, StoreError>>,
    },
    GetClip {
        id: i64,
        reply: oneshot::Sender<Result<Option<ClipItem>, StoreError>>,
    },
    GetFormats {
        clip_id: i64,
        reply: oneshot::Sender<Result<Vec<StoredClipFormat>, StoreError>>,
    },
    GetFiles {
        clip_id: i64,
        reply: oneshot::Sender<Result<Vec<StoredClipFile>, StoreError>>,
    },
}

enum WriteCmd {
    Upsert {
        clip: NewClip,
        reply: oneshot::Sender<Result<UpsertOutcome, StoreError>>,
    },
    UpsertBlocking {
        clip: NewClip,
        reply: mpsc::Sender<Result<UpsertOutcome, StoreError>>,
    },
    Remove {
        id: i64,
        reply: oneshot::Sender<Result<(), StoreError>>,
    },
    SetPinned {
        id: i64,
        pinned: bool,
        reply: oneshot::Sender<Result<(), StoreError>>,
    },
    Clear {
        opts: ClearOptions,
        reply: oneshot::Sender<Result<(), StoreError>>,
    },
    SetLimits {
        limits: StoreLimits,
        reply: oneshot::Sender<Result<(), StoreError>>,
    },
    TouchUsed {
        id: i64,
        now_ms: Option<i64>,
        reply: oneshot::Sender<Result<(), StoreError>>,
    },
    Prune {
        now_ms: Option<i64>,
        reply: oneshot::Sender<Result<usize, StoreError>>,
    },
    CleanupOrphans {
        reply: oneshot::Sender<Result<usize, StoreError>>,
    },
}

fn run_reader(conn: Connection, data_dir: PathBuf, rx: mpsc::Receiver<ReadCmd>) {
    while let Ok(cmd) = rx.recv() {
        match cmd {
            ReadCmd::List { query, reply } => {
                let _ = reply.send(exec_list(&conn, &query));
            }
            ReadCmd::Usage { reply } => {
                let _ = reply.send(exec_usage(&conn));
            }
            ReadCmd::GetClip { id, reply } => {
                let _ = reply.send(exec_get_clip(&conn, id));
            }
            ReadCmd::GetFormats { clip_id, reply } => {
                let _ = reply.send(exec_get_formats(&conn, &data_dir, clip_id));
            }
            ReadCmd::GetFiles { clip_id, reply } => {
                let _ = reply.send(exec_get_files(&conn, clip_id));
            }
        }
    }
}

fn run_writer(
    mut conn: Connection,
    data_dir: PathBuf,
    paused: Arc<AtomicBool>,
    limits: Arc<Mutex<StoreLimits>>,
    changes: broadcast::Sender<StoreChangeEvent>,
    rx: mpsc::Receiver<WriteCmd>,
) {
    while let Ok(cmd) = rx.recv() {
        match cmd {
            WriteCmd::Upsert { clip, reply } => {
                let current_limits = limits.lock().map(|guard| guard.clone()).unwrap_or_default();
                let res = exec_upsert(
                    &mut conn,
                    &data_dir,
                    paused.load(Ordering::SeqCst),
                    &current_limits,
                    clip,
                );
                if let Ok(UpsertOutcome::Inserted(id) | UpsertOutcome::Deduplicated(id)) = &res {
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Upsert,
                        clip_id: Some(*id),
                    });
                }
                let _ = reply.send(res);
            }
            WriteCmd::UpsertBlocking { clip, reply } => {
                let current_limits = limits.lock().map(|guard| guard.clone()).unwrap_or_default();
                let res = exec_upsert(
                    &mut conn,
                    &data_dir,
                    paused.load(Ordering::SeqCst),
                    &current_limits,
                    clip,
                );
                if let Ok(UpsertOutcome::Inserted(id) | UpsertOutcome::Deduplicated(id)) = &res {
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Upsert,
                        clip_id: Some(*id),
                    });
                }
                let _ = reply.send(res);
            }
            WriteCmd::Remove { id, reply } => {
                let res = exec_remove(&mut conn, &data_dir, id);
                if let Ok(removed) = &res
                    && *removed
                {
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Remove,
                        clip_id: Some(id),
                    });
                }
                let _ = reply.send(res.map(|_| ()));
            }
            WriteCmd::SetPinned { id, pinned, reply } => {
                let res = exec_set_pinned(&conn, id, pinned);
                if let Ok(changed) = &res
                    && *changed
                {
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Pin,
                        clip_id: Some(id),
                    });
                }
                let _ = reply.send(res.map(|_| ()));
            }
            WriteCmd::Clear { opts, reply } => {
                let res = exec_clear(&mut conn, &data_dir, &opts);
                if let Ok(deleted) = &res
                    && *deleted > 0
                {
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Clear,
                        clip_id: None,
                    });
                }
                let _ = reply.send(res.map(|_| ()));
            }
            WriteCmd::SetLimits {
                limits: new_limits,
                reply,
            } => {
                if let Ok(mut guard) = limits.lock() {
                    *guard = new_limits.clone();
                }
                let res = exec_prune(&mut conn, &data_dir, &new_limits, now_epoch_ms(), true);
                if let Ok(deleted) = &res
                    && *deleted > 0
                {
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Prune,
                        clip_id: None,
                    });
                }
                let _ = reply.send(res.map(|_| ()));
            }
            WriteCmd::TouchUsed { id, now_ms, reply } => {
                let res = exec_touch_used(&conn, id, now_ms.unwrap_or_else(now_epoch_ms));
                if let Ok(changed) = &res
                    && *changed
                {
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Upsert,
                        clip_id: Some(id),
                    });
                }
                let _ = reply.send(res.map(|_| ()));
            }
            WriteCmd::Prune { now_ms, reply } => {
                let current_limits = limits.lock().map(|guard| guard.clone()).unwrap_or_default();
                let res = exec_prune(
                    &mut conn,
                    &data_dir,
                    &current_limits,
                    now_ms.unwrap_or_else(now_epoch_ms),
                    true,
                );
                if let Ok(deleted) = &res
                    && *deleted > 0
                {
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Prune,
                        clip_id: None,
                    });
                }
                let _ = reply.send(res);
            }
            WriteCmd::CleanupOrphans { reply } => {
                let _ = reply.send(exec_cleanup_orphans(&conn, &data_dir));
            }
        }
    }
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

fn format_fts_phrase(input: &str) -> String {
    format!("\"{}\"", input.replace('"', "\"\""))
}

fn build_where_clause(query: &ClipListQuery) -> (String, Vec<Value>) {
    let mut clauses = Vec::new();
    let mut values = Vec::new();

    if let Some(filter) = query.filter {
        match filter {
            ClipFilter::Pinned => clauses.push("clips.pinned_at IS NOT NULL".to_owned()),
            ClipFilter::Text => {
                clauses.push("clips.kind = ?".to_owned());
                values.push(Value::Text(ClipKind::Text.as_str().to_owned()));
            }
            ClipFilter::Rich => {
                clauses.push("clips.kind = ?".to_owned());
                values.push(Value::Text(ClipKind::Rich.as_str().to_owned()));
            }
            ClipFilter::Image => {
                clauses.push("clips.kind = ?".to_owned());
                values.push(Value::Text(ClipKind::Image.as_str().to_owned()));
            }
            ClipFilter::Files => {
                clauses.push("clips.kind = ?".to_owned());
                values.push(Value::Text(ClipKind::Files.as_str().to_owned()));
            }
        }
    }

    if let Some(keyword) = query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if keyword.chars().count() >= 3 {
            clauses.push(
                "clips.id IN (SELECT rowid FROM clips_fts WHERE clips_fts MATCH ?)".to_owned(),
            );
            values.push(Value::Text(format_fts_phrase(keyword)));
        } else {
            clauses.push("clips.search_text LIKE ? ESCAPE '\\'".to_owned());
            values.push(Value::Text(format!("%{}%", escape_like(keyword))));
        }
    }

    let sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    (sql, values)
}

fn row_to_clip_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<ClipItem> {
    let kind_str: String = row.get(1)?;
    let kind = ClipKind::parse(&kind_str).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            1,
            rusqlite::types::Type::Text,
            Box::new(StoreError::InvalidData(format!(
                "unknown clip kind `{kind_str}`"
            ))),
        )
    })?;
    let pinned_at: Option<i64> = row.get(9)?;
    Ok(ClipItem {
        id: row.get(0)?,
        kind,
        preview: row.get(2)?,
        byte_size: row.get(3)?,
        source_app: row.get(4)?,
        meta: row.get(5)?,
        created_at: row.get(6)?,
        last_used_at: row.get(7)?,
        use_count: row.get(8)?,
        pinned: pinned_at.is_some(),
        pinned_at,
    })
}

fn exec_list(conn: &Connection, query: &ClipListQuery) -> Result<ClipListResult, StoreError> {
    let (where_sql, base_params) = build_where_clause(query);

    let count_sql = format!("SELECT COUNT(*) FROM clips{where_sql}");
    let total: i64 = conn.query_row(
        &count_sql,
        rusqlite::params_from_iter(base_params.iter()),
        |row| row.get(0),
    )?;

    let limit = query.limit.min(MAX_LIST_LIMIT) as i64;
    let offset = query.offset.unwrap_or(0) as i64;

    if limit == 0 {
        return Ok(ClipListResult {
            items: Vec::new(),
            total: total.max(0) as u64,
        });
    }

    let list_sql = format!(
        "SELECT id, kind, preview, byte_size, source_app, meta, created_at, last_used_at, use_count, pinned_at
         FROM clips{where_sql}
         ORDER BY last_used_at DESC, id DESC
         LIMIT ? OFFSET ?"
    );

    let mut list_params = base_params;
    list_params.push(Value::Integer(limit));
    list_params.push(Value::Integer(offset));

    let mut stmt = conn.prepare(&list_sql)?;
    let rows = stmt.query_map(
        rusqlite::params_from_iter(list_params.iter()),
        row_to_clip_item,
    )?;
    let mut items = Vec::new();
    for item in rows {
        items.push(item?);
    }

    Ok(ClipListResult {
        items,
        total: total.max(0) as u64,
    })
}

fn exec_usage(conn: &Connection) -> Result<StoreUsage, StoreError> {
    let (count, bytes): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(byte_size), 0) FROM clips",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(StoreUsage {
        count: count.max(0) as u64,
        bytes: bytes.max(0) as u64,
    })
}

fn exec_get_clip(conn: &Connection, id: i64) -> Result<Option<ClipItem>, StoreError> {
    conn.query_row(
        "SELECT id, kind, preview, byte_size, source_app, meta, created_at, last_used_at, use_count, pinned_at
         FROM clips WHERE id = ?1",
        params![id],
        row_to_clip_item,
    )
    .optional()
    .map_err(StoreError::from)
}

fn exec_get_formats(
    conn: &Connection,
    data_dir: &Path,
    clip_id: i64,
) -> Result<Vec<StoredClipFormat>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT format, data, blob_path, size FROM clip_formats WHERE clip_id = ?1 ORDER BY format ASC",
    )?;
    let rows = stmt.query_map(params![clip_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<Vec<u8>>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, i64>(3)?,
        ))
    })?;

    let mut out = Vec::new();
    for row in rows {
        let (format, inline, blob_path, size) = row?;
        let data = match (inline, &blob_path) {
            (Some(bytes), _) => bytes,
            (None, Some(rel)) => fs::read(data_dir.join(rel))?,
            (None, None) => Vec::new(),
        };
        out.push(StoredClipFormat {
            format,
            data,
            blob_path,
            size,
        });
    }
    Ok(out)
}

fn exec_get_files(conn: &Connection, clip_id: i64) -> Result<Vec<StoredClipFile>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT idx, path, name, is_dir, size, mtime FROM clip_files WHERE clip_id = ?1 ORDER BY idx ASC",
    )?;
    let rows = stmt.query_map(params![clip_id], |row| {
        let is_dir: i64 = row.get(3)?;
        Ok(StoredClipFile {
            idx: row.get(0)?,
            path: row.get(1)?,
            name: row.get(2)?,
            is_dir: is_dir != 0,
            size: row.get(4)?,
            mtime: row.get(5)?,
        })
    })?;

    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn write_blob_if_missing(data_dir: &Path, bytes: &[u8]) -> Result<String, StoreError> {
    let hash = sha256_hex(bytes);
    let prefix = &hash[..2];
    let rel_path = format!("blobs/{prefix}/{hash}");
    let full_path = data_dir.join(&rel_path);
    if full_path.exists() {
        return Ok(rel_path);
    }
    if let Some(parent) = full_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_path = data_dir
        .join("blobs")
        .join(prefix)
        .join(format!("{hash}.tmp.{}", std::process::id()));
    fs::write(&tmp_path, bytes)?;
    fs::rename(&tmp_path, &full_path)?;
    Ok(rel_path)
}

fn exec_upsert(
    conn: &mut Connection,
    data_dir: &Path,
    paused: bool,
    limits: &StoreLimits,
    clip: NewClip,
) -> Result<UpsertOutcome, StoreError> {
    if paused {
        return Ok(UpsertOutcome::Skipped);
    }

    let format_bytes: usize = clip.formats.iter().map(|f| f.data.len()).sum();
    let byte_size: i64 = if format_bytes > 0 {
        format_bytes as i64
    } else {
        clip.files.iter().map(|f| f.path.len() as i64).sum()
    };

    if clip.kind == ClipKind::Image
        && limits.max_image_bytes > 0
        && (byte_size as u64) > limits.max_image_bytes
    {
        return Ok(UpsertOutcome::Skipped);
    }

    let now_ms = clip.timestamp_ms.unwrap_or_else(now_epoch_ms);

    // Since writes are serialized on a single writer thread, check for an existing
    // duplicate before hashing or writing any blob files to disk.
    let existing_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM clips WHERE hash = ?1",
            params![clip.hash],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing_id {
        conn.execute(
            "UPDATE clips SET last_used_at = ?1, source_app = COALESCE(?2, source_app) WHERE id = ?3",
            params![now_ms, clip.source_app, id],
        )?;
        return Ok(UpsertOutcome::Deduplicated(id));
    }

    let search_text = normalize_search_text(&clip.search_text);

    // Write large/image blobs before starting the DB transaction so disk I/O stays off the lock.
    let mut prepared_formats = Vec::with_capacity(clip.formats.len());
    for fmt in clip.formats {
        let size = fmt.data.len() as i64;
        let use_blob = fmt.format.starts_with("image/") || fmt.data.len() > INLINE_BLOB_THRESHOLD;
        if use_blob {
            let rel_path = write_blob_if_missing(data_dir, &fmt.data)?;
            prepared_formats.push((fmt.format, None, Some(rel_path), size));
        } else {
            prepared_formats.push((fmt.format, Some(fmt.data), None, size));
        }
    }

    let outcome = {
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO clips (kind, hash, preview, search_text, byte_size, meta, source_app, created_at, last_used_at, use_count, pinned_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 0, NULL)",
            params![
                clip.kind.as_str(),
                clip.hash,
                clip.preview,
                search_text,
                byte_size,
                clip.meta,
                clip.source_app,
                now_ms,
            ],
        )?;
        let id = tx.last_insert_rowid();

        for (format, data, blob_path, size) in prepared_formats {
            tx.execute(
                "INSERT INTO clip_formats (clip_id, format, data, blob_path, size)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, format, data, blob_path, size],
            )?;
        }

        for (idx, file) in clip.files.into_iter().enumerate() {
            tx.execute(
                "INSERT INTO clip_files (clip_id, idx, path, name, is_dir, size, mtime)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    id,
                    idx as i64,
                    file.path,
                    file.name,
                    i64::from(file.is_dir),
                    file.size,
                    file.mtime,
                ],
            )?;
        }

        tx.commit()?;
        UpsertOutcome::Inserted(id)
    };

    // After each insert, enforce count and byte limits (skip age check per design doc).
    let _ = exec_prune(conn, data_dir, limits, now_ms, false)?;

    Ok(outcome)
}

fn extract_thumb_path(meta: Option<&str>) -> Option<String> {
    let raw = meta?;
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    let path = val
        .get("thumbPath")
        .or_else(|| val.get("thumb_path"))
        .and_then(|v| v.as_str())?;
    if path.starts_with("thumbs/") && !path.contains("..") {
        Some(path.to_owned())
    } else {
        None
    }
}

fn collect_clip_assets(
    conn: &Connection,
    ids: &[i64],
) -> Result<(HashSet<String>, HashSet<String>), StoreError> {
    let mut blobs = HashSet::new();
    let mut thumbs = HashSet::new();
    if ids.is_empty() {
        return Ok((blobs, thumbs));
    }

    let mut blob_stmt = conn.prepare(
        "SELECT blob_path FROM clip_formats WHERE clip_id = ?1 AND blob_path IS NOT NULL",
    )?;
    let mut meta_stmt = conn.prepare("SELECT meta FROM clips WHERE id = ?1")?;

    for &id in ids {
        let rows = blob_stmt.query_map(params![id], |row| row.get::<_, String>(0))?;
        for path in rows {
            blobs.insert(path?);
        }
        let meta: Option<String> = meta_stmt
            .query_row(params![id], |row| row.get(0))
            .optional()?
            .flatten();
        if let Some(thumb) = extract_thumb_path(meta.as_deref()) {
            thumbs.insert(thumb);
        }
    }

    Ok((blobs, thumbs))
}

fn remove_unreferenced_assets(
    conn: &Connection,
    data_dir: &Path,
    candidate_blobs: &HashSet<String>,
    candidate_thumbs: &HashSet<String>,
) -> Result<(), StoreError> {
    if !candidate_blobs.is_empty() {
        let mut stmt =
            conn.prepare("SELECT EXISTS(SELECT 1 FROM clip_formats WHERE blob_path = ?1)")?;
        for rel_path in candidate_blobs {
            let still_used: i64 = stmt.query_row(params![rel_path], |row| row.get(0))?;
            if still_used == 0 {
                let full_path = data_dir.join(rel_path);
                if let Err(err) = fs::remove_file(&full_path)
                    && err.kind() != io::ErrorKind::NotFound
                {
                    return Err(StoreError::Io(err));
                }
            }
        }
    }

    if !candidate_thumbs.is_empty() {
        let active_thumbs = collect_all_referenced_thumbs(conn)?;
        for rel_path in candidate_thumbs {
            if !active_thumbs.contains(rel_path) {
                let full_path = data_dir.join(rel_path);
                if let Err(err) = fs::remove_file(&full_path)
                    && err.kind() != io::ErrorKind::NotFound
                {
                    return Err(StoreError::Io(err));
                }
            }
        }
    }

    Ok(())
}

fn collect_all_referenced_thumbs(conn: &Connection) -> Result<HashSet<String>, StoreError> {
    let mut active = HashSet::new();
    let mut stmt = conn.prepare("SELECT meta FROM clips WHERE meta IS NOT NULL")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    for row in rows {
        if let Some(thumb) = extract_thumb_path(Some(&row?)) {
            active.insert(thumb);
        }
    }
    Ok(active)
}

fn delete_clip_ids(
    conn: &mut Connection,
    data_dir: &Path,
    ids: &[i64],
    reclaim_space: bool,
) -> Result<usize, StoreError> {
    if ids.is_empty() {
        return Ok(0);
    }

    let (candidate_blobs, candidate_thumbs);
    let deleted = {
        let tx = conn.transaction()?;
        (candidate_blobs, candidate_thumbs) = collect_clip_assets(&tx, ids)?;
        let mut stmt = tx.prepare("DELETE FROM clips WHERE id = ?1")?;
        let mut count = 0usize;
        for &id in ids {
            count += stmt.execute(params![id])?;
        }
        drop(stmt);
        tx.commit()?;
        count
    };

    if deleted > 0 {
        remove_unreferenced_assets(conn, data_dir, &candidate_blobs, &candidate_thumbs)?;
        if reclaim_space {
            let _ = conn.execute_batch(
                "PRAGMA incremental_vacuum;
                 PRAGMA wal_checkpoint(TRUNCATE);",
            );
        }
    }

    Ok(deleted)
}

fn exec_remove(conn: &mut Connection, data_dir: &Path, id: i64) -> Result<bool, StoreError> {
    let deleted = delete_clip_ids(conn, data_dir, &[id], false)?;
    Ok(deleted > 0)
}

fn exec_set_pinned(conn: &Connection, id: i64, pinned: bool) -> Result<bool, StoreError> {
    let pinned_at = pinned.then(now_epoch_ms);
    let changed = conn.execute(
        "UPDATE clips SET pinned_at = ?1 WHERE id = ?2",
        params![pinned_at, id],
    )?;
    Ok(changed > 0)
}

fn exec_touch_used(conn: &Connection, id: i64, now_ms: i64) -> Result<bool, StoreError> {
    let changed = conn.execute(
        "UPDATE clips SET last_used_at = ?1, use_count = use_count + 1 WHERE id = ?2",
        params![now_ms, id],
    )?;
    Ok(changed > 0)
}

fn exec_clear(
    conn: &mut Connection,
    data_dir: &Path,
    opts: &ClearOptions,
) -> Result<usize, StoreError> {
    let mut clauses = Vec::new();
    let mut values = Vec::new();
    if let Some(since) = opts.since {
        clauses.push("last_used_at >= ?".to_owned());
        values.push(Value::Integer(since));
    }
    if opts.keep_pinned {
        clauses.push("pinned_at IS NULL".to_owned());
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };

    let sql = format!("SELECT id FROM clips{where_sql}");
    let mut stmt = conn.prepare(&sql)?;
    let ids: Vec<i64> = stmt
        .query_map(rusqlite::params_from_iter(values.iter()), |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    drop(stmt);

    delete_clip_ids(conn, data_dir, &ids, true)
}

fn exec_prune(
    conn: &mut Connection,
    data_dir: &Path,
    limits: &StoreLimits,
    now_ms: i64,
    include_age: bool,
) -> Result<usize, StoreError> {
    let mut to_delete = Vec::new();
    let mut seen = HashSet::new();

    // 1. Retention age rule (unpinned only).
    if include_age && let Some(days) = limits.max_age_days {
        let cutoff = now_ms.saturating_sub((days as i64).saturating_mul(MS_PER_DAY));
        let mut stmt =
            conn.prepare("SELECT id FROM clips WHERE pinned_at IS NULL AND last_used_at < ?1")?;
        let rows = stmt.query_map(params![cutoff], |row| row.get::<_, i64>(0))?;
        for id in rows {
            let id = id?;
            if seen.insert(id) {
                to_delete.push(id);
            }
        }
    }

    // 2. Count limit rule (unpinned only).
    if limits.max_count > 0 {
        let mut stmt = conn.prepare(
            "SELECT id FROM clips WHERE pinned_at IS NULL ORDER BY last_used_at DESC, id DESC",
        )?;
        let remaining_unpinned: Vec<i64> = stmt
            .query_map([], |row| row.get::<_, i64>(0))?
            .filter_map(|r| match r {
                Ok(id) if !seen.contains(&id) => Some(Ok(id)),
                Ok(_) => None,
                Err(err) => Some(Err(err)),
            })
            .collect::<Result<_, _>>()?;

        if remaining_unpinned.len() > limits.max_count as usize {
            for &id in &remaining_unpinned[limits.max_count as usize..] {
                if seen.insert(id) {
                    to_delete.push(id);
                }
            }
        }
    }

    // 3. Total byte size rule (sum of all clips' byte_size; evicts oldest unpinned clips).
    if limits.max_bytes > 0 {
        let total_bytes: i64 =
            conn.query_row("SELECT COALESCE(SUM(byte_size), 0) FROM clips", [], |row| {
                row.get(0)
            })?;
        let mut already_freed: i64 = 0;
        if !to_delete.is_empty() {
            let mut stmt = conn.prepare("SELECT byte_size FROM clips WHERE id = ?1")?;
            for &id in &to_delete {
                if let Some(sz) = stmt
                    .query_row(params![id], |row| row.get::<_, i64>(0))
                    .optional()?
                {
                    already_freed = already_freed.saturating_add(sz);
                }
            }
        }

        let mut projected = (total_bytes - already_freed).max(0) as u64;
        if projected > limits.max_bytes {
            let mut stmt = conn.prepare(
                "SELECT id, byte_size FROM clips WHERE pinned_at IS NULL ORDER BY last_used_at ASC, id ASC",
            )?;
            let rows =
                stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?;
            for row in rows {
                if projected <= limits.max_bytes {
                    break;
                }
                let (id, size) = row?;
                if seen.insert(id) {
                    to_delete.push(id);
                    projected = projected.saturating_sub(size.max(0) as u64);
                }
            }
        }
    }

    delete_clip_ids(conn, data_dir, &to_delete, true)
}

fn exec_cleanup_orphans(conn: &Connection, data_dir: &Path) -> Result<usize, StoreError> {
    let mut referenced_blobs = HashSet::new();
    {
        let mut stmt = conn
            .prepare("SELECT DISTINCT blob_path FROM clip_formats WHERE blob_path IS NOT NULL")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for path in rows {
            referenced_blobs.insert(path?);
        }
    }

    let referenced_thumbs = collect_all_referenced_thumbs(conn)?;
    let mut removed = 0usize;

    // Walk blobs/<prefix>/<sha256>
    let blobs_root = data_dir.join("blobs");
    if blobs_root.is_dir() {
        for entry in fs::read_dir(&blobs_root)? {
            let entry = entry?;
            let prefix_path = entry.path();
            if !prefix_path.is_dir() {
                continue;
            }
            let prefix = entry.file_name();
            for file in fs::read_dir(&prefix_path)? {
                let file = file?;
                let file_path = file.path();
                if !file_path.is_file() {
                    continue;
                }
                let rel = format!(
                    "blobs/{}/{}",
                    prefix.to_string_lossy(),
                    file.file_name().to_string_lossy()
                );
                if !referenced_blobs.contains(&rel) && fs::remove_file(&file_path).is_ok() {
                    removed += 1;
                }
            }
        }
    }

    // Walk thumbs/<sha256>.png
    let thumbs_root = data_dir.join("thumbs");
    if thumbs_root.is_dir() {
        for file in fs::read_dir(&thumbs_root)? {
            let file = file?;
            let file_path = file.path();
            if !file_path.is_file() {
                continue;
            }
            let rel = format!("thumbs/{}", file.file_name().to_string_lossy());
            if !referenced_thumbs.contains(&rel) && fs::remove_file(&file_path).is_ok() {
                removed += 1;
            }
        }
    }

    Ok(removed)
}
