//! Paste-back service and `Paste` native module for TypeScript.
//!
//! Writes stored clipboard items back to the OS pasteboard with the self-write
//! marker ([`crate::capture::SELF_WRITE_FORMAT`]), validates missing/stale file
//! references, restores target application focus when requested (<= 300 ms),
//! synthesizes `Cmd+V` on macOS when Accessibility is granted, and degrades to
//! `"copiedOnly"` otherwise.

#[cfg(target_os = "macos")]
pub mod macos;

pub mod payload;
pub mod transform;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(test)]
mod tests;

use std::{fmt, sync::Mutex, time::Duration};

use nsh_core::prelude::*;

use crate::store::{
    ClipKind,
    db::{StoreEngine, StoreError},
    global_store,
};

pub use payload::{
    ClipFileStatus, ClipboardWritePayload, FileEntryStatus, evaluate_clip_files, prepare_payload,
};
pub use transform::{
    PasteBehaviorOptions, apply_text_transforms, current_paste_behavior, set_paste_behavior,
    strip_tracking_params_in_text,
};

/// Maximum wait time when polling for target application focus restoration.
pub const FOCUS_RESTORE_TIMEOUT: Duration = Duration::from_millis(300);

/// Foreground app and, on macOS, the focused element captured with it.
#[derive(Default)]
pub struct PasteTarget {
    pub(crate) pid: Option<i32>,
    #[cfg(target_os = "macos")]
    pub(crate) focused_element: Option<crate::platform::FocusedElement>,
}

static LAST_TARGET: Mutex<Option<PasteTarget>> = Mutex::new(None);

pub(crate) fn set_paste_target(target: Option<PasteTarget>) {
    if let Ok(mut last_target) = LAST_TARGET.lock() {
        *last_target = target;
    }
}

/// Records the target foreground application PID.
pub fn set_target_pid(pid: Option<i32>) {
    set_paste_target(pid.filter(|&pid| pid > 0).map(|pid| PasteTarget {
        pid: Some(pid),
        #[cfg(target_os = "macos")]
        focused_element: None,
    }));
}

/// Returns the last recorded target foreground application PID, if any.
pub fn last_target_pid() -> Option<i32> {
    LAST_TARGET
        .lock()
        .ok()
        .and_then(|target| target.as_ref()?.pid)
}

fn take_paste_target() -> PasteTarget {
    let Ok(mut target) = LAST_TARGET.lock() else {
        return PasteTarget::default();
    };
    let Some(target) = target.as_mut() else {
        return PasteTarget::default();
    };
    PasteTarget {
        pid: target.pid,
        #[cfg(target_os = "macos")]
        focused_element: target.focused_element.take(),
    }
}

/// Errors returned by paste and copy operations.
#[derive(Debug)]
pub enum PasteError {
    /// Underlying SQLite/blob storage error.
    Store(StoreError),
    /// Requested clip id does not exist in the store.
    ClipNotFound(i64),
    /// Clip has no writable payload formats.
    EmptyPayload,
    /// All file/folder paths referenced by a `files` clip no longer exist on disk.
    AllFilesMissing,
    /// OS pasteboard or input synthesis failure.
    Platform(String),
}

impl fmt::Display for PasteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Store(err) => write!(f, "store error: {err}"),
            Self::ClipNotFound(id) => write!(f, "clip {id} not found"),
            Self::EmptyPayload => write!(f, "clip has no writable content"),
            Self::AllFilesMissing => write!(f, "all files in clip are missing"),
            Self::Platform(msg) => write!(f, "platform paste error: {msg}"),
        }
    }
}

impl std::error::Error for PasteError {}

impl From<StoreError> for PasteError {
    fn from(value: StoreError) -> Self {
        Self::Store(value)
    }
}

impl From<PasteError> for JsError {
    fn from(value: PasteError) -> Self {
        JsError::Error(value.to_string())
    }
}

/// Options accepted by `Paste.paste`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct PasteOptions {
    /// When `true`, pastes as plain text (or newline-joined existing paths for `files`).
    pub plain: Option<bool>,
    /// When `true`, restores focus to the previously captured target app (up to 300 ms)
    /// before synthesizing the paste shortcut.
    pub restore_focus: Option<bool>,
}

/// Options accepted by `Paste.copy`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct CopyOptions {
    /// When `true`, copies as plain text (or newline-joined existing paths for `files`).
    pub plain: Option<bool>,
}

/// Result returned by `Paste.paste`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, PropEnum)]
pub enum PasteOutcome {
    /// Content was written to the clipboard and `Cmd+V` was synthesized.
    #[default]
    Pasted,
    /// Content was written to the clipboard, but key synthesis was skipped
    /// (e.g. macOS Accessibility permission not granted).
    CopiedOnly,
}

/// macOS Accessibility permission state returned by `Paste.accessibility`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, PropEnum)]
pub enum AccessibilityStatus {
    /// Accessibility permission is granted and key synthesis is available.
    Granted,
    /// Accessibility permission is not granted; paste degrades to `copiedOnly`.
    Denied,
    /// Current platform does not require Accessibility permission.
    #[default]
    NotNeeded,
}

/// Platform abstraction for clipboard write-back, Accessibility check,
/// focus restoration, and paste-shortcut synthesis.
pub trait PasteBackend: Send + Sync {
    /// Writes `payload` together with `SELF_WRITE_FORMAT` onto the system clipboard.
    fn write_payload(&self, payload: &ClipboardWritePayload) -> Result<(), PasteError>;

    /// Reports whether Accessibility permission allows synthesizing paste shortcuts.
    fn accessibility_status(&self) -> AccessibilityStatus;

    /// Restores foreground focus to `target_pid` (or last recorded target), polling up to `timeout`.
    fn restore_focus(&self, target_pid: Option<i32>, timeout: Duration)
    -> Result<bool, PasteError>;

    /// Synthesizes the platform paste shortcut for the captured target.
    fn send_paste_shortcut(&self, target: PasteTarget) -> Result<(), PasteError>;
}

/// Fallback backend for platforms where native paste synthesis is not yet implemented.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
#[derive(Debug, Default, Clone, Copy)]
struct FallbackPasteBackend;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
impl PasteBackend for FallbackPasteBackend {
    fn write_payload(&self, payload: &ClipboardWritePayload) -> Result<(), PasteError> {
        use clipboard_rs::{
            Clipboard, ClipboardContent, ClipboardContext, RustImageData, common::RustImage,
        };

        use crate::capture::SELF_WRITE_FORMAT;

        let ctx = ClipboardContext::new().map_err(|err| PasteError::Platform(err.to_string()))?;
        let mut contents = Vec::new();
        match payload {
            ClipboardWritePayload::RichOrText { plain, html, rtf } => {
                if let Some(text) = plain {
                    contents.push(ClipboardContent::Text(text.clone()));
                }
                if let Some(html_src) = html {
                    contents.push(ClipboardContent::Html(html_src.clone()));
                }
                if let Some(rtf_src) = rtf {
                    contents.push(ClipboardContent::Rtf(rtf_src.clone()));
                }
            }
            ClipboardWritePayload::ImagePng(png_bytes) => {
                let image = RustImageData::from_bytes(png_bytes)
                    .map_err(|err| PasteError::Platform(err.to_string()))?;
                contents.push(ClipboardContent::Image(image));
            }
            ClipboardWritePayload::Files(paths) => {
                contents.push(ClipboardContent::Files(paths.clone()));
            }
        }
        if contents.is_empty() {
            return Err(PasteError::EmptyPayload);
        }
        contents.push(ClipboardContent::Other(
            SELF_WRITE_FORMAT.to_owned(),
            b"1".to_vec(),
        ));
        ctx.set(contents)
            .map_err(|err| PasteError::Platform(err.to_string()))
    }

    fn accessibility_status(&self) -> AccessibilityStatus {
        AccessibilityStatus::NotNeeded
    }

    fn restore_focus(
        &self,
        _target_pid: Option<i32>,
        _timeout: Duration,
    ) -> Result<bool, PasteError> {
        Ok(false)
    }

    fn send_paste_shortcut(&self, _target: PasteTarget) -> Result<(), PasteError> {
        Err(PasteError::Platform(
            "auto-paste shortcut synthesis is not implemented on this platform".into(),
        ))
    }
}

fn default_backend() -> &'static dyn PasteBackend {
    #[cfg(target_os = "macos")]
    {
        static BACKEND: macos::MacosPasteBackend = macos::MacosPasteBackend;
        &BACKEND
    }
    #[cfg(target_os = "windows")]
    {
        static BACKEND: windows::WindowsPasteBackend = windows::WindowsPasteBackend;
        &BACKEND
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        static BACKEND: FallbackPasteBackend = FallbackPasteBackend;
        &BACKEND
    }
}

/// Core copy execution shared by `Paste.copy` and tests.
pub async fn execute_copy(
    store: &StoreEngine,
    backend: &dyn PasteBackend,
    id: i64,
    opts: CopyOptions,
) -> Result<(), PasteError> {
    let payload = load_payload_for_clip(store, id, opts.plain.unwrap_or(false)).await?;
    backend.write_payload(&payload)?;
    Ok(())
}

/// Core paste execution shared by `Paste.paste` and tests.
pub async fn execute_paste(
    store: &StoreEngine,
    backend: &dyn PasteBackend,
    id: i64,
    opts: PasteOptions,
) -> Result<PasteOutcome, PasteError> {
    let target = take_paste_target();
    let payload = load_payload_for_clip(store, id, opts.plain.unwrap_or(false)).await?;
    backend.write_payload(&payload)?;

    if backend.accessibility_status() == AccessibilityStatus::Denied {
        store.touch_used(id, None).await?;
        return Ok(PasteOutcome::CopiedOnly);
    }

    if opts.restore_focus.unwrap_or(false) {
        let _ = backend.restore_focus(target.pid, FOCUS_RESTORE_TIMEOUT)?;
    }

    if backend.send_paste_shortcut(target).is_err() {
        store.touch_used(id, None).await?;
        return Ok(PasteOutcome::CopiedOnly);
    }

    store.touch_used(id, None).await?;
    Ok(PasteOutcome::Pasted)
}

/// Inspects file existence on disk for each requested clip id.
pub async fn check_files_for_ids(
    store: &StoreEngine,
    ids: Vec<i64>,
) -> Result<Vec<ClipFileStatus>, PasteError> {
    let mut results = Vec::with_capacity(ids.len());
    for id in ids {
        let files = store.get_files(id).await?;
        let status = evaluate_clip_files(id, &files, |path| path.exists());
        results.push(status);
    }
    Ok(results)
}

async fn load_payload_for_clip(
    store: &StoreEngine,
    id: i64,
    plain: bool,
) -> Result<ClipboardWritePayload, PasteError> {
    let (clip, formats, files) = store
        .get_payload_data(id)
        .await?
        .ok_or(PasteError::ClipNotFound(id))?;
    if clip.kind != ClipKind::Files && formats.is_empty() {
        return Err(PasteError::EmptyPayload);
    }

    prepare_payload(clip.kind, &clip.preview, &formats, &files, plain, |path| {
        path.exists()
    })
}

async fn dispatch_paste_payload(
    payload: ClipboardWritePayload,
    restore_focus: bool,
    target: PasteTarget,
) -> Result<PasteOutcome, PasteError> {
    tokio::task::spawn_blocking(move || -> Result<PasteOutcome, PasteError> {
        let backend = default_backend();
        backend.write_payload(&payload)?;

        if backend.accessibility_status() == AccessibilityStatus::Denied {
            return Ok(PasteOutcome::CopiedOnly);
        }

        if restore_focus {
            let _ = backend.restore_focus(target.pid, FOCUS_RESTORE_TIMEOUT)?;
        }

        match backend.send_paste_shortcut(target) {
            Ok(()) => Ok(PasteOutcome::Pasted),
            Err(err) => {
                log::warn!("paste shortcut failed, clip left on clipboard: {err}");
                Ok(PasteOutcome::CopiedOnly)
            }
        }
    })
    .await
    .map_err(|err| PasteError::Platform(format!("paste worker panicked: {err}")))?
}

async fn dispatch_copy_payload(payload: ClipboardWritePayload) -> Result<(), PasteError> {
    tokio::task::spawn_blocking(move || default_backend().write_payload(&payload))
        .await
        .map_err(|err| PasteError::Platform(format!("copy worker panicked: {err}")))?
}

/// Native clipboard paste-back module exported to TypeScript as `Paste`.
#[module]
pub struct Paste;

#[module]
impl Paste {
    /// Updates paste and copy behavior preferences (`moveToTop`, `trimWhitespace`, `stripTrackingParams`).
    pub fn set_options(opts: PasteBehaviorOptions) {
        set_paste_behavior(opts);
    }

    /// Writes the clip's formats back to the system clipboard with the self-write
    /// marker and synthesizes `Cmd+V` (degrading to `"copiedOnly"` if Accessibility
    /// is not granted).
    pub fn paste(id: i64, opts: Option<PasteOptions>) -> Later<PasteOutcome> {
        // Bind the target in the JS call, before the task can outlive this picker session.
        let target = take_paste_target();
        Later::new(async move {
            let store = global_store().map_err(JsError::from)?;
            let opts = opts.unwrap_or_default();
            let behavior = current_paste_behavior();
            let payload = apply_text_transforms(
                load_payload_for_clip(&store, id, opts.plain.unwrap_or(false))
                    .await
                    .map_err(JsError::from)?,
                behavior.trim_whitespace,
                behavior.strip_tracking_params,
            );
            let outcome =
                dispatch_paste_payload(payload, opts.restore_focus.unwrap_or(false), target)
                    .await
                    .map_err(JsError::from)?;

            if behavior.move_to_top {
                store.touch_used_async(id);
            }
            Ok::<_, JsError>(outcome)
        })
    }

    /// Writes the clip's formats to the system clipboard with the self-write marker
    /// without synthesizing a paste shortcut (`mod+C`).
    pub async fn copy(id: i64, opts: Option<CopyOptions>) -> Result<(), JsError> {
        let store = global_store()?;
        let opts = opts.unwrap_or_default();
        let behavior = current_paste_behavior();
        let payload = apply_text_transforms(
            load_payload_for_clip(&store, id, opts.plain.unwrap_or(false)).await?,
            behavior.trim_whitespace,
            behavior.strip_tracking_params,
        );

        dispatch_copy_payload(payload)
            .await
            .map_err(JsError::from)?;

        if behavior.move_to_top {
            store.touch_used_async(id);
        }
        Ok(())
    }

    /// Writes plain text directly to the system clipboard with the self-write marker
    /// and synthesizes the platform paste shortcut (degrading to `"copiedOnly"` when
    /// Accessibility is not granted).
    pub fn paste_text(text: String, opts: Option<PasteOptions>) -> Later<PasteOutcome> {
        let target = take_paste_target();
        Later::new(async move {
            let payload = ClipboardWritePayload::RichOrText {
                plain: Some(text),
                html: None,
                rtf: None,
            };
            let restore_focus = opts.and_then(|o| o.restore_focus).unwrap_or(false);
            dispatch_paste_payload(payload, restore_focus, target)
                .await
                .map_err(JsError::from)
        })
    }

    /// Writes plain text directly to the system clipboard with the self-write marker
    /// without synthesizing a paste shortcut.
    pub async fn copy_text(text: String) -> Result<(), JsError> {
        let payload = ClipboardWritePayload::RichOrText {
            plain: Some(text),
            html: None,
            rtf: None,
        };
        dispatch_copy_payload(payload).await.map_err(JsError::from)
    }

    /// Checks on-disk existence for the referenced paths of one or more `files` clips
    /// so the UI can grey out stale entries and disable paste when all files are missing.
    pub async fn check_files(ids: Vec<i64>) -> Result<Vec<ClipFileStatus>, JsError> {
        let store = global_store()?;
        check_files_for_ids(&store, ids)
            .await
            .map_err(JsError::from)
    }

    /// Restores foreground focus to the previously captured target window (up to 300 ms).
    ///
    /// On Windows, call this BEFORE `picker.hide()` while MyClip still holds foreground
    /// privileges so `SetForegroundWindow` is not blocked by the foreground lock.
    pub fn restore_target_focus() -> Result<bool, JsError> {
        default_backend()
            .restore_focus(last_target_pid(), FOCUS_RESTORE_TIMEOUT)
            .map_err(JsError::from)
    }

    /// Returns the current macOS Accessibility permission status (`"granted" | "denied" | "notNeeded"`).
    pub fn accessibility() -> AccessibilityStatus {
        default_backend().accessibility_status()
    }

    /// Opens the macOS System Settings Privacy & Security -> Accessibility pane.
    /// No-op on non-macOS platforms.
    pub fn open_accessibility_settings() -> Result<(), JsError> {
        #[cfg(target_os = "macos")]
        {
            macos::open_accessibility_settings().map_err(JsError::from)
        }
        #[cfg(not(target_os = "macos"))]
        {
            Ok(())
        }
    }

    /// Returns the on-screen bounds of the main macOS System Settings window in NSH screen
    /// coordinates so the compact Accessibility guide can dock beside it. Returns `None` when
    /// System Settings is not open or on non-macOS platforms.
    pub fn system_settings_bounds() -> Option<crate::platform::ScreenRect> {
        #[cfg(target_os = "macos")]
        {
            macos::system_settings_window_bounds()
        }
        #[cfg(not(target_os = "macos"))]
        {
            None
        }
    }

    /// Initiates a native macOS `NSDraggingSource` file-URL drag of `MyClip.app`
    /// from the current window so the user can drop it directly into System Settings
    /// -> Privacy & Security -> Accessibility. Always dispatches onto the main queue
    /// because NSH JS `onPressDown` callbacks run on a background thread.
    /// No-op on non-macOS platforms.
    pub fn begin_app_icon_drag() {
        #[cfg(target_os = "macos")]
        {
            macos::begin_app_icon_drag();
        }
    }

    /// Captures the frontmost application, mouse cursor position, and (when `need_caret`
    /// is not `false`) focused text caret rectangle in NSH screen coordinates before showing
    /// the picker window.
    pub fn capture_target(need_caret: Option<bool>) -> crate::platform::CaptureTarget {
        crate::platform::capture_target_with_options(need_caret.unwrap_or(true))
    }
}
