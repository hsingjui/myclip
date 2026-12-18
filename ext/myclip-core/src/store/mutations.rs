//! SQLite write operations and content-addressed blob storage for [`super::db::StoreEngine`].

use std::{
    fs,
    path::Path,
    sync::{Arc, RwLock},
};

use rusqlite::{Connection, OptionalExtension, params, types::Value};

use super::{
    cleanup::{delete_clip_ids, exec_prune, extract_thumb_path, reclaim_space},
    db::{StoreError, now_epoch_ms},
    hot_cache::{HotCache, HotEntry},
    queries::with_text_stats_meta,
    schema::INLINE_BLOB_THRESHOLD,
    types::{
        ClearOptions, ClipItem, ClipKind, IMAGE_HASH_PREFIX, NewClip, StoreLimits, UpsertOutcome,
        build_search_pinyin, normalize_search_text, sha256_hex,
    },
};

/// Number of incremental prune evictions before running a batched `incremental_vacuum` + checkpoint.
const PRUNE_RECLAIM_BATCH: usize = 64;

fn write_blob_if_missing(
    data_dir: &Path,
    bytes: &[u8],
    precomputed_sha: Option<&str>,
) -> Result<String, StoreError> {
    let owned_hash;
    let hash = match precomputed_sha {
        Some(sha) if sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()) => sha,
        _ => {
            owned_hash = sha256_hex(bytes);
            owned_hash.as_str()
        }
    };
    let prefix = &hash[..2];
    let rel_path = format!("blobs/{prefix}/{hash}");
    let full_path = data_dir.join(&rel_path);
    if full_path.exists() {
        return Ok(rel_path);
    }
    if let Some(parent) = full_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_path = data_dir
        .join("blobs")
        .join(prefix)
        .join(format!("{hash}.tmp.{}", std::process::id()));
    fs::write(&tmp_path, bytes)?;
    fs::rename(&tmp_path, &full_path)?;
    Ok(rel_path)
}

pub(crate) fn exec_bump_hash(
    conn: &Connection,
    hot_cache: &Arc<RwLock<HotCache>>,
    hash: &str,
    source_app: Option<String>,
) -> Result<Option<i64>, StoreError> {
    let mut find_stmt = conn.prepare_cached(
        "SELECT id FROM clips WHERE hash = ?1 ORDER BY last_used_at DESC, id DESC LIMIT 1",
    )?;
    let existing_id: Option<i64> = find_stmt
        .query_row(params![hash], |row| row.get(0))
        .optional()?;
    let Some(id) = existing_id else {
        return Ok(None);
    };
    let now_ms = now_epoch_ms();
    let mut update_stmt = conn.prepare_cached(
        "UPDATE clips SET last_used_at = ?1, source_app = COALESCE(?2, source_app) WHERE id = ?3",
    )?;
    update_stmt.execute(params![now_ms, source_app, id])?;
    if let Ok(mut cache) = hot_cache.write() {
        cache.update_dedup(id, now_ms, source_app, None);
    }
    Ok(Some(id))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn exec_upsert(
    conn: &mut Connection,
    data_dir: &Path,
    paused: bool,
    limits: &StoreLimits,
    auto_deduplicate: bool,
    defer_prune: bool,
    hot_cache: &Arc<RwLock<HotCache>>,
    evicted_since_reclaim: &mut usize,
    mut clip: NewClip,
) -> Result<UpsertOutcome, StoreError> {
    if paused {
        return Ok(UpsertOutcome::Skipped);
    }

    let format_bytes: usize = clip.formats.iter().map(|f| f.data.len()).sum();
    let byte_size: i64 = if format_bytes > 0 {
        format_bytes as i64
    } else {
        clip.files.iter().map(|f| f.path.len() as i64).sum()
    };

    if clip.kind == ClipKind::Image
        && limits.max_image_bytes > 0
        && (byte_size as u64) > limits.max_image_bytes
    {
        return Ok(UpsertOutcome::Skipped);
    }

    let now_ms = clip.timestamp_ms.unwrap_or_else(now_epoch_ms);

    // Since writes are serialized on a single writer thread, check for an existing
    // duplicate before writing any blob files to disk when deduplication is enabled.
    if auto_deduplicate {
        let mut find_stmt = conn.prepare_cached(
            "SELECT id FROM clips WHERE hash = ?1 ORDER BY last_used_at DESC, id DESC LIMIT 1",
        )?;
        let existing_id: Option<i64> = find_stmt
            .query_row(params![clip.hash], |row| row.get(0))
            .optional()?;
        drop(find_stmt);
        if let Some(id) = existing_id {
            // File metadata (size, icon) can change between copies of the same paths.
            let refreshed_meta = clip
                .meta
                .as_deref()
                .filter(|_| clip.kind == ClipKind::Files)
                .map(str::to_owned);
            let refreshed_thumb = extract_thumb_path(refreshed_meta.as_deref());
            let mut update_stmt = conn.prepare_cached(
                "UPDATE clips SET last_used_at = ?1, source_app = COALESCE(?2, source_app), meta = COALESCE(?3, meta), thumb_path = COALESCE(?4, thumb_path) WHERE id = ?5",
            )?;
            update_stmt.execute(params![
                now_ms,
                clip.source_app,
                refreshed_meta,
                refreshed_thumb,
                id
            ])?;
            if let Ok(mut cache) = hot_cache.write() {
                cache.update_dedup(id, now_ms, clip.source_app, refreshed_meta);
            }
            return Ok(UpsertOutcome::Deduplicated(id));
        }
    }

    // Precompute char/line stats for large text blobs so `get_preview` can read only a prefix.
    if matches!(clip.kind, ClipKind::Text | ClipKind::Rich)
        && let Some(plain_fmt) = clip
            .formats
            .iter()
            .find(|f| f.format == "text/plain" && f.data.len() > INLINE_BLOB_THRESHOLD)
    {
        let text = String::from_utf8_lossy(&plain_fmt.data);
        let chars = u32::try_from(text.chars().count()).unwrap_or(u32::MAX);
        let lines = u32::try_from(text.lines().count().max(1)).unwrap_or(u32::MAX);
        clip.meta = Some(with_text_stats_meta(clip.meta.take(), chars, lines));
    }

    let search_text = normalize_search_text(&clip.search_text);
    let search_pinyin = build_search_pinyin(&search_text);
    let thumb_path = extract_thumb_path(clip.meta.as_deref());

    // Write large/image blobs before starting the DB transaction so disk I/O stays off the lock.
    let img_sha = if clip.kind == ClipKind::Image {
        clip.hash.strip_prefix(IMAGE_HASH_PREFIX)
    } else {
        None
    };
    let mut prepared_formats = Vec::with_capacity(clip.formats.len());
    for fmt in clip.formats {
        let size = fmt.data.len() as i64;
        let use_blob = fmt.format.starts_with("image/") || fmt.data.len() > INLINE_BLOB_THRESHOLD;
        if use_blob {
            let precomputed = (fmt.format == "image/png").then_some(img_sha).flatten();
            let rel_path = write_blob_if_missing(data_dir, &fmt.data, precomputed)?;
            prepared_formats.push((fmt.format, None, Some(rel_path), size));
        } else {
            prepared_formats.push((fmt.format, Some(fmt.data), None, size));
        }
    }

    let id = {
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO clips (kind, hash, preview, search_text, search_pinyin, byte_size, meta, thumb_path, source_app, created_at, last_used_at, use_count, pinned_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, 0, NULL)",
            params![
                clip.kind.as_str(),
                clip.hash,
                clip.preview,
                search_text,
                search_pinyin,
                byte_size,
                clip.meta,
                thumb_path,
                clip.source_app,
                now_ms,
            ],
        )?;
        let id = tx.last_insert_rowid();

        if !prepared_formats.is_empty() {
            let mut fmt_stmt = tx.prepare_cached(
                "INSERT INTO clip_formats (clip_id, format, data, blob_path, size)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for (format, data, blob_path, size) in prepared_formats {
                fmt_stmt.execute(params![id, format, data, blob_path, size])?;
            }
        }

        if !clip.files.is_empty() {
            let mut file_stmt = tx.prepare_cached(
                "INSERT INTO clip_files (clip_id, idx, path, name, is_dir, size, mtime)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for (idx, file) in clip.files.into_iter().enumerate() {
                file_stmt.execute(params![
                    id,
                    idx as i64,
                    file.path,
                    file.name,
                    i64::from(file.is_dir),
                    file.size,
                    file.mtime,
                ])?;
            }
        }

        tx.commit()?;
        id
    };

    let eviction_plan: Option<Vec<i64>> = if let Ok(mut cache) = hot_cache.write() {
        cache.insert(HotEntry::new(
            ClipItem {
                id,
                kind: clip.kind,
                preview: clip.preview,
                byte_size,
                source_app: clip.source_app,
                meta: clip.meta,
                created_at: now_ms,
                last_used_at: now_ms,
                use_count: 0,
                pinned: false,
                pinned_at: None,
            },
            clip.hash,
            search_text.to_lowercase(),
            search_pinyin,
        ));
        cache.quota_eviction_ids(limits)
    } else {
        None
    };

    // After each insert, enforce count and byte limits (skip age check per design doc §2.5),
    // unless automatic cleanup is deferred while the picker window is open.
    if !defer_prune {
        let deleted_ids = match eviction_plan {
            Some(ids) if ids.is_empty() => Vec::new(),
            Some(ids) => {
                let deleted = delete_clip_ids(conn, data_dir, &ids, false)?;
                if deleted > 0 { ids } else { Vec::new() }
            }
            None => {
                exec_prune(conn, data_dir, limits, now_ms, false, false, true, false)?.deleted_ids
            }
        };
        if !deleted_ids.is_empty() {
            if let Ok(mut cache) = hot_cache.write() {
                cache.sync_after_delete(conn, &deleted_ids);
            }
            *evicted_since_reclaim += deleted_ids.len();
            if *evicted_since_reclaim >= PRUNE_RECLAIM_BATCH {
                *evicted_since_reclaim = 0;
                let _ = reclaim_space(conn);
            }
        }
    }
    if let Ok(mut cache) = hot_cache.write() {
        cache.enforce_capacity();
    }

    Ok(UpsertOutcome::Inserted(id))
}

pub(crate) fn exec_remove(
    conn: &mut Connection,
    data_dir: &Path,
    id: i64,
) -> Result<bool, StoreError> {
    // A user-initiated delete also truncates the WAL so the removed content leaves no old frames.
    let deleted = delete_clip_ids(conn, data_dir, &[id], true)?;
    Ok(deleted > 0)
}

pub(crate) fn exec_set_pinned(
    conn: &Connection,
    id: i64,
    pinned_at: Option<i64>,
) -> Result<bool, StoreError> {
    let mut stmt = conn.prepare_cached("UPDATE clips SET pinned_at = ?1 WHERE id = ?2")?;
    let changed = stmt.execute(params![pinned_at, id])?;
    Ok(changed > 0)
}

pub(crate) fn exec_touch_used(conn: &Connection, id: i64, now_ms: i64) -> Result<bool, StoreError> {
    let mut stmt = conn.prepare_cached(
        "UPDATE clips SET last_used_at = ?1, use_count = use_count + 1 WHERE id = ?2",
    )?;
    let changed = stmt.execute(params![now_ms, id])?;
    Ok(changed > 0)
}

pub(crate) fn exec_clear(
    conn: &mut Connection,
    data_dir: &Path,
    opts: &ClearOptions,
) -> Result<usize, StoreError> {
    let mut clauses = Vec::new();
    let mut values = Vec::new();
    if let Some(since) = opts.since {
        clauses.push("last_used_at >= ?".to_owned());
        values.push(Value::Integer(since));
    }
    if opts.keep_pinned {
        clauses.push("pinned_at IS NULL".to_owned());
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };

    let sql = format!("SELECT id FROM clips{where_sql}");
    let mut stmt = conn.prepare(&sql)?;
    let ids: Vec<i64> = stmt
        .query_map(rusqlite::params_from_iter(values.iter()), |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    drop(stmt);

    delete_clip_ids(conn, data_dir, &ids, true)
}
