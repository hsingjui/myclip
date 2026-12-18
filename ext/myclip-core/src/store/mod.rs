//! SQLite clipboard history storage and `Store` native module for TypeScript.

pub mod cleanup;
pub mod db;
pub(crate) mod hot_cache;
mod mutations;
mod queries;
pub mod schema;
pub mod types;

#[cfg(test)]
mod hot_cache_tests;
#[cfg(test)]
mod tests;

use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
    rc::{Rc, Weak},
    sync::{Arc, OnceLock},
};

use nsh_core::{element::Local, prelude::*};
use tokio::sync::{broadcast, oneshot};

use self::db::{StoreEngine, StoreError};
pub use self::types::{
    CaptureOptions, ClearOptions, ClipFilter, ClipItem, ClipKind, ClipListQuery, ClipListResult,
    ClipPreview, NewClip, NewClipFile, NewClipFormat, PreviewFileEntry, PruneOptions, PruneResult,
    StoreChangeEvent, StoreChangeReason, StoreEvent, StoreLimits, StoreUsage, StoredClipFile,
    StoredClipFormat, UpsertOutcome,
};

static GLOBAL_STORE: OnceLock<Result<Arc<StoreEngine>, String>> = OnceLock::new();

/// Resolves the default directory for `myclip.db`, `blobs/`, and `thumbs/`.
fn resolve_data_dir() -> PathBuf {
    if let Some(dir) = nsh_core::data_dir() {
        return dir;
    }
    if let Some(dir) = std::env::var_os("MYCLIP_DATA_DIR") {
        return PathBuf::from(dir);
    }
    std::env::temp_dir().join("myclip")
}

/// Returns the process-wide [`StoreEngine`], initializing it lazily on first access
/// and starting the background clipboard capture service.
pub fn global_store() -> Result<Arc<StoreEngine>, StoreError> {
    match GLOBAL_STORE.get_or_init(|| {
        let data_dir = resolve_data_dir();
        StoreEngine::open(data_dir.clone())
            .map(|engine| {
                log::info!("store opened at {}", data_dir.display());
                Arc::new(engine)
            })
            .map_err(|err| {
                log::error!("failed to open store at {}: {err}", data_dir.display());
                err.to_string()
            })
    }) {
        Ok(engine) => {
            crate::capture::ensure_global_capture(Arc::clone(engine));
            Ok(Arc::clone(engine))
        }
        Err(msg) => Err(StoreError::InvalidData(msg.clone())),
    }
}

/// Native SQLite clipboard history store exported to TypeScript as `Store`.
#[module]
pub struct Store;

#[module]
impl Store {
    /// Queries clipboard history with optional search, filter, and pagination.
    pub async fn list(query: ClipListQuery) -> Result<ClipListResult, JsError> {
        let store = global_store()?;
        store.list(query).await.map_err(JsError::from)
    }

    /// Loads detailed preview content, stats, and resolved source-app metadata for a clip.
    pub async fn get_preview(id: i64) -> Result<Option<ClipPreview>, JsError> {
        let store = global_store()?;
        store.get_preview(id).await.map_err(JsError::from)
    }

    /// Removes a single clip by id, cascading formats, file references, and FTS entries.
    pub async fn remove(id: i64) -> Result<(), JsError> {
        let store = global_store()?;
        store.remove(id).await.map_err(JsError::from)
    }

    /// Pins or unpins a clip by id.
    pub async fn set_pinned(id: i64, pinned: bool) -> Result<(), JsError> {
        let store = global_store()?;
        store.set_pinned(id, pinned).await.map_err(JsError::from)
    }

    /// Clears clipboard history according to `opts`.
    pub async fn clear(opts: ClearOptions) -> Result<(), JsError> {
        let store = global_store()?;
        store.clear(opts).await.map_err(JsError::from)
    }

    /// Runs an on-demand cleanup against the current storage limits, optionally including pinned clips.
    pub async fn prune(opts: PruneOptions) -> Result<PruneResult, JsError> {
        let store = global_store()?;
        store
            .prune_with_options(opts, None)
            .await
            .map_err(JsError::from)
    }

    /// Updates automatic retention and size limits and immediately applies them.
    pub async fn set_limits(opts: StoreLimits) -> Result<(), JsError> {
        let store = global_store()?;
        store.set_limits(opts).await.map_err(JsError::from)
    }

    /// Updates clipboard capture preferences (`saveImages`, `saveFiles`, `autoDeduplicate`).
    pub fn set_capture_options(opts: CaptureOptions) -> Result<(), JsError> {
        let store = global_store()?;
        store.set_capture_options(opts);
        Ok(())
    }

    /// Pauses or resumes recording new clipboard captures.
    pub fn set_paused(paused: bool) -> Result<(), JsError> {
        let store = global_store()?;
        store.set_paused(paused);
        Ok(())
    }

    /// Defers automatic retention cleanup while the picker window is open, flushing any pending cleanup when resumed.
    pub fn set_cleanup_deferred(deferred: bool) -> Result<(), JsError> {
        let store = global_store()?;
        store.set_cleanup_deferred(deferred);
        Ok(())
    }

    /// Returns total clip count and stored byte size.
    pub async fn usage() -> Result<StoreUsage, JsError> {
        let store = global_store()?;
        store.usage().await.map_err(JsError::from)
    }

    /// Subscribes to store events (`"change"`). Returns an unsubscribe callback.
    pub fn on(
        event: StoreEvent,
        #[args(change)] listener: Callback<StoreChangeEvent>,
        sys: System,
        cx: CallCx<'_>,
    ) -> Result<Stop, JsError> {
        let StoreEvent::Change = event;
        let store = global_store()?;
        let changes = sys.locals.get::<StoreChanges>();
        let id = changes.next.get();
        changes.next.set(id.wrapping_add(1));
        changes.listeners.borrow_mut().push((id, listener));
        if !changes.started.replace(true) {
            let rx = store.subscribe_changes();
            let (stop_tx, stop_rx) = oneshot::channel();
            *changes.stop_tx.borrow_mut() = Some(stop_tx);
            cx.start(deliver_changes(Rc::downgrade(&changes), rx, stop_rx));
        }
        let changes = Rc::downgrade(&changes);
        Ok(Stop::new(move || {
            if let Some(changes) = changes.upgrade() {
                changes.listeners.borrow_mut().retain(|(i, _)| *i != id);
                if changes.listeners.borrow().is_empty() {
                    changes.started.set(false);
                    if let Some(stop_tx) = changes.stop_tx.borrow_mut().take() {
                        let _ = stop_tx.send(());
                    }
                }
            }
        }))
    }
}

#[derive(Default)]
struct StoreChanges {
    listeners: RefCell<Vec<(u32, Callback<StoreChangeEvent>)>>,
    next: Cell<u32>,
    started: Cell<bool>,
    stop_tx: RefCell<Option<oneshot::Sender<()>>>,
}

impl Local for StoreChanges {
    fn close(&self) {
        self.listeners.borrow_mut().clear();
        self.started.set(false);
        if let Some(stop_tx) = self.stop_tx.borrow_mut().take() {
            let _ = stop_tx.send(());
        }
    }
}

async fn deliver_changes(
    changes: Weak<StoreChanges>,
    mut rx: broadcast::Receiver<StoreChangeEvent>,
    mut stop_rx: oneshot::Receiver<()>,
) {
    loop {
        tokio::select! {
            _ = &mut stop_rx => return,
            received = rx.recv() => match received {
                Ok(event) => {
                    let Some(changes) = changes.upgrade() else {
                        return;
                    };
                    if changes.listeners.borrow().is_empty() {
                        return;
                    }
                    for (_, listener) in &*changes.listeners.borrow() {
                        listener.post(event.clone());
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    let Some(changes) = changes.upgrade() else {
                        return;
                    };
                    if changes.listeners.borrow().is_empty() {
                        return;
                    }
                    let event = StoreChangeEvent {
                        reason: StoreChangeReason::Upsert,
                        clip_id: None,
                    };
                    for (_, listener) in &*changes.listeners.borrow() {
                        listener.post(event.clone());
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return,
            },
        }
    }
}
