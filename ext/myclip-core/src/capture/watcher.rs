//! Background clipboard watcher with 50 ms debounce coalescing.

use std::{
    sync::{Arc, mpsc},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use clipboard_rs::{ClipboardHandler, ClipboardWatcher, ClipboardWatcherContext, WatcherShutdown};

use crate::store::db::StoreEngine;

use super::processor::{ClipboardSource, SystemClipboard, capture_once};

/// Debounce window to coalesce rapid consecutive clipboard updates.
pub const DEBOUNCE_DURATION: Duration = Duration::from_millis(50);

/// Maximum total wait when clipboard events arrive continuously without pause.
const MAX_DEBOUNCE_WAIT: Duration = Duration::from_millis(250);

/// Polling interval used on macOS (`NSPasteboard.changeCount`).
#[cfg(target_os = "macos")]
const MACOS_POLL_INTERVAL: Duration = Duration::from_millis(150);

/// Debounced capture worker that coalesces burst notifications before reading
/// from a [`ClipboardSource`] and persisting into [`StoreEngine`].
pub struct DebouncedCapturer {
    trigger_tx: Option<mpsc::Sender<()>>,
    worker_thread: Option<JoinHandle<()>>,
}

impl DebouncedCapturer {
    /// Starts the debounced capture worker thread.
    pub fn start(
        store: Arc<StoreEngine>,
        source: Box<dyn ClipboardSource>,
        debounce: Duration,
    ) -> Result<Self, String> {
        let (trigger_tx, trigger_rx) = mpsc::channel::<()>();
        let worker_thread = thread::Builder::new()
            .name("myclip-capture-debounce".into())
            .spawn(move || run_debounce_loop(store, source, debounce, trigger_rx))
            .map_err(|err| format!("failed to spawn capture debounce thread: {err}"))?;

        Ok(Self {
            trigger_tx: Some(trigger_tx),
            worker_thread: Some(worker_thread),
        })
    }

    /// Returns a sender handle that notifies the debouncer of a clipboard change.
    pub fn trigger_sender(&self) -> Option<mpsc::Sender<()>> {
        self.trigger_tx.clone()
    }

    /// Signals a clipboard change event to the debouncer.
    pub fn notify_change(&self) {
        if let Some(tx) = &self.trigger_tx {
            let _ = tx.send(());
        }
    }

    /// Stops the debouncer thread and waits for it to exit.
    pub fn stop(&mut self) {
        self.trigger_tx.take();
        if let Some(handle) = self.worker_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for DebouncedCapturer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn run_debounce_loop(
    store: Arc<StoreEngine>,
    source: Box<dyn ClipboardSource>,
    debounce: Duration,
    rx: mpsc::Receiver<()>,
) {
    while rx.recv().is_ok() {
        let first_seen = Instant::now();
        let mut deadline = first_seen + debounce;
        let max_deadline = first_seen + MAX_DEBOUNCE_WAIT.max(debounce);

        loop {
            let now = Instant::now();
            if now >= deadline || now >= max_deadline {
                break;
            }
            let remaining = deadline.min(max_deadline).saturating_duration_since(now);
            match rx.recv_timeout(remaining) {
                Ok(()) => {
                    deadline = (Instant::now() + debounce).min(max_deadline);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => break,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        }

        if store.is_paused() {
            continue;
        }
        if let Err(err) = capture_once(source.as_ref(), &store) {
            log::warn!("clipboard capture failed: {err}");
        }
    }
}

struct WatcherHandler {
    store: Arc<StoreEngine>,
    trigger_tx: mpsc::Sender<()>,
}

impl ClipboardHandler for WatcherHandler {
    fn on_clipboard_change(&mut self) {
        if self.store.is_paused() {
            return;
        }
        let _ = self.trigger_tx.send(());
    }
}

/// Live OS clipboard capture service combining `clipboard-rs` watcher with 50 ms debouncing.
pub struct CaptureService {
    shutdown: Option<WatcherShutdown>,
    watcher_thread: Option<JoinHandle<()>>,
    debouncer: DebouncedCapturer,
}

impl CaptureService {
    /// Starts monitoring the system clipboard and persisting new clips into `store`.
    pub fn start(store: Arc<StoreEngine>) -> Result<Self, String> {
        Self::start_with_debounce(store, DEBOUNCE_DURATION)
    }

    /// Starts monitoring the system clipboard with a custom debounce interval.
    pub fn start_with_debounce(
        store: Arc<StoreEngine>,
        debounce: Duration,
    ) -> Result<Self, String> {
        let source = SystemClipboard::new()?;
        let debouncer = DebouncedCapturer::start(Arc::clone(&store), Box::new(source), debounce)?;
        let trigger_tx = debouncer
            .trigger_sender()
            .ok_or_else(|| "capture debouncer channel unavailable".to_owned())?;

        #[cfg(target_os = "macos")]
        let mut watcher = ClipboardWatcherContext::new_with_interval(MACOS_POLL_INTERVAL)
            .map_err(|err| format!("failed to initialize clipboard watcher: {err}"))?;
        #[cfg(not(target_os = "macos"))]
        let mut watcher = ClipboardWatcherContext::new()
            .map_err(|err| format!("failed to initialize clipboard watcher: {err}"))?;

        let shutdown = watcher.get_shutdown_channel();
        watcher.add_handler(WatcherHandler { store, trigger_tx });

        let watcher_thread = thread::Builder::new()
            .name("myclip-capture-watcher".into())
            .spawn(move || {
                watcher.start_watch();
            })
            .map_err(|err| format!("failed to spawn clipboard watcher thread: {err}"))?;

        Ok(Self {
            shutdown: Some(shutdown),
            watcher_thread: Some(watcher_thread),
            debouncer,
        })
    }

    /// Stops the clipboard watcher and debouncer threads cleanly.
    pub fn stop(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            shutdown.stop();
        }
        if let Some(handle) = self.watcher_thread.take() {
            let _ = handle.join();
        }
        self.debouncer.stop();
    }
}

impl Drop for CaptureService {
    fn drop(&mut self) {
        self.stop();
    }
}
