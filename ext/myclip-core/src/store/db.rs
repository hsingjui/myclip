//! SQLite storage engine with dedicated serialized writer and read-only reader threads.

use std::{
    fmt, fs, io,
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
use rusqlite::{Connection, OpenFlags};
use tokio::sync::{broadcast, oneshot};

use super::{
    cleanup::{
        DEFAULT_AGE_CLEANUP_INTERVAL, exec_cleanup_orphans, exec_prune,
        load_persisted_capture_options, load_persisted_limits, reclaim_space,
        save_persisted_capture_options, save_persisted_limits,
    },
    hot_cache::HotCache,
    mutations::{
        exec_bump_hash, exec_clear, exec_remove, exec_set_pinned, exec_touch_used, exec_upsert,
    },
    queries::{
        MAX_LIST_LIMIT, exec_get_clip, exec_get_files, exec_get_formats, exec_get_payload_data,
        exec_get_preview, exec_list, exec_usage,
    },
    schema::{configure_read_connection, configure_write_connection, migrate},
    types::{
        CaptureOptions, ClearOptions, ClipItem, ClipListQuery, ClipListResult, ClipPreview,
        NewClip, PruneOptions, PruneResult, StoreChangeEvent, StoreChangeReason, StoreLimits,
        StoreUsage, StoredClipFile, StoredClipFormat, UpsertOutcome,
    },
};

const CHANGE_CHANNEL_CAPACITY: usize = 64;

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

    /// Updates and persists clipboard capture preferences (`saveImages`, `saveFiles`, `autoDeduplicate`, `privacyFilter`).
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

pub(crate) fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
