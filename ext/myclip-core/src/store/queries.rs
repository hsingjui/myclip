//! Read-only SQLite queries and preview assembly for [`super::db::StoreEngine`].

use std::{
    fs,
    io::{self, Read},
    path::Path,
};

use rusqlite::{Connection, OptionalExtension, params, types::Value};

use super::{
    db::{ClipPayloadData, StoreError},
    types::{
        ClipFilter, ClipItem, ClipKind, ClipListQuery, ClipListResult, ClipPreview,
        PreviewFileEntry, StoreUsage, StoredClipFile, StoredClipFormat,
    },
};

pub(crate) const MAX_LIST_LIMIT: u32 = 1000;
const MAX_PREVIEW_DISPLAY_CHARS: usize = 20_000;
/// Maximum bytes read from a disk text blob when precomputed char/line stats exist in `meta`.
const MAX_PREVIEW_BLOB_READ_BYTES: u64 = (MAX_PREVIEW_DISPLAY_CHARS as u64) * 4 + 16;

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

pub(crate) fn exec_list(
    conn: &Connection,
    query: &ClipListQuery,
) -> Result<ClipListResult, StoreError> {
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

pub(crate) fn exec_usage(conn: &Connection) -> Result<StoreUsage, StoreError> {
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

pub(crate) fn exec_get_clip(conn: &Connection, id: i64) -> Result<Option<ClipItem>, StoreError> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, kind, preview, byte_size, source_app, meta, created_at, last_used_at, use_count, pinned_at
         FROM clips WHERE id = ?1",
    )?;
    stmt.query_row(params![id], row_to_clip_item)
        .optional()
        .map_err(StoreError::from)
}

pub(crate) fn exec_get_payload_data(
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
pub(crate) fn with_text_stats_meta(
    meta: Option<String>,
    char_count: u32,
    line_count: u32,
) -> String {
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

pub(crate) fn exec_get_preview(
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
    let mut summary_only = false;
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
                        read_file_prefix(&data_dir.join(rel), MAX_PREVIEW_BLOB_READ_BYTES).ok();
                    summary_only = prefix_bytes.is_none();
                    let prefix_str = String::from_utf8_lossy(
                        prefix_bytes.as_deref().unwrap_or(clip.preview.as_bytes()),
                    );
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
                        Some((Some(bytes), _)) => {
                            Some(String::from_utf8_lossy(&bytes).into_owned())
                        }
                        Some((None, Some(rel))) => fs::read(data_dir.join(rel))
                            .ok()
                            .map(|b| String::from_utf8_lossy(&b).into_owned()),
                        _ => None,
                    };
                    summary_only = full_text.is_none();
                    let full_text = full_text.unwrap_or_else(|| clip.preview.clone());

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
        summary_only,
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

pub(crate) fn exec_get_formats(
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

pub(crate) fn exec_get_files(
    conn: &Connection,
    clip_id: i64,
) -> Result<Vec<StoredClipFile>, StoreError> {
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
