//! Clipboard capture service backed by `clipboard-rs` and `image`.
//!
//! Monitors OS clipboard changes with 50 ms debouncing, skips self-written and
//! concealed/password-manager entries, classifies content by priority
//! (`files > image > rich > text`), generates PNG thumbnails for images,
//! and deduplicates into [`crate::store::db::StoreEngine`].

pub mod processor;
pub mod watcher;

#[cfg(test)]
mod tests;

use std::sync::{Arc, OnceLock};

use crate::store::db::StoreEngine;

pub use self::{
    processor::{
        CaptureOutcome, ClipboardSource, SELF_WRITE_FORMAT, SKIP_FORMATS, SystemClipboard,
        THUMBNAIL_MAX_EDGE, WIN_CAN_INCLUDE_HISTORY_FORMAT, capture_once, normalize_file_path,
        should_skip_can_include_history, should_skip_formats,
    },
    watcher::{CaptureService, DEBOUNCE_DURATION, DebouncedCapturer},
};

static GLOBAL_CAPTURE: OnceLock<Option<CaptureService>> = OnceLock::new();

/// Ensures the process-wide clipboard capture watcher is started for `store`.
///
/// Fails soft if the host environment has no accessible clipboard service or if
/// `MYCLIP_DISABLE_CAPTURE=1` is set.
pub fn ensure_global_capture(store: Arc<StoreEngine>) {
    if std::env::var_os("MYCLIP_DISABLE_CAPTURE").is_some() {
        return;
    }
    let _ = GLOBAL_CAPTURE.get_or_init(|| match CaptureService::start(store) {
        Ok(service) => {
            log::info!("clipboard capture started");
            Some(service)
        }
        Err(err) => {
            log::error!("clipboard capture unavailable: {err}");
            None
        }
    });
}
