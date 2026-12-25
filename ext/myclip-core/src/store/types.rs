//! Store data types, JS bindings, and content hashing / text normalization helpers.

use nsh_core::prelude::*;
use pinyin::ToPinyin;
use sha2::{Digest, Sha256};

use super::schema::{MAX_PREVIEW_CHARS, MAX_SEARCH_TEXT_BYTES};

/// Clipboard item category matching `docs/technical-design.md`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, PropEnum)]
pub enum ClipKind {
    /// Plain text clip.
    #[default]
    Text,
    /// Rich text clip (HTML and/or RTF alongside plain text).
    Rich,
    /// Image clip (PNG).
    Image,
    /// Copied file or folder path references.
    Files,
}

impl ClipKind {
    /// Returns the canonical database string representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Rich => "rich",
            Self::Image => "image",
            Self::Files => "files",
        }
    }

    /// Parses the database string representation.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "text" => Some(Self::Text),
            "rich" => Some(Self::Rich),
            "image" => Some(Self::Image),
            "files" => Some(Self::Files),
            _ => None,
        }
    }
}

/// Filter accepted by `Store.list`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum ClipFilter {
    /// Pinned (favorited) clips only.
    Pinned,
    /// Plain text clips only.
    Text,
    /// Rich text clips only.
    Rich,
    /// Image clips only.
    Image,
    /// File reference clips only.
    Files,
}

/// A clipboard history entry returned to TypeScript.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ClipItem {
    /// Database row identifier.
    pub id: i64,
    /// Clip category (`"text" | "rich" | "image" | "files"`).
    pub kind: ClipKind,
    /// Short preview string (~200 chars or file summary).
    pub preview: String,
    /// Total stored payload size in bytes.
    pub byte_size: i64,
    /// Source application identifier (bundle ID on macOS, exe name on Windows).
    pub source_app: Option<String>,
    /// Optional JSON metadata (image dimensions, thumbnail path, file count, etc.).
    pub meta: Option<String>,
    /// Creation timestamp in Unix epoch milliseconds.
    pub created_at: i64,
    /// Last copied or pasted timestamp in Unix epoch milliseconds (sort key).
    pub last_used_at: i64,
    /// Number of times this clip was pasted.
    pub use_count: i64,
    /// Whether this clip is pinned.
    pub pinned: bool,
    /// Pin timestamp in Unix epoch milliseconds, or `null` when unpinned.
    pub pinned_at: Option<i64>,
}

/// Query options for `Store.list`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct ClipListQuery {
    /// Optional search query; uses FTS5 trigram for >= 3 chars and `LIKE` for 1-2 chars.
    pub query: Option<String>,
    /// Optional category or `"pinned"` filter.
    pub filter: Option<ClipFilter>,
    /// Maximum number of items to return in this page.
    pub limit: u32,
    /// Number of matching rows to skip before returning items.
    pub offset: Option<u32>,
}

/// Paginated response from `Store.list`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct ClipListResult {
    /// Clips for the requested page, ordered by `last_used_at DESC, id DESC`.
    pub items: Vec<ClipItem>,
    /// Total number of matching clips across all pages.
    pub total: u64,
}

/// Options for `Store.clear`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ClearOptions {
    /// Optional lower bound (`last_used_at >= since`) in Unix epoch milliseconds; omit to clear all.
    pub since: Option<i64>,
    /// When `true`, pinned items are preserved.
    pub keep_pinned: bool,
}

/// Options for `Store.prune`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PruneOptions {
    /// When `true`, pinned items are preserved; when `false`, pinned items are also subject to limits.
    pub keep_pinned: bool,
}

/// Summary returned by `Store.prune`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct PruneResult {
    /// Number of clips removed by retention, count, size, or image-size limits.
    pub removed_clips: u64,
    /// Total `byte_size` of removed clips.
    pub freed_bytes: u64,
    /// Number of unreferenced blob/thumbnail files removed from disk.
    pub removed_orphans: u64,
}

/// Automatic retention and size limits configured via `Store.setLimits`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct StoreLimits {
    /// Retention period in days (`null` keeps items forever).
    pub max_age_days: Option<u32>,
    /// Maximum number of unpinned clips to keep (`0` = unlimited).
    pub max_count: u32,
    /// Maximum total bytes across unpinned clips (`0` = unlimited).
    pub max_bytes: u64,
    /// Maximum size in bytes for a single image clip (`0` = unlimited).
    pub max_image_bytes: u64,
}

impl Default for StoreLimits {
    fn default() -> Self {
        Self {
            max_age_days: Some(30),
            max_count: 1000,
            max_bytes: 1024 * 1024 * 1024,
            max_image_bytes: 20 * 1024 * 1024,
        }
    }
}

/// Clipboard capture preferences configured via `Store.setCaptureOptions`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct CaptureOptions {
    /// Whether image clips are captured and saved.
    pub save_images: bool,
    /// Whether file/folder clips are captured and saved.
    pub save_files: bool,
    /// Whether identical clips are merged by bumping the existing entry instead of inserting duplicates.
    pub auto_deduplicate: bool,
    /// Whether clips marked concealed, transient, or excluded from clipboard history are skipped.
    pub privacy_filter: bool,
}

impl Default for CaptureOptions {
    fn default() -> Self {
        Self {
            save_images: true,
            save_files: true,
            auto_deduplicate: true,
            privacy_filter: true,
        }
    }
}

/// File entry included in a clip preview payload.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PreviewFileEntry {
    /// Full filesystem path.
    pub path: String,
    /// Display file or folder name.
    pub name: String,
    /// Whether the entry was recorded as a directory.
    pub is_dir: bool,
    /// File size in bytes when recorded, or `null` for directories/unknown.
    pub size: Option<i64>,
    /// Whether the path currently exists on disk.
    pub exists: bool,
}

/// Detailed preview payload returned by `Store.getPreview`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ClipPreview {
    /// Database row identifier.
    pub id: i64,
    /// Clip category (`"text" | "rich" | "image" | "files"`).
    pub kind: ClipKind,
    /// Total stored payload size in bytes.
    pub byte_size: i64,
    /// Full (capped for display) plain text for `text`/`rich` clips, or `null`.
    pub text: Option<String>,
    /// Whether `text` was truncated for preview display.
    pub text_truncated: bool,
    /// Whether `text` comes from the normalized list summary instead of the stored body.
    pub summary_only: bool,
    /// Total line count of the full text content, or `null` for non-text clips.
    pub line_count: Option<u32>,
    /// Total character count of the full text content, or `null` for non-text clips.
    pub char_count: Option<u32>,
    /// Relative path under `data_dir` to the full image blob for `image` clips, or `null`.
    pub image_path: Option<String>,
    /// Image width in pixels for `image` clips, or `null`.
    pub image_width: Option<u32>,
    /// Image height in pixels for `image` clips, or `null`.
    pub image_height: Option<u32>,
    /// File entries for `files` clips (empty for other kinds).
    pub files: Vec<PreviewFileEntry>,
    /// Raw source application identifier, or `null`.
    pub source_app: Option<String>,
    /// Resolved human-readable source application display name, or `null`.
    pub source_app_name: Option<String>,
    /// Relative path under `data_dir` to the cached source app PNG icon, or `null`.
    pub source_app_icon_path: Option<String>,
}

/// Current storage usage summary returned by `Store.usage`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct StoreUsage {
    /// Total number of stored clips.
    pub count: u64,
    /// Sum of `byte_size` across all stored clips.
    pub bytes: u64,
}

/// Events supported by `Store.on`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, PropEnum)]
pub enum StoreEvent {
    /// Emitted whenever stored clips change (insert, dedup update, pin, remove, clear, prune).
    #[default]
    Change,
}

/// Reason why a `change` event was emitted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, PropEnum)]
pub enum StoreChangeReason {
    /// A clip was inserted or deduplicated to the top.
    #[default]
    Upsert,
    /// An existing clip's usage timestamp/count was updated without a new clipboard capture.
    Touch,
    /// A clip was removed.
    Remove,
    /// A clip's pinned state changed.
    Pin,
    /// Multiple clips were cleared manually.
    Clear,
    /// Automatic retention/quota pruning removed clips.
    Prune,
}

/// Payload delivered to `Store.on("change", listener)`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct StoreChangeEvent {
    /// What kind of mutation triggered the event.
    pub reason: StoreChangeReason,
    /// Affected clip id for single-item changes, or `null` for bulk changes.
    pub clip_id: Option<i64>,
}

/// A single format payload to store in `clip_formats` (used by capture/tests).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewClipFormat {
    /// MIME type such as `"text/plain"`, `"text/html"`, `"text/rtf"`, or `"image/png"`.
    pub format: String,
    /// Raw bytes for this format.
    pub data: Vec<u8>,
}

/// A file/folder reference to store in `clip_files` (used by capture/tests).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewClipFile {
    /// Full file system path.
    pub path: String,
    /// Display file or folder name.
    pub name: String,
    /// Whether the entry is a directory.
    pub is_dir: bool,
    /// File size in bytes (`None` for directories).
    pub size: Option<i64>,
    /// Modification time in Unix epoch milliseconds.
    pub mtime: Option<i64>,
}

/// Input payload for inserting or deduplicating a clip into `StoreEngine`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewClip {
    /// Clip category.
    pub kind: ClipKind,
    /// Deduplication hash (SHA-256 hex).
    pub hash: String,
    /// Preview string shown in the list.
    pub preview: String,
    /// Searchable text indexed by FTS5.
    pub search_text: String,
    /// Optional JSON metadata.
    pub meta: Option<String>,
    /// Optional source app identifier.
    pub source_app: Option<String>,
    /// Timestamp in Unix epoch milliseconds; if `None`, current system time is used.
    pub timestamp_ms: Option<i64>,
    /// Format payloads to store in `clip_formats`.
    pub formats: Vec<NewClipFormat>,
    /// File references to store in `clip_files` (for `ClipKind::Files`).
    pub files: Vec<NewClipFile>,
}

/// A stored format loaded back from `clip_formats` (and disk if stored as a blob).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredClipFormat {
    /// MIME type.
    pub format: String,
    /// Raw bytes (either inline or read from `blob_path`).
    pub data: Vec<u8>,
    /// Relative blob path when stored on disk, or `None` when inline.
    pub blob_path: Option<String>,
    /// Byte length.
    pub size: i64,
}

/// A stored file reference loaded from `clip_files`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredClipFile {
    /// Order index from the original copy operation.
    pub idx: i64,
    /// Full path.
    pub path: String,
    /// Display name.
    pub name: String,
    /// Whether the entry is a directory.
    pub is_dir: bool,
    /// File size in bytes (`None` for directories).
    pub size: Option<i64>,
    /// Modification time in Unix epoch milliseconds.
    pub mtime: Option<i64>,
}

/// Outcome of `StoreEngine::upsert_clip`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpsertOutcome {
    /// A new clip row was inserted with this id.
    Inserted(i64),
    /// An existing clip with the same hash was bumped to the top.
    Deduplicated(i64),
    /// The clip was skipped (e.g. recording paused or image exceeded `max_image_bytes`).
    Skipped,
}

/// Computes lowercase hex SHA-256 of raw bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex_encode(&digest)
}

/// Computes the deduplication hash for a plain text clip.
pub fn hash_text(plain: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"text\0");
    hasher.update(plain.as_bytes());
    hex_encode(&hasher.finalize())
}

/// Computes the deduplication hash for a rich text clip (plain text + HTML).
pub fn hash_rich(plain: &str, html: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"rich\0");
    hasher.update((plain.len() as u64).to_le_bytes());
    hasher.update(plain.as_bytes());
    hasher.update((html.len() as u64).to_le_bytes());
    hasher.update(html.as_bytes());
    hex_encode(&hasher.finalize())
}

/// Prefix of image clip hashes; the rest is the PNG's hex SHA-256, which also names its blob.
pub const IMAGE_HASH_PREFIX: &str = "img:";

/// Computes the deduplication hash for an image clip (PNG bytes).
pub fn hash_image(png_bytes: &[u8]) -> String {
    image_hash_from_sha(&sha256_hex(png_bytes))
}

/// Builds an image clip hash from the PNG's precomputed hex SHA-256.
pub fn image_hash_from_sha(content_sha: &str) -> String {
    format!("{IMAGE_HASH_PREFIX}{content_sha}")
}

/// Computes the deduplication hash for an ordered list of file paths.
pub fn hash_files<S: AsRef<str>>(paths: &[S]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"files\0");
    for path in paths {
        let bytes = path.as_ref().as_bytes();
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    }
    hex_encode(&hasher.finalize())
}

/// Builds a concise single-line preview string (~200 chars) for text/rich clips.
pub fn make_text_preview(text: &str) -> String {
    let mut out = String::with_capacity(MAX_PREVIEW_CHARS.min(text.len()));
    let mut char_count = 0usize;
    let mut pending_space = false;

    for ch in text.chars() {
        if ch.is_whitespace() {
            if char_count > 0 {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            if char_count >= MAX_PREVIEW_CHARS {
                break;
            }
            out.push(' ');
            char_count += 1;
            pending_space = false;
        }
        if char_count >= MAX_PREVIEW_CHARS {
            break;
        }
        out.push(ch);
        char_count += 1;
    }
    out
}

/// Builds a preview string for file clips: `"name"` or `"name 等 N 项"`.
pub fn make_files_preview(files: &[NewClipFile]) -> String {
    match files {
        [] => String::new(),
        [first] => first.name.clone(),
        [first, ..] => format!("{} 等 {} 项", first.name, files.len()),
    }
}

/// Truncates UTF-8 text to at most `max_bytes` bytes on a valid character boundary.
pub fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Normalizes and caps searchable text to `MAX_SEARCH_TEXT_BYTES`.
pub fn normalize_search_text(text: &str) -> String {
    truncate_utf8_bytes(text, MAX_SEARCH_TEXT_BYTES).to_owned()
}

/// Builds a lowercase `"<full>\n<initials>"` pinyin index for text containing Han characters.
/// Returns an empty string when no character has a pinyin mapping.
pub fn build_search_pinyin(text: &str) -> String {
    if text.is_ascii() {
        return String::new();
    }

    let half_cap = (MAX_SEARCH_TEXT_BYTES - 1) / 2;
    let mut full = String::new();
    let mut initials = String::new();
    let mut full_capped = false;
    let mut initials_capped = false;
    let mut found_han = false;

    for (byte_idx, ch) in text.char_indices() {
        if let Some(py) = ch.to_pinyin() {
            if !found_han {
                found_han = true;
                let est = (text.len().saturating_mul(2)).min(half_cap);
                full.reserve(est);
                initials.reserve(text.len().min(half_cap));
                for prefix_ch in text[..byte_idx].chars() {
                    let lower = prefix_ch.to_ascii_lowercase();
                    let ch_len = lower.len_utf8();
                    if !full_capped {
                        if full.len() + ch_len <= half_cap {
                            full.push(lower);
                        } else {
                            full_capped = true;
                        }
                    }
                    if !initials_capped {
                        if initials.len() + ch_len <= half_cap {
                            initials.push(lower);
                        } else {
                            initials_capped = true;
                        }
                    }
                    if full_capped && initials_capped {
                        break;
                    }
                }
            }
            let plain = py.plain();
            if !full_capped {
                if full.len() + plain.len() <= half_cap {
                    full.push_str(plain);
                } else {
                    full_capped = true;
                }
            }
            if !initials_capped && let Some(first) = plain.as_bytes().first() {
                if initials.len() < half_cap {
                    initials.push(*first as char);
                } else {
                    initials_capped = true;
                }
            }
        } else if found_han {
            let lower = ch.to_ascii_lowercase();
            let ch_len = lower.len_utf8();
            if !full_capped {
                if full.len() + ch_len <= half_cap {
                    full.push(lower);
                } else {
                    full_capped = true;
                }
            }
            if !initials_capped {
                if initials.len() + ch_len <= half_cap {
                    initials.push(lower);
                } else {
                    initials_capped = true;
                }
            }
        }
        if full_capped && initials_capped {
            break;
        }
    }

    if !found_han {
        return String::new();
    }

    full.reserve(1 + initials.len());
    full.push('\n');
    full.push_str(&initials);
    full
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}
