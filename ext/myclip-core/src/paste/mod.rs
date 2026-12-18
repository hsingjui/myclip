//! Paste-back service and `Paste` native module for TypeScript.
//!
//! Writes stored clipboard items back to the OS pasteboard with the self-write
//! marker ([`crate::capture::SELF_WRITE_FORMAT`]), validates missing/stale file
//! references, restores target application focus when requested (<= 300 ms),
//! synthesizes `Cmd+V` on macOS when Accessibility is granted, and degrades to
//! `"copiedOnly"` otherwise.

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(test)]
mod tests;

use std::{
    fmt,
    path::Path,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicI32, Ordering},
    },
    time::Duration,
};

use nsh_core::prelude::*;

use crate::store::{
    ClipKind, StoredClipFile, StoredClipFormat,
    db::{StoreEngine, StoreError},
    global_store,
};

/// Maximum wait time when polling for target application focus restoration.
pub const FOCUS_RESTORE_TIMEOUT: Duration = Duration::from_millis(300);

/// Last captured foreground application PID (0 = none).
static LAST_TARGET_PID: AtomicI32 = AtomicI32::new(0);

/// Records the target foreground application PID to restore focus to when
/// `Paste.paste(..., { restoreFocus: true })` is called.
pub fn set_target_pid(pid: Option<i32>) {
    LAST_TARGET_PID.store(pid.unwrap_or(0).max(0), Ordering::SeqCst);
}

/// Returns the last recorded target foreground application PID, if any.
pub fn last_target_pid() -> Option<i32> {
    let pid = LAST_TARGET_PID.load(Ordering::SeqCst);
    if pid > 0 { Some(pid) } else { None }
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

/// Global paste and copy behavior preferences configured via `Paste.setOptions`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PasteBehaviorOptions {
    /// Whether pasting or copying a clip bumps it to the top of history.
    pub move_to_top: bool,
    /// Whether leading and trailing whitespace is trimmed from pasted/copied text.
    pub trim_whitespace: bool,
    /// Whether common URL tracking query parameters (e.g. `utm_*`, `fbclid`, `spm`) are stripped.
    pub strip_tracking_params: bool,
}

impl Default for PasteBehaviorOptions {
    fn default() -> Self {
        Self {
            move_to_top: true,
            trim_whitespace: false,
            strip_tracking_params: true,
        }
    }
}

static PASTE_BEHAVIOR: OnceLock<Mutex<PasteBehaviorOptions>> = OnceLock::new();

fn paste_behavior_lock() -> &'static Mutex<PasteBehaviorOptions> {
    PASTE_BEHAVIOR.get_or_init(|| Mutex::new(PasteBehaviorOptions::default()))
}

/// Returns a snapshot of the currently active paste/copy behavior preferences.
pub fn current_paste_behavior() -> PasteBehaviorOptions {
    paste_behavior_lock()
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

/// Updates the process-wide paste/copy behavior preferences.
pub fn set_paste_behavior(opts: PasteBehaviorOptions) {
    if let Ok(mut guard) = paste_behavior_lock().lock() {
        *guard = opts;
    }
}

const TRACKING_PARAM_NAMES: &[&str] = &[
    "fbclid",
    "gclid",
    "dclid",
    "gbraid",
    "wbraid",
    "msclkid",
    "yclid",
    "mc_cid",
    "mc_eid",
    "igshid",
    "spm",
    "vd_source",
    "share_source",
    "share_medium",
    "share_plat",
    "share_session_id",
    "share_tag",
    "si",
];

fn is_tracking_param(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.starts_with("utm_") || TRACKING_PARAM_NAMES.contains(&lower.as_str())
}

fn is_url_trailing_punct(ch: char) -> bool {
    matches!(
        ch,
        ',' | '.' | ';' | ')' | ']' | '>' | '。' | '，' | '；' | '！' | '？' | '）' | '】'
    )
}

fn strip_tracking_params_from_url(token: &str) -> Option<String> {
    let is_http =
        token.len() >= 7 && token.is_char_boundary(7) && token[..7].eq_ignore_ascii_case("http://");
    let is_https = token.len() >= 8
        && token.is_char_boundary(8)
        && token[..8].eq_ignore_ascii_case("https://");
    if !is_http && !is_https {
        return None;
    }

    let trimmed = token.trim_end_matches(is_url_trailing_punct);
    let suffix = &token[trimmed.len()..];

    let (without_frag, frag) = match trimmed.split_once('#') {
        Some((head, tail)) => (head, Some(tail)),
        None => (trimmed, None),
    };
    let (base, query) = without_frag.split_once('?')?;
    if query.is_empty() {
        return None;
    }

    let mut kept = Vec::new();
    let mut removed_any = false;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let key = pair.split_once('=').map_or(pair, |(k, _)| k);
        if is_tracking_param(key) {
            removed_any = true;
        } else {
            kept.push(pair);
        }
    }

    if !removed_any {
        return None;
    }

    let mut out = String::with_capacity(token.len());
    out.push_str(base);
    if !kept.is_empty() {
        out.push('?');
        out.push_str(&kept.join("&"));
    }
    if let Some(f) = frag {
        out.push('#');
        out.push_str(f);
    }
    out.push_str(suffix);
    Some(out)
}

/// Removes common tracking query parameters from `http://` and `https://` URLs in `text`.
pub fn strip_tracking_params_in_text(text: &str) -> String {
    if !text.contains('?') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut changed = false;
    let mut cursor = 0;

    while cursor < text.len() {
        let rest = &text[cursor..];
        let ws_len = rest
            .find(|c: char| !c.is_whitespace())
            .unwrap_or(rest.len());
        if ws_len > 0 {
            out.push_str(&rest[..ws_len]);
            cursor += ws_len;
            continue;
        }
        let tok_len = rest.find(char::is_whitespace).unwrap_or(rest.len());
        let token = &rest[..tok_len];
        if let Some(cleaned) = strip_tracking_params_from_url(token) {
            out.push_str(&cleaned);
            changed = true;
        } else {
            out.push_str(token);
        }
        cursor += tok_len;
    }

    if changed { out } else { text.to_owned() }
}

/// Applies text formatting rules (`trim_whitespace`, `strip_tracking_params`) to a payload.
/// If a rich payload's plain text is modified, drops stale HTML/RTF so the target receives the cleaned text.
pub fn apply_text_transforms(
    payload: ClipboardWritePayload,
    trim_whitespace: bool,
    strip_tracking_params: bool,
) -> ClipboardWritePayload {
    if !trim_whitespace && !strip_tracking_params {
        return payload;
    }
    match payload {
        ClipboardWritePayload::RichOrText { plain, html, rtf } => {
            let Some(original) = plain else {
                return ClipboardWritePayload::RichOrText { plain, html, rtf };
            };
            let mut next = original.clone();
            if trim_whitespace {
                next = next.trim().to_owned();
            }
            if strip_tracking_params {
                next = strip_tracking_params_in_text(&next);
            }
            if next != original {
                ClipboardWritePayload::RichOrText {
                    plain: Some(next),
                    html: None,
                    rtf: None,
                }
            } else {
                ClipboardWritePayload::RichOrText {
                    plain: Some(original),
                    html,
                    rtf,
                }
            }
        }
        other => other,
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

/// Existence status of a single file or folder entry in a `files` clip.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct FileEntryStatus {
    /// Full filesystem path.
    pub path: String,
    /// Display file or folder name.
    pub name: String,
    /// Whether the entry was recorded as a directory.
    pub is_dir: bool,
    /// Whether the path currently exists on disk.
    pub exists: bool,
}

/// Stale-file validation summary for a `files` clip returned by `Paste.checkFiles`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ClipFileStatus {
    /// Clip id inspected.
    pub clip_id: i64,
    /// Total number of file references stored for this clip.
    pub total: u32,
    /// Number of referenced paths that currently exist on disk.
    pub existing: u32,
    /// Number of referenced paths that are currently missing.
    pub missing: u32,
    /// `true` when every referenced path is missing (paste should be disabled).
    pub all_missing: bool,
    /// Per-file existence details in original order.
    pub files: Vec<FileEntryStatus>,
}

/// Normalized clipboard write payload prepared from a stored clip.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipboardWritePayload {
    /// Plain text and/or rich formats (`text/plain`, `text/html`, `text/rtf`).
    RichOrText {
        /// Plain text representation (`NSPasteboardTypeString`).
        plain: Option<String>,
        /// HTML representation (`NSPasteboardTypeHTML`).
        html: Option<String>,
        /// RTF representation (`NSPasteboardTypeRTF`).
        rtf: Option<String>,
    },
    /// Raw PNG image bytes (`NSPasteboardTypePNG`).
    ImagePng(Vec<u8>),
    /// Existing filesystem paths written as file URLs (`NSPasteboardTypeFileURL`).
    Files(Vec<String>),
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

    /// Synthesizes the platform paste shortcut (`Cmd+V` on macOS).
    fn send_paste_shortcut(&self) -> Result<(), PasteError>;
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

    fn send_paste_shortcut(&self) -> Result<(), PasteError> {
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

/// Builds the clipboard write payload for a stored clip.
///
/// `exists_fn` is injectable so unit tests can verify stale/missing file handling
/// deterministically without relying on host filesystem state.
pub fn prepare_payload<F>(
    kind: ClipKind,
    preview: &str,
    formats: &[StoredClipFormat],
    files: &[StoredClipFile],
    plain: bool,
    mut exists_fn: F,
) -> Result<ClipboardWritePayload, PasteError>
where
    F: FnMut(&Path) -> bool,
{
    match kind {
        ClipKind::Text => {
            let text =
                find_utf8_format(formats, "text/plain").unwrap_or_else(|| preview.to_owned());
            Ok(ClipboardWritePayload::RichOrText {
                plain: Some(text),
                html: None,
                rtf: None,
            })
        }
        ClipKind::Rich => {
            let plain_text = find_utf8_format(formats, "text/plain");
            let html = find_utf8_format(formats, "text/html");
            let rtf = find_utf8_format(formats, "text/rtf");

            if plain {
                let text = plain_text
                    .or_else(|| {
                        html.as_deref()
                            .map(strip_html_tags)
                            .filter(|s| !s.is_empty())
                    })
                    .unwrap_or_else(|| preview.to_owned());
                return Ok(ClipboardWritePayload::RichOrText {
                    plain: Some(text),
                    html: None,
                    rtf: None,
                });
            }

            if plain_text.is_none() && html.is_none() && rtf.is_none() {
                return Ok(ClipboardWritePayload::RichOrText {
                    plain: Some(preview.to_owned()),
                    html: None,
                    rtf: None,
                });
            }

            Ok(ClipboardWritePayload::RichOrText {
                plain: plain_text,
                html,
                rtf,
            })
        }
        ClipKind::Image => {
            if plain && let Some(text) = find_utf8_format(formats, "text/plain") {
                return Ok(ClipboardWritePayload::RichOrText {
                    plain: Some(text),
                    html: None,
                    rtf: None,
                });
            }
            let png = formats
                .iter()
                .find(|f| f.format == "image/png")
                .map(|f| f.data.clone())
                .filter(|data| !data.is_empty())
                .ok_or(PasteError::EmptyPayload)?;
            Ok(ClipboardWritePayload::ImagePng(png))
        }
        ClipKind::Files => {
            let existing: Vec<String> = files
                .iter()
                .filter(|file| exists_fn(Path::new(&file.path)))
                .map(|file| file.path.clone())
                .collect();

            if existing.is_empty() {
                return Err(PasteError::AllFilesMissing);
            }

            if plain {
                Ok(ClipboardWritePayload::RichOrText {
                    plain: Some(existing.join("\n")),
                    html: None,
                    rtf: None,
                })
            } else {
                Ok(ClipboardWritePayload::Files(existing))
            }
        }
    }
}

/// Validates which files in `files` still exist on disk.
pub fn evaluate_clip_files<F>(
    clip_id: i64,
    files: &[StoredClipFile],
    mut exists_fn: F,
) -> ClipFileStatus
where
    F: FnMut(&Path) -> bool,
{
    let mut entries = Vec::with_capacity(files.len());
    let mut existing = 0u32;
    for file in files {
        let exists = exists_fn(Path::new(&file.path));
        if exists {
            existing += 1;
        }
        entries.push(FileEntryStatus {
            path: file.path.clone(),
            name: file.name.clone(),
            is_dir: file.is_dir,
            exists,
        });
    }
    let total = entries.len() as u32;
    let missing = total.saturating_sub(existing);
    ClipFileStatus {
        clip_id,
        total,
        existing,
        missing,
        all_missing: total == 0 || existing == 0,
        files: entries,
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
    let payload = load_payload_for_clip(store, id, opts.plain.unwrap_or(false)).await?;
    backend.write_payload(&payload)?;

    if backend.accessibility_status() == AccessibilityStatus::Denied {
        store.touch_used(id, None).await?;
        return Ok(PasteOutcome::CopiedOnly);
    }

    if opts.restore_focus.unwrap_or(false) {
        let _ = backend.restore_focus(last_target_pid(), FOCUS_RESTORE_TIMEOUT)?;
    }

    if backend.send_paste_shortcut().is_err() {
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

fn find_utf8_format(formats: &[StoredClipFormat], mime: &str) -> Option<String> {
    formats
        .iter()
        .find(|f| f.format == mime)
        .map(|f| String::from_utf8_lossy(&f.data).into_owned())
}

fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => {
                in_tag = true;
                out.push(' ');
            }
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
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
    pub async fn paste(id: i64, opts: Option<PasteOptions>) -> Result<PasteOutcome, JsError> {
        let store = global_store()?;
        let opts = opts.unwrap_or_default();
        let behavior = current_paste_behavior();
        let payload = apply_text_transforms(
            load_payload_for_clip(&store, id, opts.plain.unwrap_or(false)).await?,
            behavior.trim_whitespace,
            behavior.strip_tracking_params,
        );
        let restore_focus = opts.restore_focus.unwrap_or(false);
        let target_pid = last_target_pid();

        let outcome = tokio::task::spawn_blocking(move || -> Result<PasteOutcome, PasteError> {
            let backend = default_backend();
            backend.write_payload(&payload)?;

            if backend.accessibility_status() == AccessibilityStatus::Denied {
                return Ok(PasteOutcome::CopiedOnly);
            }

            if restore_focus {
                let _ = backend.restore_focus(target_pid, FOCUS_RESTORE_TIMEOUT)?;
            }

            match backend.send_paste_shortcut() {
                Ok(()) => Ok(PasteOutcome::Pasted),
                Err(err) => {
                    log::warn!("paste shortcut failed, clip left on clipboard: {err}");
                    Ok(PasteOutcome::CopiedOnly)
                }
            }
        })
        .await
        .map_err(|err| PasteError::Platform(format!("paste worker panicked: {err}")))??;

        if behavior.move_to_top {
            store.touch_used_async(id);
        }
        Ok(outcome)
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

        tokio::task::spawn_blocking(move || default_backend().write_payload(&payload))
            .await
            .map_err(|err| PasteError::Platform(format!("copy worker panicked: {err}")))??;

        if behavior.move_to_top {
            store.touch_used_async(id);
        }
        Ok(())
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
