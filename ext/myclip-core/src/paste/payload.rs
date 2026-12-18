//! Clipboard payload preparation and stale-file validation for paste/copy operations.

use std::path::Path;

use nsh_core::prelude::*;

use crate::store::{ClipKind, StoredClipFile, StoredClipFormat};

use super::{PasteError, transform::strip_html_tags};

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

fn find_utf8_format(formats: &[StoredClipFormat], mime: &str) -> Option<String> {
    formats
        .iter()
        .find(|f| f.format == mime)
        .map(|f| String::from_utf8_lossy(&f.data).into_owned())
}
