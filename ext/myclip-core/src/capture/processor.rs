//! Pure clipboard capture pipeline: filtering, kind classification, hashing,
//! thumbnail generation, and persistence into [`StoreEngine`].

use std::{
    fs,
    io::Cursor,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use clipboard_rs::{Clipboard, ClipboardContext, ContentFormat, common::RustImage};
use image::{
    DynamicImage, GenericImageView, ImageEncoder,
    codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder},
    imageops::FilterType,
};

use crate::store::{
    ClipKind, NewClip, NewClipFile, NewClipFormat, UpsertOutcome,
    db::{StoreEngine, StoreError},
    types::{
        hash_files, hash_rich, hash_text, image_hash_from_sha, make_files_preview,
        make_text_preview, sha256_hex,
    },
};

/// Custom clipboard format attached when MyClip itself writes to the clipboard,
/// so the capture watcher skips self-writes and avoids feedback loops.
pub const SELF_WRITE_FORMAT: &str = "com.example.myclip.self-write";

/// Maximum width/height in pixels for generated PNG thumbnails under `thumbs/`.
pub const THUMBNAIL_MAX_EDGE: u32 = 256;

/// Largest image file (in bytes) decoded to build a thumbnail for a copied file.
const FILE_THUMBNAIL_MAX_BYTES: u64 = 64 * 1024 * 1024;

/// Extensions of image files decoded into thumbnails when copied as files.
const THUMBNAIL_FILE_EXTENSIONS: &[&str] = &["bmp", "gif", "jpeg", "jpg", "png", "webp"];

/// Windows clipboard format whose `DWORD` value (`0`) opts content out of clipboard history.
pub const WIN_CAN_INCLUDE_HISTORY_FORMAT: &str = "CanIncludeInClipboardHistory";

/// Clipboard format names indicating concealed, transient, or password-manager content.
pub const SKIP_FORMATS: &[&str] = &[
    SELF_WRITE_FORMAT,
    "org.nspasteboard.ConcealedType",
    "org.nspasteboard.TransientType",
    "ExcludeClipboardContentFromMonitorProcessing",
];

/// Outcome of attempting to capture the current clipboard contents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureOutcome {
    /// A new clip was inserted into the store.
    Inserted(i64),
    /// An existing duplicate clip was bumped to the top of history.
    Deduplicated(i64),
    /// Recording is paused; clipboard was not read or stored.
    SkippedPaused,
    /// Clipboard carried a self-write or concealed/transient marker format.
    SkippedMarker,
    /// Clipboard contained no supported non-empty content.
    SkippedEmpty,
    /// Content kind is disabled in capture preferences (e.g. `saveImages` or `saveFiles` is `false`).
    SkippedDisabled,
    /// Image exceeded `StoreLimits::max_image_bytes` (default 20 MB).
    SkippedOversized,
}

/// Abstract clipboard reader so capture logic can be unit-tested without touching
/// the host OS pasteboard.
pub trait ClipboardSource: Send {
    /// Lists currently available format identifiers on the clipboard.
    fn available_formats(&self) -> Vec<String>;
    /// Checks whether a specific format is present.
    fn has(&self, format: ContentFormat) -> bool;
    /// Reads raw bytes for a named format if available.
    fn get_buffer(&self, format: &str) -> Option<Vec<u8>>;
    /// Reads plain text if available.
    fn get_text(&self) -> Option<String>;
    /// Reads HTML if available.
    fn get_html(&self) -> Option<String>;
    /// Reads RTF if available.
    fn get_rtf(&self) -> Option<String>;
    /// Reads file paths if available.
    fn get_files(&self) -> Option<Vec<String>>;
    /// Reads image data encoded as PNG bytes if available.
    fn get_image_png(&self) -> Option<Vec<u8>>;
    /// Returns the identifier of the frontmost app that wrote to the clipboard, if known.
    fn source_app(&self) -> Option<String> {
        None
    }
}

/// Live OS clipboard adapter backed by `clipboard-rs`.
pub struct SystemClipboard {
    ctx: ClipboardContext,
}

impl SystemClipboard {
    /// Creates a new live OS clipboard context.
    pub fn new() -> Result<Self, String> {
        ClipboardContext::new()
            .map(|ctx| Self { ctx })
            .map_err(|err| err.to_string())
    }
}

impl ClipboardSource for SystemClipboard {
    fn available_formats(&self) -> Vec<String> {
        self.ctx.available_formats().unwrap_or_default()
    }

    fn has(&self, format: ContentFormat) -> bool {
        self.ctx.has(format)
    }

    fn get_buffer(&self, format: &str) -> Option<Vec<u8>> {
        self.ctx.get_buffer(format).ok()
    }

    fn get_text(&self) -> Option<String> {
        self.ctx.get_text().ok()
    }

    fn get_html(&self) -> Option<String> {
        self.ctx.get_html().ok()
    }

    fn get_rtf(&self) -> Option<String> {
        self.ctx.get_rich_text().ok()
    }

    fn get_files(&self) -> Option<Vec<String>> {
        self.ctx.get_files().ok()
    }

    fn get_image_png(&self) -> Option<Vec<u8>> {
        // Fast path: if raw PNG bytes are already on the clipboard,
        // return them directly so oversized images can be rejected before decoding.
        #[cfg(target_os = "macos")]
        if let Ok(raw) = self.ctx.get_buffer("public.png")
            && !raw.is_empty()
        {
            return Some(raw);
        }
        #[cfg(target_os = "windows")]
        if let Ok(raw) = self.ctx.get_buffer("PNG")
            && !raw.is_empty()
        {
            return Some(raw);
        }

        let img = self.ctx.get_image().ok()?;
        let buf = img.to_png().ok()?;
        let bytes = buf.get_bytes().to_vec();
        if bytes.is_empty() { None } else { Some(bytes) }
    }

    fn source_app(&self) -> Option<String> {
        crate::platform::frontmost_app_id()
    }
}

/// Returns `true` if any format in `formats` is a self-write or concealed/transient marker.
pub fn should_skip_formats(formats: &[String]) -> bool {
    formats.iter().any(|fmt| {
        SKIP_FORMATS
            .iter()
            .any(|skip| fmt.eq_ignore_ascii_case(skip))
    })
}

/// Returns `true` when Windows `CanIncludeInClipboardHistory` data explicitly
/// disallows storing the clipboard entry (DWORD == 0).
pub fn should_skip_can_include_history(raw: Option<&[u8]>) -> bool {
    match raw {
        Some(bytes) if bytes.len() >= 4 => {
            u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) == 0
        }
        Some(_) => true,
        None => false,
    }
}

fn is_self_write(formats: &[String], source: &dyn ClipboardSource) -> bool {
    formats
        .iter()
        .any(|fmt| fmt.eq_ignore_ascii_case(SELF_WRITE_FORMAT))
        || (formats.is_empty() && source.has(ContentFormat::Other(SELF_WRITE_FORMAT.to_owned())))
}

fn has_skip_marker(source: &dyn ClipboardSource, privacy_filter: bool) -> bool {
    let formats = source.available_formats();
    if !privacy_filter {
        return is_self_write(&formats, source);
    }

    if should_skip_formats(&formats) {
        return true;
    }

    let has_can_include = formats
        .iter()
        .any(|fmt| fmt.eq_ignore_ascii_case(WIN_CAN_INCLUDE_HISTORY_FORMAT))
        || (formats.is_empty()
            && source.has(ContentFormat::Other(
                WIN_CAN_INCLUDE_HISTORY_FORMAT.to_owned(),
            )));
    if has_can_include {
        let raw = source.get_buffer(WIN_CAN_INCLUDE_HISTORY_FORMAT);
        if raw.is_none() || should_skip_can_include_history(raw.as_deref()) {
            return true;
        }
    }

    if formats.is_empty() {
        return SKIP_FORMATS
            .iter()
            .any(|skip| source.has(ContentFormat::Other((*skip).to_owned())));
    }
    false
}

/// Captures the current clipboard snapshot from `source` and upserts it into `store`.
pub fn capture_once(
    source: &dyn ClipboardSource,
    store: &StoreEngine,
) -> Result<CaptureOutcome, StoreError> {
    if store.is_paused() {
        return Ok(CaptureOutcome::SkippedPaused);
    }

    let capture_opts = store.capture_options();
    if has_skip_marker(source, capture_opts.privacy_filter) {
        return Ok(CaptureOutcome::SkippedMarker);
    }

    let source_app = source.source_app();

    // Priority: files > image > rich > text
    if source.has(ContentFormat::Files)
        && let Some(raw_files) = source.get_files()
        && let Some(mut clip) = build_files_clip(&raw_files)
    {
        if !capture_opts.save_files {
            return Ok(CaptureOutcome::SkippedDisabled);
        }
        clip.source_app = source_app;
        let first = clip.files.first();
        let thumb = first.and_then(|file| build_file_thumbnail(file, store.data_dir()));
        let icon_path = first.filter(|_| thumb.is_none()).and_then(|file| {
            crate::platform::resolve_file_icon(&file.path, file.is_dir, store.data_dir())
        });
        clip.meta = Some(files_meta(&clip.files, icon_path, thumb.as_ref()));
        let created_thumb = thumb.and_then(|t| t.created);
        return upsert_and_map(store, clip, created_thumb.as_deref());
    }

    if source.has(ContentFormat::Image) {
        if !capture_opts.save_images {
            return Ok(CaptureOutcome::SkippedDisabled);
        }
        if let Some(png_bytes) = source.get_image_png()
            && !png_bytes.is_empty()
        {
            let max_image_bytes = store.limits().max_image_bytes;
            if max_image_bytes > 0 && (png_bytes.len() as u64) > max_image_bytes {
                return Ok(CaptureOutcome::SkippedOversized);
            }
            // Compute SHA-256 once and check for an existing duplicate BEFORE decoding
            // the full image or building a thumbnail.
            let content_sha = sha256_hex(&png_bytes);
            let hash = image_hash_from_sha(&content_sha);
            if let Some(existing_id) = store.try_dedup_hash_blocking(&hash, source_app.clone())? {
                return Ok(CaptureOutcome::Deduplicated(existing_id));
            }
            if let Some((mut clip, created_thumb)) =
                build_image_clip(png_bytes, content_sha, hash, store.data_dir())?
            {
                clip.source_app = source_app;
                return upsert_and_map(store, clip, created_thumb.as_deref());
            }
        }
    }

    let has_html = source.has(ContentFormat::Html);
    let has_rtf = source.has(ContentFormat::Rtf);
    if (has_html || has_rtf)
        && let Some(mut clip) = build_rich_clip(source, has_html, has_rtf)
    {
        clip.source_app = source_app;
        return upsert_and_map(store, clip, None);
    }

    if source.has(ContentFormat::Text)
        && let Some(text) = source.get_text()
        && let Some(mut clip) = build_text_clip(text)
    {
        clip.source_app = source_app;
        return upsert_and_map(store, clip, None);
    }

    Ok(CaptureOutcome::SkippedEmpty)
}

fn upsert_and_map(
    store: &StoreEngine,
    clip: NewClip,
    created_thumb: Option<&Path>,
) -> Result<CaptureOutcome, StoreError> {
    #[cfg(target_os = "windows")]
    let source_app = clip.source_app.clone();
    match store.upsert_clip_blocking(clip) {
        Ok(UpsertOutcome::Inserted(id)) => {
            #[cfg(target_os = "windows")]
            if let Some(app_id) = source_app.as_deref() {
                let _ = crate::platform::resolve_app_info(app_id, store.data_dir());
            }
            Ok(CaptureOutcome::Inserted(id))
        }
        Ok(UpsertOutcome::Deduplicated(id)) => {
            #[cfg(target_os = "windows")]
            if let Some(app_id) = source_app.as_deref() {
                let _ = crate::platform::resolve_app_info(app_id, store.data_dir());
            }
            Ok(CaptureOutcome::Deduplicated(id))
        }
        Ok(UpsertOutcome::Skipped) => {
            if let Some(path) = created_thumb {
                let _ = fs::remove_file(path);
            }
            if store.is_paused() {
                Ok(CaptureOutcome::SkippedPaused)
            } else {
                Ok(CaptureOutcome::SkippedOversized)
            }
        }
        Err(err) => {
            if let Some(path) = created_thumb {
                let _ = fs::remove_file(path);
            }
            Err(err)
        }
    }
}

fn build_files_clip(raw_files: &[String]) -> Option<NewClip> {
    let paths: Vec<String> = raw_files
        .iter()
        .map(|p| normalize_file_path(p))
        .filter(|p| !p.trim().is_empty())
        .collect();
    if paths.is_empty() {
        return None;
    }

    let files: Vec<NewClipFile> = paths
        .iter()
        .map(|path| inspect_file_reference(path))
        .collect();

    let hash = hash_files(&paths);
    let preview = make_files_preview(&files);
    let mut search_parts = Vec::with_capacity(files.len() * 2);
    for file in &files {
        search_parts.push(file.name.as_str());
        search_parts.push(file.path.as_str());
    }
    let search_text = search_parts.join("\n");

    Some(NewClip {
        kind: ClipKind::Files,
        hash,
        preview,
        search_text,
        meta: None,
        source_app: None,
        timestamp_ms: None,
        formats: Vec::new(),
        files,
    })
}

/// Thumbnail of an image file copied as a file reference.
struct FileThumbnail {
    rel_path: String,
    created: Option<std::path::PathBuf>,
    width: u32,
    height: u32,
}

/// Decodes `file` when it is a supported image and writes its thumbnail under `thumbs/`.
fn build_file_thumbnail(file: &NewClipFile, data_dir: &Path) -> Option<FileThumbnail> {
    let is_image = !file.is_dir
        && Path::new(&file.path)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| {
                THUMBNAIL_FILE_EXTENSIONS
                    .iter()
                    .any(|known| ext.eq_ignore_ascii_case(known))
            });
    if !is_image
        || file
            .size
            .is_none_or(|size| size as u64 > FILE_THUMBNAIL_MAX_BYTES)
    {
        return None;
    }
    let bytes = fs::read(&file.path).ok()?;
    let content_sha = sha256_hex(&bytes);
    let (width, height, created) =
        generate_image_size_and_thumbnail(&bytes, &content_sha, data_dir).ok()??;
    Some(FileThumbnail {
        rel_path: format!("thumbs/{content_sha}.png"),
        created,
        width,
        height,
    })
}

/// Builds `files` clip metadata; `totalSize` is set only when every entry is a sized file.
fn files_meta(
    files: &[NewClipFile],
    icon_path: Option<String>,
    thumb: Option<&FileThumbnail>,
) -> String {
    let total_size = files
        .iter()
        .map(|file| file.size.filter(|_| !file.is_dir))
        .sum::<Option<i64>>();
    let mut meta = serde_json::json!({ "fileCount": files.len() });
    if let Some(total) = total_size {
        meta["totalSize"] = total.into();
    }
    if let Some(path) = icon_path {
        meta["iconPath"] = path.into();
    }
    if let Some(thumb) = thumb {
        meta["thumbPath"] = thumb.rel_path.clone().into();
        meta["width"] = thumb.width.into();
        meta["height"] = thumb.height.into();
    }
    meta.to_string()
}

fn inspect_file_reference(path: &str) -> NewClipFile {
    let p = Path::new(path);
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or(path)
        .to_owned();

    match fs::metadata(p) {
        Ok(meta) => {
            let is_dir = meta.is_dir();
            let size = if is_dir {
                None
            } else {
                Some(meta.len() as i64)
            };
            let mtime = meta.modified().ok().and_then(system_time_to_ms);
            NewClipFile {
                path: path.to_owned(),
                name,
                is_dir,
                size,
                mtime,
            }
        }
        Err(_) => NewClipFile {
            path: path.to_owned(),
            name,
            is_dir: false,
            size: None,
            mtime: None,
        },
    }
}

fn system_time_to_ms(time: SystemTime) -> Option<i64> {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

/// Normalizes a file URL (`file:///...`) or local path into a plain filesystem path.
pub fn normalize_file_path(raw: &str) -> String {
    let trimmed = raw.trim_end_matches('\0');
    if let Some(rest) = trimmed.strip_prefix("file://") {
        let stripped = rest
            .strip_prefix("localhost")
            .filter(|path| path.starts_with('/'))
            .unwrap_or(rest);
        let decoded = percent_decode(stripped);
        let bytes = decoded.as_bytes();
        // On Windows, file URLs look like `file:///C:/path/to/file`.
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            decoded[1..].to_owned()
        } else {
            decoded
        }
    } else {
        trimmed.to_owned()
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_owned())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn build_image_clip(
    png_bytes: Vec<u8>,
    content_sha: String,
    hash: String,
    data_dir: &Path,
) -> Result<Option<(NewClip, Option<std::path::PathBuf>)>, StoreError> {
    let Some((width, height, created_thumb)) =
        generate_image_size_and_thumbnail(&png_bytes, &content_sha, data_dir)?
    else {
        return Ok(None);
    };

    let thumb_rel = format!("thumbs/{content_sha}.png");
    let preview = format!("{width}×{height}");
    let search_text = format!("image {width}x{height}");
    let meta = serde_json::json!({
        "width": width,
        "height": height,
        "thumbPath": thumb_rel,
    })
    .to_string();

    let clip = NewClip {
        kind: ClipKind::Image,
        hash,
        preview,
        search_text,
        meta: Some(meta),
        source_app: None,
        timestamp_ms: None,
        formats: vec![NewClipFormat {
            format: "image/png".to_owned(),
            data: png_bytes,
        }],
        files: Vec::new(),
    };

    Ok(Some((clip, created_thumb)))
}

/// Probes `(width, height)` and writes `thumbs/{content_sha}.png` (unless already present).
fn generate_image_size_and_thumbnail(
    image_bytes: &[u8],
    content_sha: &str,
    data_dir: &Path,
) -> Result<Option<(u32, u32, Option<std::path::PathBuf>)>, StoreError> {
    let Ok(decoded) = image::load_from_memory(image_bytes) else {
        return Ok(None);
    };
    let (width, height) = decoded.dimensions();
    if width == 0 || height == 0 {
        return Ok(None);
    }
    let created = write_thumbnail(&decoded, content_sha, data_dir)?;
    Ok(Some((width, height, created)))
}

/// Writes `thumbs/{content_sha}.png` unless it already exists, returning the path it created.
fn write_thumbnail(
    decoded: &DynamicImage,
    content_sha: &str,
    data_dir: &Path,
) -> Result<Option<std::path::PathBuf>, StoreError> {
    let thumb_full = data_dir.join("thumbs").join(format!("{content_sha}.png"));
    if thumb_full.exists() {
        return Ok(None);
    }
    let (w, h) = decoded.dimensions();
    let thumb_img = if w > THUMBNAIL_MAX_EDGE || h > THUMBNAIL_MAX_EDGE {
        // Bilinear `Triangle` filter is 5-8x faster than Lanczos3 with imperceptible thumbnail diff.
        decoded.resize(THUMBNAIL_MAX_EDGE, THUMBNAIL_MAX_EDGE, FilterType::Triangle)
    } else {
        decoded.clone()
    };
    let rgba = thumb_img.to_rgba8();
    let mut thumb_bytes = Vec::with_capacity((rgba.width() * rgba.height()) as usize);
    let encoder = PngEncoder::new_with_quality(
        Cursor::new(&mut thumb_bytes),
        CompressionType::Fast,
        PngFilterType::NoFilter,
    );
    encoder
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|err| StoreError::InvalidData(format!("thumbnail encode failed: {err}")))?;
    if let Some(parent) = thumb_full.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_path = data_dir
        .join("thumbs")
        .join(format!("{content_sha}.png.tmp.{}", std::process::id()));
    fs::write(&tmp_path, &thumb_bytes)?;
    fs::rename(&tmp_path, &thumb_full)?;
    Ok(Some(thumb_full))
}

fn build_rich_clip(source: &dyn ClipboardSource, has_html: bool, has_rtf: bool) -> Option<NewClip> {
    let html = if has_html {
        source.get_html().filter(|s| !s.trim().is_empty())
    } else {
        None
    };
    let rtf = if has_rtf {
        source.get_rtf().filter(|s| !s.trim().is_empty())
    } else {
        None
    };

    if html.is_none() && rtf.is_none() {
        return None;
    }

    let plain = source.get_text().filter(|s| !s.is_empty());
    let plain_str = plain.as_deref().unwrap_or("");
    let hash_secondary = html.as_deref().or(rtf.as_deref()).unwrap_or("");
    let hash = hash_rich(plain_str, hash_secondary);

    let fallback_text = if !plain_str.trim().is_empty() {
        plain_str.to_owned()
    } else if let Some(ref html_src) = html {
        strip_html_tags(html_src)
    } else {
        rtf.clone().unwrap_or_default()
    };

    let preview = make_text_preview(&fallback_text);
    let mut formats = Vec::with_capacity(3);
    if let Some(p) = plain {
        formats.push(NewClipFormat {
            format: "text/plain".to_owned(),
            data: p.into_bytes(),
        });
    }
    if let Some(h) = html {
        formats.push(NewClipFormat {
            format: "text/html".to_owned(),
            data: h.into_bytes(),
        });
    }
    if let Some(r) = rtf {
        formats.push(NewClipFormat {
            format: "text/rtf".to_owned(),
            data: r.into_bytes(),
        });
    }

    Some(NewClip {
        kind: ClipKind::Rich,
        hash,
        preview,
        search_text: fallback_text,
        meta: None,
        source_app: None,
        timestamp_ms: None,
        formats,
        files: Vec::new(),
    })
}

fn build_text_clip(text: String) -> Option<NewClip> {
    if text.trim().is_empty() {
        return None;
    }

    let hash = hash_text(&text);
    let preview = make_text_preview(&text);
    let search_text = text.clone();
    Some(NewClip {
        kind: ClipKind::Text,
        hash,
        preview,
        search_text,
        meta: None,
        source_app: None,
        timestamp_ms: None,
        formats: vec![NewClipFormat {
            format: "text/plain".to_owned(),
            data: text.into_bytes(),
        }],
        files: Vec::new(),
    })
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
    out
}
