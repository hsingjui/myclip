//! SQLite storage engine with dedicated serialized writer and read-only reader threads.

use std::{
    fmt, fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use nsh_core::prelude::JsError;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params, types::Value};
use tokio::sync::{broadcast, oneshot};

use super::{
    cleanup::{
        DEFAULT_AGE_CLEANUP_INTERVAL, delete_clip_ids, exec_cleanup_orphans, exec_prune,
        extract_thumb_path, load_persisted_capture_options, load_persisted_limits, reclaim_space,
        save_persisted_capture_options, save_persisted_limits,
    },
    hot_cache::{HotCache, HotEntry},
    schema::{
        INLINE_BLOB_THRESHOLD, configure_read_connection, configure_write_connection, migrate,
    },
    types::{
        CaptureOptions, ClearOptions, ClipFilter, ClipItem, ClipKind, ClipListQuery,
        ClipListResult, ClipPreview, IMAGE_HASH_PREFIX, NewClip, PreviewFileEntry, PruneOptions,
        PruneResult, StoreChangeEvent, StoreChangeReason, StoreLimits, StoreUsage, StoredClipFile,
        StoredClipFormat, UpsertOutcome, build_search_pinyin, normalize_search_text, sha256_hex,
    },
};

const MAX_LIST_LIMIT: u32 = 1000;
const CHANGE_CHANNEL_CAPACITY: usize = 64;
const MAX_PREVIEW_DISPLAY_CHARS: usize = 20_000;
/// Maximum bytes read from a disk text blob when precomputed char/line stats exist in `meta`.
const MAX_PREVIEW_BLOB_READ_BYTES: u64 = (MAX_PREVIEW_DISPLAY_CHARS as u64) * 4 + 16;
/// Number of incremental prune evictions before running a batched `incremental_vacuum` + checkpoint.
const PRUNE_RECLAIM_BATCH: usize = 64;

/// A clip together with its stored formats (non-file clips) or file references (file clips).
pub type ClipPayloadData = (ClipItem, Vec<StoredClipFormat>, Vec<StoredClipFile>);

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
    cleanup_deferred: Arc<AtomicBool>,
    limits: Arc<Mutex<StoreLimits>>,
    capture_options: Arc<Mutex<CaptureOptions>>,
    hot_cache: Arc<RwLock<HotCache>>,
    changes: broadcast::Sender<StoreChangeEvent>,
}

impl StoreEngine {
    /// Opens (or creates) `myclip.db` under `data_dir`, runs migrations and startup cleanup,
    /// and starts worker threads with the default hourly retention check interval.
    pub fn open(data_dir: impl Into<PathBuf>) -> Result<Self, StoreError> {
        Self::open_with_cleanup_interval(data_dir, DEFAULT_AGE_CLEANUP_INTERVAL)
    }

    /// Opens `myclip.db` with a custom periodic retention-age cleanup interval.
    pub fn open_with_cleanup_interval(
        data_dir: impl Into<PathBuf>,
        age_cleanup_interval: Duration,
    ) -> Result<Self, StoreError> {
        let data_dir = data_dir.into();
        fs::create_dir_all(&data_dir)?;
        fs::create_dir_all(data_dir.join("blobs"))?;
        fs::create_dir_all(data_dir.join("thumbs"))?;

        let db_path = data_dir.join("myclip.db");

        let mut write_conn = Connection::open(&db_path)?;
        configure_write_connection(&write_conn)?;
        migrate(&mut write_conn)?;

        let initial_limits = load_persisted_limits(&data_dir);
        // Run startup orphan GC and retention age pruning before serving requests (§2.5).
        exec_cleanup_orphans(&write_conn, &data_dir)?;
        let _ = exec_prune(
            &mut write_conn,
            &data_dir,
            &initial_limits,
            now_epoch_ms(),
            true,
            false,
            true,
            true,
        )?;

        let initial_cache = HotCache::load_from_conn(&write_conn)?;
        let hot_cache = Arc::new(RwLock::new(initial_cache));

        let read_conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        configure_read_connection(&read_conn)?;

        let paused = Arc::new(AtomicBool::new(false));
        let cleanup_deferred = Arc::new(AtomicBool::new(false));
        let limits = Arc::new(Mutex::new(initial_limits));
        let capture_options = Arc::new(Mutex::new(load_persisted_capture_options(&data_dir)));
        let (changes, _) = broadcast::channel(CHANGE_CHANNEL_CAPACITY);

        let (write_tx, write_rx) = mpsc::channel::<WriteCmd>();
        let (read_tx, read_rx) = mpsc::channel::<ReadCmd>();

        let writer_data_dir = data_dir.clone();
        let writer_paused = Arc::clone(&paused);
        let writer_cleanup_deferred = Arc::clone(&cleanup_deferred);
        let writer_limits = Arc::clone(&limits);
        let writer_capture_options = Arc::clone(&capture_options);
        let writer_hot_cache = Arc::clone(&hot_cache);
        let writer_changes = changes.clone();
        let writer_thread = thread::Builder::new()
            .name("myclip-store-writer".into())
            .spawn(move || {
                run_writer(
                    write_conn,
                    writer_data_dir,
                    writer_paused,
                    writer_cleanup_deferred,
                    writer_limits,
                    writer_capture_options,
                    writer_hot_cache,
                    writer_changes,
                    age_cleanup_interval,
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
            cleanup_deferred,
            limits,
            capture_options,
            hot_cache,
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

    /// Defers automatic retention cleanup while the picker window is open.
    ///
    /// When resumed (`deferred == false`), any cleanup skipped while deferred is flushed asynchronously.
    pub fn set_cleanup_deferred(&self, deferred: bool) {
        let was_deferred = self.cleanup_deferred.swap(deferred, Ordering::SeqCst);
        if was_deferred
            && !deferred
            && let Some(tx) = &self.write_tx
        {
            let _ = tx.send(WriteCmd::FlushDeferredCleanup { reply: None });
        }
    }

    /// Returns whether automatic retention cleanup is currently deferred.
    pub fn is_cleanup_deferred(&self) -> bool {
        self.cleanup_deferred.load(Ordering::SeqCst)
    }

    /// Runs any automatic cleanup that was deferred while the picker window was open.
    pub async fn flush_deferred_cleanup(&self) -> Result<usize, StoreError> {
        self.send_write(|reply| WriteCmd::FlushDeferredCleanup { reply: Some(reply) })
            .await
    }

    /// Returns a snapshot of the currently configured storage limits.
    pub fn limits(&self) -> StoreLimits {
        self.limits
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// Returns a snapshot of the currently configured clipboard capture preferences.
    pub fn capture_options(&self) -> CaptureOptions {
        self.capture_options
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// Updates and persists clipboard capture preferences (`saveImages`, `saveFiles`, `autoDeduplicate`).
    pub fn set_capture_options(&self, opts: CaptureOptions) {
        if let Ok(mut guard) = self.capture_options.lock() {
            *guard = opts.clone();
        }
        if let Err(err) = save_persisted_capture_options(&self.data_dir, &opts) {
            log::warn!("failed to persist capture options: {err}");
        }
    }

    /// Subscribes to store mutation events.
    pub fn subscribe_changes(&self) -> broadcast::Receiver<StoreChangeEvent> {
        self.changes.subscribe()
    }

    /// Queries clipboard history with optional search, category/pinned filter, and pagination.
    pub async fn list(&self, query: ClipListQuery) -> Result<ClipListResult, StoreError> {
        if let Ok(cache) = self.hot_cache.read()
            && let Some(result) = cache.list(&query, MAX_LIST_LIMIT)
        {
            return Ok(result);
        }
        self.send_read(|reply| ReadCmd::List { query, reply }).await
    }

    /// Returns total clip count and aggregate stored bytes.
    pub async fn usage(&self) -> Result<StoreUsage, StoreError> {
        if let Ok(cache) = self.hot_cache.read()
            && let Some(usage) = cache.usage()
        {
            return Ok(usage);
        }
        self.send_read(|reply| ReadCmd::Usage { reply }).await
    }

    /// Fetches a single clip by id, or `None` if it does not exist.
    pub async fn get_clip(&self, id: i64) -> Result<Option<ClipItem>, StoreError> {
        if let Ok(cache) = self.hot_cache.read()
            && let Some(item) = cache.get_clip(id)
        {
            return Ok(item);
        }
        self.send_read(|reply| ReadCmd::GetClip { id, reply }).await
    }

    /// Fast-path O(1) deduplication check + bump for callers (e.g. image capture) that want
    /// to avoid expensive decoding/thumbnail work when an identical hash is already stored.
    pub fn try_dedup_hash_blocking(
        &self,
        hash: &str,
        source_app: Option<String>,
    ) -> Result<Option<i64>, StoreError> {
        if self.is_paused() || !self.capture_options().auto_deduplicate {
            return Ok(None);
        }
        // Check hot cache first to skip waking the writer thread on a cache miss.
        if let Ok(cache) = self.hot_cache.read()
            && let Some(found) = cache.find_id_by_hash(hash)
            && found.is_none()
        {
            return Ok(None);
        }
        let tx = self.write_tx.as_ref().ok_or(StoreError::Closed)?;
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(WriteCmd::BumpHashBlocking {
            hash: hash.to_owned(),
            source_app,
            reply: reply_tx,
        })
        .map_err(|_| StoreError::Closed)?;
        reply_rx.recv().map_err(|_| StoreError::Closed)?
    }

    /// Loads clip metadata together with its formats or file references in a single reader hop.
    pub async fn get_payload_data(&self, id: i64) -> Result<Option<ClipPayloadData>, StoreError> {
        self.send_read(|reply| ReadCmd::GetPayloadData { id, reply })
            .await
    }

    /// Loads detailed preview content, stats, and resolved source-app metadata for a clip.
    pub async fn get_preview(&self, id: i64) -> Result<Option<ClipPreview>, StoreError> {
        self.send_read(|reply| ReadCmd::GetPreview { id, reply })
            .await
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
        self.send_write(|reply| WriteCmd::TouchUsed {
            id,
            now_ms,
            reply: Some(reply),
        })
        .await
    }

    /// Fire-and-forget variant of [`Self::touch_used`] so paste/copy returns without waiting on disk.
    pub fn touch_used_async(&self, id: i64) {
        if let Some(tx) = &self.write_tx {
            let _ = tx.send(WriteCmd::TouchUsed {
                id,
                now_ms: None,
                reply: None,
            });
        }
    }

    /// Runs retention, count, and size pruning against the current limits (preserving pinned clips).
    pub async fn prune(&self, now_ms: Option<i64>) -> Result<usize, StoreError> {
        self.send_write(|reply| WriteCmd::Prune { now_ms, reply })
            .await
    }

    /// Runs an on-demand cleanup against the current limits, optionally including pinned clips,
    /// cleans unreferenced blob/thumbnail files, and reclaims SQLite space.
    pub async fn prune_with_options(
        &self,
        opts: PruneOptions,
        now_ms: Option<i64>,
    ) -> Result<PruneResult, StoreError> {
        self.send_write(|reply| WriteCmd::PruneWithOptions {
            opts,
            now_ms,
            reply,
        })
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
    GetPayloadData {
        id: i64,
        reply: oneshot::Sender<Result<Option<ClipPayloadData>, StoreError>>,
    },
    GetPreview {
        id: i64,
        reply: oneshot::Sender<Result<Option<ClipPreview>, StoreError>>,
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
    BumpHashBlocking {
        hash: String,
        source_app: Option<String>,
        reply: mpsc::Sender<Result<Option<i64>, StoreError>>,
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
        reply: Option<oneshot::Sender<Result<(), StoreError>>>,
    },
    Prune {
        now_ms: Option<i64>,
        reply: oneshot::Sender<Result<usize, StoreError>>,
    },
    PruneWithOptions {
        opts: PruneOptions,
        now_ms: Option<i64>,
        reply: oneshot::Sender<Result<PruneResult, StoreError>>,
    },
    CleanupOrphans {
        reply: oneshot::Sender<Result<usize, StoreError>>,
    },
    FlushDeferredCleanup {
        reply: Option<oneshot::Sender<Result<usize, StoreError>>>,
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
            ReadCmd::GetPayloadData { id, reply } => {
                let _ = reply.send(exec_get_payload_data(&conn, &data_dir, id));
            }
            ReadCmd::GetPreview { id, reply } => {
                let _ = reply.send(exec_get_preview(&conn, &data_dir, id));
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

#[allow(clippy::too_many_arguments)]
fn run_writer(
    mut conn: Connection,
    data_dir: PathBuf,
    paused: Arc<AtomicBool>,
    cleanup_deferred: Arc<AtomicBool>,
    limits: Arc<Mutex<StoreLimits>>,
    capture_options: Arc<Mutex<CaptureOptions>>,
    hot_cache: Arc<RwLock<HotCache>>,
    changes: broadcast::Sender<StoreChangeEvent>,
    age_cleanup_interval: Duration,
    rx: mpsc::Receiver<WriteCmd>,
) {
    let mut last_age_prune = Instant::now();
    let mut pending_quota_prune = false;
    let mut pending_age_prune = false;
    let mut evicted_since_reclaim = 0usize;

    loop {
        let wait = age_cleanup_interval.saturating_sub(last_age_prune.elapsed());
        let cmd = match rx.recv_timeout(wait) {
            Ok(cmd) => cmd,
            Err(RecvTimeoutError::Timeout) => {
                last_age_prune = Instant::now();
                if cleanup_deferred.load(Ordering::SeqCst) {
                    pending_age_prune = true;
                    continue;
                }
                let current_limits = limits.lock().map(|guard| guard.clone()).unwrap_or_default();
                if let Ok(outcome) = exec_prune(
                    &mut conn,
                    &data_dir,
                    &current_limits,
                    now_epoch_ms(),
                    true,
                    false,
                    true,
                    true,
                ) {
                    pending_age_prune = false;
                    pending_quota_prune = false;
                    if !outcome.deleted_ids.is_empty() {
                        evicted_since_reclaim = 0;
                        if let Ok(mut cache) = hot_cache.write() {
                            cache.sync_after_delete(&conn, &outcome.deleted_ids);
                        }
                        let _ = changes.send(StoreChangeEvent {
                            reason: StoreChangeReason::Prune,
                            clip_id: None,
                        });
                    }
                }
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        };

        match cmd {
            WriteCmd::Upsert { clip, reply } => {
                let current_limits = limits.lock().map(|guard| guard.clone()).unwrap_or_default();
                let auto_deduplicate = capture_options
                    .lock()
                    .map(|guard| guard.auto_deduplicate)
                    .unwrap_or(true);
                let defer = cleanup_deferred.load(Ordering::SeqCst);
                let res = exec_upsert(
                    &mut conn,
                    &data_dir,
                    paused.load(Ordering::SeqCst),
                    &current_limits,
                    auto_deduplicate,
                    defer,
                    &hot_cache,
                    &mut evicted_since_reclaim,
                    clip,
                );
                if let Ok(UpsertOutcome::Inserted(id) | UpsertOutcome::Deduplicated(id)) = &res {
                    if defer && matches!(res, Ok(UpsertOutcome::Inserted(_))) {
                        pending_quota_prune = true;
                    }
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Upsert,
                        clip_id: Some(*id),
                    });
                }
                let _ = reply.send(res);
            }
            WriteCmd::UpsertBlocking { clip, reply } => {
                let current_limits = limits.lock().map(|guard| guard.clone()).unwrap_or_default();
                let auto_deduplicate = capture_options
                    .lock()
                    .map(|guard| guard.auto_deduplicate)
                    .unwrap_or(true);
                let defer = cleanup_deferred.load(Ordering::SeqCst);
                let res = exec_upsert(
                    &mut conn,
                    &data_dir,
                    paused.load(Ordering::SeqCst),
                    &current_limits,
                    auto_deduplicate,
                    defer,
                    &hot_cache,
                    &mut evicted_since_reclaim,
                    clip,
                );
                if let Ok(UpsertOutcome::Inserted(id) | UpsertOutcome::Deduplicated(id)) = &res {
                    if defer && matches!(res, Ok(UpsertOutcome::Inserted(_))) {
                        pending_quota_prune = true;
                    }
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Upsert,
                        clip_id: Some(*id),
                    });
                }
                let _ = reply.send(res);
            }
            WriteCmd::BumpHashBlocking {
                hash,
                source_app,
                reply,
            } => {
                let auto_deduplicate = capture_options
                    .lock()
                    .map(|guard| guard.auto_deduplicate)
                    .unwrap_or(true);
                let res = if paused.load(Ordering::SeqCst) || !auto_deduplicate {
                    Ok(None)
                } else {
                    exec_bump_hash(&conn, &hot_cache, &hash, source_app)
                };
                if let Ok(Some(id)) = &res {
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
                    if let Ok(mut cache) = hot_cache.write() {
                        cache.sync_after_delete(&conn, &[id]);
                    }
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Remove,
                        clip_id: Some(id),
                    });
                }
                let _ = reply.send(res.map(|_| ()));
            }
            WriteCmd::SetPinned { id, pinned, reply } => {
                let pinned_at = pinned.then(now_epoch_ms);
                let res = exec_set_pinned(&conn, id, pinned_at);
                if let Ok(changed) = &res
                    && *changed
                {
                    if let Ok(mut cache) = hot_cache.write() {
                        cache.set_pinned(id, pinned_at);
                    }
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
                    evicted_since_reclaim = 0;
                    if let Ok(mut cache) = hot_cache.write() {
                        cache.reload_from_conn(&conn);
                    }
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
                if let Err(err) = save_persisted_limits(&data_dir, &new_limits) {
                    log::warn!("failed to persist store limits: {err}");
                }
                if cleanup_deferred.load(Ordering::SeqCst) {
                    pending_age_prune = true;
                    let _ = reply.send(Ok(()));
                } else {
                    let res = exec_prune(
                        &mut conn,
                        &data_dir,
                        &new_limits,
                        now_epoch_ms(),
                        true,
                        false,
                        true,
                        true,
                    );
                    last_age_prune = Instant::now();
                    pending_age_prune = false;
                    pending_quota_prune = false;
                    if let Ok(outcome) = &res
                        && !outcome.deleted_ids.is_empty()
                    {
                        evicted_since_reclaim = 0;
                        if let Ok(mut cache) = hot_cache.write() {
                            cache.sync_after_delete(&conn, &outcome.deleted_ids);
                        }
                        let _ = changes.send(StoreChangeEvent {
                            reason: StoreChangeReason::Prune,
                            clip_id: None,
                        });
                    }
                    let _ = reply.send(res.map(|_| ()));
                }
            }
            WriteCmd::TouchUsed { id, now_ms, reply } => {
                let ts = now_ms.unwrap_or_else(now_epoch_ms);
                let res = exec_touch_used(&conn, id, ts);
                if let Ok(changed) = &res
                    && *changed
                {
                    if let Ok(mut cache) = hot_cache.write() {
                        cache.touch_used(id, ts);
                    }
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Touch,
                        clip_id: Some(id),
                    });
                }
                if let Some(reply) = reply {
                    let _ = reply.send(res.map(|_| ()));
                }
            }
            WriteCmd::Prune { now_ms, reply } => {
                let current_limits = limits.lock().map(|guard| guard.clone()).unwrap_or_default();
                let res = exec_prune(
                    &mut conn,
                    &data_dir,
                    &current_limits,
                    now_ms.unwrap_or_else(now_epoch_ms),
                    true,
                    false,
                    true,
                    true,
                );
                last_age_prune = Instant::now();
                pending_age_prune = false;
                pending_quota_prune = false;
                if let Ok(outcome) = &res
                    && !outcome.deleted_ids.is_empty()
                {
                    evicted_since_reclaim = 0;
                    if let Ok(mut cache) = hot_cache.write() {
                        cache.sync_after_delete(&conn, &outcome.deleted_ids);
                    }
                    let _ = changes.send(StoreChangeEvent {
                        reason: StoreChangeReason::Prune,
                        clip_id: None,
                    });
                }
                let _ = reply.send(res.map(|outcome| outcome.deleted_ids.len()));
            }
            WriteCmd::PruneWithOptions {
                opts,
                now_ms,
                reply,
            } => {
                let current_limits = limits.lock().map(|guard| guard.clone()).unwrap_or_default();
                let save_images = capture_options
                    .lock()
                    .map(|guard| guard.save_images)
                    .unwrap_or(true);
                let res = (|| -> Result<PruneResult, StoreError> {
                    let outcome = exec_prune(
                        &mut conn,
                        &data_dir,
                        &current_limits,
                        now_ms.unwrap_or_else(now_epoch_ms),
                        true,
                        save_images,
                        opts.keep_pinned,
                        true,
                    )?;
                    let removed_orphans = exec_cleanup_orphans(&conn, &data_dir)? as u64;
                    if outcome.deleted_ids.is_empty() {
                        let _ = reclaim_space(&conn);
                    }
                    last_age_prune = Instant::now();
                    pending_age_prune = false;
                    pending_quota_prune = false;
                    evicted_since_reclaim = 0;
                    if !outcome.deleted_ids.is_empty() {
                        if let Ok(mut cache) = hot_cache.write() {
                            cache.sync_after_delete(&conn, &outcome.deleted_ids);
                        }
                        let _ = changes.send(StoreChangeEvent {
                            reason: StoreChangeReason::Prune,
                            clip_id: None,
                        });
                    }
                    Ok(PruneResult {
                        removed_clips: outcome.deleted_ids.len() as u64,
                        freed_bytes: outcome.freed_bytes,
                        removed_orphans,
                    })
                })();
                let _ = reply.send(res);
            }
            WriteCmd::CleanupOrphans { reply } => {
                let _ = reply.send(exec_cleanup_orphans(&conn, &data_dir));
            }
            WriteCmd::FlushDeferredCleanup { reply } => {
                let res = if !cleanup_deferred.load(Ordering::SeqCst)
                    && (pending_age_prune || pending_quota_prune)
                {
                    let include_age = pending_age_prune;
                    let current_limits =
                        limits.lock().map(|guard| guard.clone()).unwrap_or_default();
                    let pruned = exec_prune(
                        &mut conn,
                        &data_dir,
                        &current_limits,
                        now_epoch_ms(),
                        include_age,
                        false,
                        true,
                        true,
                    );
                    if include_age {
                        last_age_prune = Instant::now();
                    }
                    pending_age_prune = false;
                    pending_quota_prune = false;
                    if let Ok(outcome) = &pruned
                        && !outcome.deleted_ids.is_empty()
                    {
                        evicted_since_reclaim = 0;
                        if let Ok(mut cache) = hot_cache.write() {
                            cache.sync_after_delete(&conn, &outcome.deleted_ids);
                        }
                        let _ = changes.send(StoreChangeEvent {
                            reason: StoreChangeReason::Prune,
                            clip_id: None,
                        });
                    }
                    pruned.map(|outcome| outcome.deleted_ids.len())
                } else {
                    Ok(0)
                };
                if let Some(reply) = reply {
                    let _ = reply.send(res);
                }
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
                clauses.push("clips.kind IN (?, ?)".to_owned());
                values.push(Value::Text(ClipKind::Text.as_str().to_owned()));
                values.push(Value::Text(ClipKind::Rich.as_str().to_owned()));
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
            clauses.push(
                "(clips.search_text LIKE ? ESCAPE '\\' OR clips.search_pinyin LIKE ? ESCAPE '\\')"
                    .to_owned(),
            );
            let pattern = format!("%{}%", escape_like(keyword));
            values.push(Value::Text(pattern.clone()));
            values.push(Value::Text(pattern));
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
    // Keep the count and page on the same read-only WAL snapshot.
    let snapshot = conn.unchecked_transaction()?;
    let conn = &snapshot;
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
    let mut stmt = conn.prepare_cached(
        "SELECT id, kind, preview, byte_size, source_app, meta, created_at, last_used_at, use_count, pinned_at
         FROM clips WHERE id = ?1",
    )?;
    stmt.query_row(params![id], row_to_clip_item)
        .optional()
        .map_err(StoreError::from)
}

fn exec_get_payload_data(
    conn: &Connection,
    data_dir: &Path,
    id: i64,
) -> Result<Option<ClipPayloadData>, StoreError> {
    let Some(clip) = exec_get_clip(conn, id)? else {
        return Ok(None);
    };
    let formats = if clip.kind == ClipKind::Files {
        Vec::new()
    } else {
        exec_get_formats(conn, data_dir, id)?
    };
    let files = if clip.kind == ClipKind::Files {
        exec_get_files(conn, id)?
    } else {
        Vec::new()
    };
    Ok(Some((clip, formats, files)))
}

/// Reads precomputed `(charCount, lineCount)` from clip JSON metadata when present.
fn meta_text_stats(meta: Option<&str>) -> Option<(u32, u32)> {
    let val = meta.and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())?;
    let chars = val
        .get("charCount")
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok())?;
    let lines = val
        .get("lineCount")
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok())?;
    Some((chars, lines))
}

/// Merges precomputed `charCount` and `lineCount` into optional JSON metadata.
fn with_text_stats_meta(meta: Option<String>, char_count: u32, line_count: u32) -> String {
    let mut obj = meta
        .as_deref()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));
    obj["charCount"] = char_count.into();
    obj["lineCount"] = line_count.into();
    obj.to_string()
}

/// Reads up to `max_bytes` from `path` so large disk blobs do not load completely into RAM for preview.
fn read_file_prefix(path: &Path, max_bytes: u64) -> io::Result<Vec<u8>> {
    let file = fs::File::open(path)?;
    let mut buf = Vec::with_capacity((max_bytes as usize).min(64 * 1024));
    file.take(max_bytes).read_to_end(&mut buf)?;
    Ok(buf)
}

fn exec_get_preview(
    conn: &Connection,
    data_dir: &Path,
    id: i64,
) -> Result<Option<ClipPreview>, StoreError> {
    let Some(clip) = exec_get_clip(conn, id)? else {
        return Ok(None);
    };

    let (source_app_name, source_app_icon_path) = match clip.source_app.as_deref() {
        Some(app_id) => crate::platform::resolve_app_info(app_id, data_dir),
        None => (None, None),
    };

    let mut text = None;
    let mut text_truncated = false;
    let mut line_count = None;
    let mut char_count = None;
    let mut image_path = None;
    let mut image_width = None;
    let mut image_height = None;
    let mut files = Vec::new();

    match clip.kind {
        ClipKind::Text | ClipKind::Rich => {
            let mut stmt = conn.prepare_cached(
                "SELECT data, blob_path FROM clip_formats WHERE clip_id = ?1 AND format = 'text/plain'",
            )?;
            let raw_row: Option<(Option<Vec<u8>>, Option<String>)> = stmt
                .query_row(params![id], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()?;

            let cached_stats = meta_text_stats(clip.meta.as_deref());
            match raw_row {
                Some((None, Some(rel))) if cached_stats.is_some() => {
                    let (total_chars, total_lines) = cached_stats.unwrap();
                    char_count = Some(total_chars);
                    line_count = Some(total_lines);
                    let prefix_bytes =
                        read_file_prefix(&data_dir.join(rel), MAX_PREVIEW_BLOB_READ_BYTES)
                            .unwrap_or_else(|_| clip.preview.as_bytes().to_vec());
                    let prefix_str = String::from_utf8_lossy(&prefix_bytes);
                    if (total_chars as usize) > MAX_PREVIEW_DISPLAY_CHARS {
                        let end_byte = prefix_str
                            .char_indices()
                            .nth(MAX_PREVIEW_DISPLAY_CHARS)
                            .map_or(prefix_str.len(), |(idx, _)| idx);
                        text = Some(prefix_str[..end_byte].to_owned());
                        text_truncated = true;
                    } else {
                        text = Some(prefix_str.into_owned());
                    }
                }
                _ => {
                    let full_text = match raw_row {
                        Some((Some(bytes), _)) => String::from_utf8_lossy(&bytes).into_owned(),
                        Some((None, Some(rel))) => fs::read(data_dir.join(rel))
                            .map(|b| String::from_utf8_lossy(&b).into_owned())
                            .unwrap_or_else(|_| clip.preview.clone()),
                        _ => clip.preview.clone(),
                    };

                    let (total_chars, total_lines) = cached_stats.unwrap_or_else(|| {
                        let c = u32::try_from(full_text.chars().count()).unwrap_or(u32::MAX);
                        let l = u32::try_from(full_text.lines().count().max(1)).unwrap_or(u32::MAX);
                        (c, l)
                    });
                    char_count = Some(total_chars);
                    line_count = Some(total_lines);

                    if (total_chars as usize) > MAX_PREVIEW_DISPLAY_CHARS {
                        let end_byte = full_text
                            .char_indices()
                            .nth(MAX_PREVIEW_DISPLAY_CHARS)
                            .map_or(full_text.len(), |(idx, _)| idx);
                        text = Some(full_text[..end_byte].to_owned());
                        text_truncated = true;
                    } else {
                        text = Some(full_text);
                    }
                }
            }
        }
        ClipKind::Image => {
            let mut stmt = conn.prepare_cached(
                "SELECT blob_path FROM clip_formats WHERE clip_id = ?1 AND format = 'image/png'",
            )?;
            let blob_path: Option<String> = stmt
                .query_row(params![id], |row| row.get(0))
                .optional()?
                .flatten();

            let (width, height, meta_thumb) = meta_image_info(clip.meta.as_deref());
            image_width = width;
            image_height = height;
            image_path = blob_path
                .filter(|rel| data_dir.join(rel).exists())
                .or(meta_thumb);
        }
        ClipKind::Files => {
            let stored = exec_get_files(conn, id)?;
            files = stored
                .into_iter()
                .map(|entry| {
                    let exists = Path::new(&entry.path).exists();
                    PreviewFileEntry {
                        path: entry.path,
                        name: entry.name,
                        is_dir: entry.is_dir,
                        size: entry.size,
                        exists,
                    }
                })
                .collect();
            // A single copied image file previews as the image itself.
            if let [entry] = files.as_slice()
                && let (width, height, Some(thumb)) = meta_image_info(clip.meta.as_deref())
            {
                image_width = width;
                image_height = height;
                image_path = Some(if entry.exists {
                    entry.path.clone()
                } else {
                    thumb
                });
            }
        }
    }

    Ok(Some(ClipPreview {
        id: clip.id,
        kind: clip.kind,
        byte_size: clip.byte_size,
        text,
        text_truncated,
        line_count,
        char_count,
        image_path,
        image_width,
        image_height,
        files,
        source_app: clip.source_app,
        source_app_name,
        source_app_icon_path,
    }))
}

/// Reads `(width, height, thumbPath)` from a clip's JSON metadata.
fn meta_image_info(meta: Option<&str>) -> (Option<u32>, Option<u32>, Option<String>) {
    let Some(val) = meta.and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok()) else {
        return (None, None, None);
    };
    let dimension = |key: &str| {
        val.get(key)
            .and_then(|v| v.as_u64())
            .and_then(|n| u32::try_from(n).ok())
    };
    let thumb = val
        .get("thumbPath")
        .or_else(|| val.get("thumb_path"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    (dimension("width"), dimension("height"), thumb)
}

fn exec_get_formats(
    conn: &Connection,
    data_dir: &Path,
    clip_id: i64,
) -> Result<Vec<StoredClipFormat>, StoreError> {
    let mut stmt = conn.prepare_cached(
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
    let mut stmt = conn.prepare_cached(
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

fn write_blob_if_missing(
    data_dir: &Path,
    bytes: &[u8],
    precomputed_sha: Option<&str>,
) -> Result<String, StoreError> {
    let owned_hash;
    let hash = match precomputed_sha {
        Some(sha) if sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()) => sha,
        _ => {
            owned_hash = sha256_hex(bytes);
            owned_hash.as_str()
        }
    };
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

fn exec_bump_hash(
    conn: &Connection,
    hot_cache: &Arc<RwLock<HotCache>>,
    hash: &str,
    source_app: Option<String>,
) -> Result<Option<i64>, StoreError> {
    let mut find_stmt = conn.prepare_cached(
        "SELECT id FROM clips WHERE hash = ?1 ORDER BY last_used_at DESC, id DESC LIMIT 1",
    )?;
    let existing_id: Option<i64> = find_stmt
        .query_row(params![hash], |row| row.get(0))
        .optional()?;
    let Some(id) = existing_id else {
        return Ok(None);
    };
    let now_ms = now_epoch_ms();
    let mut update_stmt = conn.prepare_cached(
        "UPDATE clips SET last_used_at = ?1, source_app = COALESCE(?2, source_app) WHERE id = ?3",
    )?;
    update_stmt.execute(params![now_ms, source_app, id])?;
    if let Ok(mut cache) = hot_cache.write() {
        cache.update_dedup(id, now_ms, source_app, None);
    }
    Ok(Some(id))
}

#[allow(clippy::too_many_arguments)]
fn exec_upsert(
    conn: &mut Connection,
    data_dir: &Path,
    paused: bool,
    limits: &StoreLimits,
    auto_deduplicate: bool,
    defer_prune: bool,
    hot_cache: &Arc<RwLock<HotCache>>,
    evicted_since_reclaim: &mut usize,
    mut clip: NewClip,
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
    // duplicate before writing any blob files to disk when deduplication is enabled.
    if auto_deduplicate {
        let mut find_stmt = conn.prepare_cached(
            "SELECT id FROM clips WHERE hash = ?1 ORDER BY last_used_at DESC, id DESC LIMIT 1",
        )?;
        let existing_id: Option<i64> = find_stmt
            .query_row(params![clip.hash], |row| row.get(0))
            .optional()?;
        drop(find_stmt);
        if let Some(id) = existing_id {
            // File metadata (size, icon) can change between copies of the same paths.
            let refreshed_meta = clip
                .meta
                .as_deref()
                .filter(|_| clip.kind == ClipKind::Files)
                .map(str::to_owned);
            let refreshed_thumb = extract_thumb_path(refreshed_meta.as_deref());
            let mut update_stmt = conn.prepare_cached(
                "UPDATE clips SET last_used_at = ?1, source_app = COALESCE(?2, source_app), meta = COALESCE(?3, meta), thumb_path = COALESCE(?4, thumb_path) WHERE id = ?5",
            )?;
            update_stmt.execute(params![
                now_ms,
                clip.source_app,
                refreshed_meta,
                refreshed_thumb,
                id
            ])?;
            if let Ok(mut cache) = hot_cache.write() {
                cache.update_dedup(id, now_ms, clip.source_app, refreshed_meta);
            }
            return Ok(UpsertOutcome::Deduplicated(id));
        }
    }

    // Precompute char/line stats for large text blobs so `get_preview` can read only a prefix.
    if matches!(clip.kind, ClipKind::Text | ClipKind::Rich)
        && let Some(plain_fmt) = clip
            .formats
            .iter()
            .find(|f| f.format == "text/plain" && f.data.len() > INLINE_BLOB_THRESHOLD)
    {
        let text = String::from_utf8_lossy(&plain_fmt.data);
        let chars = u32::try_from(text.chars().count()).unwrap_or(u32::MAX);
        let lines = u32::try_from(text.lines().count().max(1)).unwrap_or(u32::MAX);
        clip.meta = Some(with_text_stats_meta(clip.meta.take(), chars, lines));
    }

    let search_text = normalize_search_text(&clip.search_text);
    let search_pinyin = build_search_pinyin(&search_text);
    let thumb_path = extract_thumb_path(clip.meta.as_deref());

    // Write large/image blobs before starting the DB transaction so disk I/O stays off the lock.
    let img_sha = if clip.kind == ClipKind::Image {
        clip.hash.strip_prefix(IMAGE_HASH_PREFIX)
    } else {
        None
    };
    let mut prepared_formats = Vec::with_capacity(clip.formats.len());
    for fmt in clip.formats {
        let size = fmt.data.len() as i64;
        let use_blob = fmt.format.starts_with("image/") || fmt.data.len() > INLINE_BLOB_THRESHOLD;
        if use_blob {
            let precomputed = (fmt.format == "image/png").then_some(img_sha).flatten();
            let rel_path = write_blob_if_missing(data_dir, &fmt.data, precomputed)?;
            prepared_formats.push((fmt.format, None, Some(rel_path), size));
        } else {
            prepared_formats.push((fmt.format, Some(fmt.data), None, size));
        }
    }

    let id = {
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO clips (kind, hash, preview, search_text, search_pinyin, byte_size, meta, thumb_path, source_app, created_at, last_used_at, use_count, pinned_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, 0, NULL)",
            params![
                clip.kind.as_str(),
                clip.hash,
                clip.preview,
                search_text,
                search_pinyin,
                byte_size,
                clip.meta,
                thumb_path,
                clip.source_app,
                now_ms,
            ],
        )?;
        let id = tx.last_insert_rowid();

        if !prepared_formats.is_empty() {
            let mut fmt_stmt = tx.prepare_cached(
                "INSERT INTO clip_formats (clip_id, format, data, blob_path, size)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for (format, data, blob_path, size) in prepared_formats {
                fmt_stmt.execute(params![id, format, data, blob_path, size])?;
            }
        }

        if !clip.files.is_empty() {
            let mut file_stmt = tx.prepare_cached(
                "INSERT INTO clip_files (clip_id, idx, path, name, is_dir, size, mtime)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for (idx, file) in clip.files.into_iter().enumerate() {
                file_stmt.execute(params![
                    id,
                    idx as i64,
                    file.path,
                    file.name,
                    i64::from(file.is_dir),
                    file.size,
                    file.mtime,
                ])?;
            }
        }

        tx.commit()?;
        id
    };

    let eviction_plan: Option<Vec<i64>> = if let Ok(mut cache) = hot_cache.write() {
        cache.insert(HotEntry::new(
            ClipItem {
                id,
                kind: clip.kind,
                preview: clip.preview,
                byte_size,
                source_app: clip.source_app,
                meta: clip.meta,
                created_at: now_ms,
                last_used_at: now_ms,
                use_count: 0,
                pinned: false,
                pinned_at: None,
            },
            clip.hash,
            search_text.to_lowercase(),
            search_pinyin,
        ));
        cache.quota_eviction_ids(limits)
    } else {
        None
    };

    // After each insert, enforce count and byte limits (skip age check per design doc §2.5),
    // unless automatic cleanup is deferred while the picker window is open.
    if !defer_prune {
        let deleted_ids = match eviction_plan {
            Some(ids) if ids.is_empty() => Vec::new(),
            Some(ids) => {
                let deleted = delete_clip_ids(conn, data_dir, &ids, false)?;
                if deleted > 0 { ids } else { Vec::new() }
            }
            None => {
                exec_prune(conn, data_dir, limits, now_ms, false, false, true, false)?.deleted_ids
            }
        };
        if !deleted_ids.is_empty() {
            if let Ok(mut cache) = hot_cache.write() {
                cache.sync_after_delete(conn, &deleted_ids);
            }
            *evicted_since_reclaim += deleted_ids.len();
            if *evicted_since_reclaim >= PRUNE_RECLAIM_BATCH {
                *evicted_since_reclaim = 0;
                let _ = reclaim_space(conn);
            }
        }
    }
    if let Ok(mut cache) = hot_cache.write() {
        cache.enforce_capacity();
    }

    Ok(UpsertOutcome::Inserted(id))
}

fn exec_remove(conn: &mut Connection, data_dir: &Path, id: i64) -> Result<bool, StoreError> {
    // A user-initiated delete also truncates the WAL so the removed content leaves no old frames.
    let deleted = delete_clip_ids(conn, data_dir, &[id], true)?;
    Ok(deleted > 0)
}

fn exec_set_pinned(conn: &Connection, id: i64, pinned_at: Option<i64>) -> Result<bool, StoreError> {
    let mut stmt = conn.prepare_cached("UPDATE clips SET pinned_at = ?1 WHERE id = ?2")?;
    let changed = stmt.execute(params![pinned_at, id])?;
    Ok(changed > 0)
}

fn exec_touch_used(conn: &Connection, id: i64, now_ms: i64) -> Result<bool, StoreError> {
    let mut stmt = conn.prepare_cached(
        "UPDATE clips SET last_used_at = ?1, use_count = use_count + 1 WHERE id = ?2",
    )?;
    let changed = stmt.execute(params![now_ms, id])?;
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
