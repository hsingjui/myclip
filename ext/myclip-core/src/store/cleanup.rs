//! Automatic retention cleanup, orphan blob/thumbnail GC, and SQLite space reclamation.

use std::{collections::HashSet, fs, io, path::Path, time::Duration};

use rusqlite::{Connection, OptionalExtension, params};

use super::{
    db::StoreError,
    types::{CaptureOptions, StoreLimits},
};

/// Milliseconds per 24-hour day for retention age calculations.
pub const MS_PER_DAY: i64 = 86_400_000;

/// Interval between periodic retention-age cleanup runs (1 hour per design doc §2.5).
pub const DEFAULT_AGE_CLEANUP_INTERVAL: Duration = Duration::from_secs(3600);

const LIMITS_FILE_NAME: &str = "limits.json";
const CAPTURE_OPTIONS_FILE_NAME: &str = "capture.json";

/// Loads persisted retention limits from `${data_dir}/limits.json`, falling back to defaults.
pub(crate) fn load_persisted_limits(data_dir: &Path) -> StoreLimits {
    let path = data_dir.join(LIMITS_FILE_NAME);
    let Ok(raw) = fs::read_to_string(&path) else {
        return StoreLimits::default();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return StoreLimits::default();
    };
    let defaults = StoreLimits::default();
    let max_age_days = match val.get("maxAgeDays") {
        Some(serde_json::Value::Null) => None,
        Some(v) => v
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .or(defaults.max_age_days),
        None => defaults.max_age_days,
    };
    let max_count = val
        .get("maxCount")
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(defaults.max_count);
    let max_bytes = val
        .get("maxBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(defaults.max_bytes);
    let max_image_bytes = val
        .get("maxImageBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(defaults.max_image_bytes);
    StoreLimits {
        max_age_days,
        max_count,
        max_bytes,
        max_image_bytes,
    }
}

/// Atomically persists retention limits to `${data_dir}/limits.json` so startup pruning honors them.
pub(crate) fn save_persisted_limits(
    data_dir: &Path,
    limits: &StoreLimits,
) -> Result<(), StoreError> {
    let payload = serde_json::json!({
        "maxAgeDays": limits.max_age_days,
        "maxCount": limits.max_count,
        "maxBytes": limits.max_bytes,
        "maxImageBytes": limits.max_image_bytes,
    });
    let bytes =
        serde_json::to_vec(&payload).map_err(|err| StoreError::InvalidData(err.to_string()))?;
    let tmp_path = data_dir.join(format!("{LIMITS_FILE_NAME}.tmp.{}", std::process::id()));
    let final_path = data_dir.join(LIMITS_FILE_NAME);
    fs::write(&tmp_path, bytes)?;
    fs::rename(&tmp_path, &final_path)?;
    Ok(())
}

/// Loads persisted capture preferences from `${data_dir}/capture.json`, falling back to defaults.
pub(crate) fn load_persisted_capture_options(data_dir: &Path) -> CaptureOptions {
    let path = data_dir.join(CAPTURE_OPTIONS_FILE_NAME);
    let Ok(raw) = fs::read_to_string(&path) else {
        return CaptureOptions::default();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return CaptureOptions::default();
    };
    let defaults = CaptureOptions::default();
    CaptureOptions {
        save_images: val
            .get("saveImages")
            .and_then(|v| v.as_bool())
            .unwrap_or(defaults.save_images),
        save_files: val
            .get("saveFiles")
            .and_then(|v| v.as_bool())
            .unwrap_or(defaults.save_files),
        auto_deduplicate: val
            .get("autoDeduplicate")
            .and_then(|v| v.as_bool())
            .unwrap_or(defaults.auto_deduplicate),
        privacy_filter: val
            .get("privacyFilter")
            .and_then(|v| v.as_bool())
            .unwrap_or(defaults.privacy_filter),
    }
}

/// Atomically persists capture preferences to `${data_dir}/capture.json`.
pub(crate) fn save_persisted_capture_options(
    data_dir: &Path,
    opts: &CaptureOptions,
) -> Result<(), StoreError> {
    let payload = serde_json::json!({
        "saveImages": opts.save_images,
        "saveFiles": opts.save_files,
        "autoDeduplicate": opts.auto_deduplicate,
        "privacyFilter": opts.privacy_filter,
    });
    let bytes =
        serde_json::to_vec(&payload).map_err(|err| StoreError::InvalidData(err.to_string()))?;
    let tmp_path = data_dir.join(format!(
        "{CAPTURE_OPTIONS_FILE_NAME}.tmp.{}",
        std::process::id()
    ));
    let final_path = data_dir.join(CAPTURE_OPTIONS_FILE_NAME);
    fs::write(&tmp_path, bytes)?;
    fs::rename(&tmp_path, &final_path)?;
    Ok(())
}

/// Extracts a validated relative thumbnail path (`thumbs/...`) from a clip's JSON metadata.
pub(crate) fn extract_thumb_path(meta: Option<&str>) -> Option<String> {
    let raw = meta?;
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    let path = val
        .get("thumbPath")
        .or_else(|| val.get("thumb_path"))
        .and_then(|v| v.as_str())?;
    if path.starts_with("thumbs/") && !path.contains("..") {
        Some(path.to_owned())
    } else {
        None
    }
}

/// Collects candidate blob and thumbnail relative paths owned by the given clip ids.
pub(crate) fn collect_clip_assets(
    conn: &Connection,
    ids: &[i64],
) -> Result<(HashSet<String>, HashSet<String>), StoreError> {
    let mut blobs = HashSet::new();
    let mut thumbs = HashSet::new();
    if ids.is_empty() {
        return Ok((blobs, thumbs));
    }

    let mut blob_stmt = conn.prepare_cached(
        "SELECT blob_path FROM clip_formats WHERE clip_id = ?1 AND blob_path IS NOT NULL",
    )?;
    let mut thumb_stmt = conn
        .prepare_cached("SELECT thumb_path FROM clips WHERE id = ?1 AND thumb_path IS NOT NULL")?;

    for &id in ids {
        let rows = blob_stmt.query_map(params![id], |row| row.get::<_, String>(0))?;
        for path in rows {
            blobs.insert(path?);
        }
        if let Some(thumb) = thumb_stmt
            .query_row(params![id], |row| row.get::<_, String>(0))
            .optional()?
        {
            thumbs.insert(thumb);
        }
    }

    Ok((blobs, thumbs))
}

/// Collects every thumbnail path currently referenced in `clips.thumb_path`.
pub(crate) fn collect_all_referenced_thumbs(
    conn: &Connection,
) -> Result<HashSet<String>, StoreError> {
    let mut active = HashSet::new();
    let mut stmt =
        conn.prepare_cached("SELECT DISTINCT thumb_path FROM clips WHERE thumb_path IS NOT NULL")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    for row in rows {
        active.insert(row?);
    }
    Ok(active)
}

/// Deletes candidate blob and thumbnail files that are no longer referenced in SQLite.
pub(crate) fn remove_unreferenced_assets(
    conn: &Connection,
    data_dir: &Path,
    candidate_blobs: &HashSet<String>,
    candidate_thumbs: &HashSet<String>,
) -> Result<(), StoreError> {
    if !candidate_blobs.is_empty() {
        let mut stmt =
            conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM clip_formats WHERE blob_path = ?1)")?;
        for rel_path in candidate_blobs {
            let still_used: i64 = stmt.query_row(params![rel_path], |row| row.get(0))?;
            if still_used == 0 {
                let full_path = data_dir.join(rel_path);
                if let Err(err) = fs::remove_file(&full_path)
                    && err.kind() != io::ErrorKind::NotFound
                {
                    return Err(StoreError::Io(err));
                }
                if let Some(parent) = full_path.parent() {
                    let _ = fs::remove_dir(parent);
                }
            }
        }
    }

    if !candidate_thumbs.is_empty() {
        let mut stmt =
            conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM clips WHERE thumb_path = ?1)")?;
        for rel_path in candidate_thumbs {
            let still_used: i64 = stmt.query_row(params![rel_path], |row| row.get(0))?;
            if still_used == 0 {
                let full_path = data_dir.join(rel_path);
                if let Err(err) = fs::remove_file(&full_path)
                    && err.kind() != io::ErrorKind::NotFound
                {
                    return Err(StoreError::Io(err));
                }
            }
        }
    }

    Ok(())
}

/// Reclaims freed SQLite pages and truncates the WAL file so deleted content does not linger on disk.
pub(crate) fn reclaim_space(conn: &Connection) -> Result<(), StoreError> {
    // SQLite's `PRAGMA incremental_vacuum` frees one page per step, so drain all rows to completion.
    {
        let mut stmt = conn.prepare("PRAGMA incremental_vacuum")?;
        let mut rows = stmt.query([])?;
        while rows.next()?.is_some() {}
    }
    {
        let mut stmt = conn.prepare("PRAGMA wal_checkpoint(TRUNCATE)")?;
        let mut rows = stmt.query([])?;
        while rows.next()?.is_some() {}
    }
    Ok(())
}

/// Deletes the given clip ids in a single transaction (DB first, then unreferenced files on disk),
/// optionally reclaiming SQLite free pages and truncating the WAL.
pub(crate) fn delete_clip_ids(
    conn: &mut Connection,
    data_dir: &Path,
    ids: &[i64],
    reclaim: bool,
) -> Result<usize, StoreError> {
    if ids.is_empty() {
        return Ok(0);
    }

    let (candidate_blobs, candidate_thumbs);
    let deleted = {
        let tx = conn.transaction()?;
        (candidate_blobs, candidate_thumbs) = collect_clip_assets(&tx, ids)?;
        let mut stmt = tx.prepare("DELETE FROM clips WHERE id = ?1")?;
        let mut count = 0usize;
        for &id in ids {
            count += stmt.execute(params![id])?;
        }
        drop(stmt);
        tx.commit()?;
        count
    };

    if deleted > 0 {
        remove_unreferenced_assets(conn, data_dir, &candidate_blobs, &candidate_thumbs)?;
        if reclaim {
            let _ = reclaim_space(conn);
        }
    }

    Ok(deleted)
}

/// Result of a single [`exec_prune`] pass.
pub(crate) struct PruneExecOutcome {
    pub(crate) deleted_ids: Vec<i64>,
    pub(crate) freed_bytes: u64,
}

/// Applies retention age (when `include_age` is true), single-image size (when `include_image_limit`
/// is true), max count, and max byte size limits.
///
/// When `keep_pinned` is `true`, pinned clips (`pinned_at IS NOT NULL`) are exempted from eviction.
/// Returns the deleted clip ids and freed byte total so callers can synchronize caches and report stats.
#[allow(clippy::too_many_arguments)]
pub(crate) fn exec_prune(
    conn: &mut Connection,
    data_dir: &Path,
    limits: &StoreLimits,
    now_ms: i64,
    include_age: bool,
    include_image_limit: bool,
    keep_pinned: bool,
    reclaim: bool,
) -> Result<PruneExecOutcome, StoreError> {
    let mut to_delete = Vec::new();
    let mut seen = HashSet::new();
    let mut already_freed: u64 = 0;

    // 1. Retention age rule (based on last_used_at).
    if include_age && let Some(days) = limits.max_age_days {
        let cutoff = now_ms.saturating_sub((days as i64).saturating_mul(MS_PER_DAY));
        let sql = if keep_pinned {
            "SELECT id, byte_size FROM clips WHERE pinned_at IS NULL AND last_used_at < ?1"
        } else {
            "SELECT id, byte_size FROM clips WHERE last_used_at < ?1"
        };
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map(params![cutoff], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (id, size) = row?;
            if seen.insert(id) {
                to_delete.push(id);
                already_freed = already_freed.saturating_add(size.max(0) as u64);
            }
        }
    }

    // 2. Single-image size rule (only applied when requested, e.g. manual prune while saving images).
    if include_image_limit && limits.max_image_bytes > 0 {
        let max_img = i64::try_from(limits.max_image_bytes).unwrap_or(i64::MAX);
        let sql = if keep_pinned {
            "SELECT id, byte_size FROM clips WHERE pinned_at IS NULL AND kind = 'image' AND byte_size > ?1"
        } else {
            "SELECT id, byte_size FROM clips WHERE kind = 'image' AND byte_size > ?1"
        };
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map(params![max_img], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (id, size) = row?;
            if seen.insert(id) {
                to_delete.push(id);
                already_freed = already_freed.saturating_add(size.max(0) as u64);
            }
        }
    }

    // 3. Max item count rule (retains the newest `max_count` remaining eligible clips).
    if limits.max_count > 0 && seen.is_empty() {
        // Fast path: let SQLite skip the newest `max_count` rows via the ordering index.
        let sql = if keep_pinned {
            "SELECT id, byte_size FROM clips WHERE pinned_at IS NULL ORDER BY last_used_at DESC, id DESC LIMIT -1 OFFSET ?1"
        } else {
            "SELECT id, byte_size FROM clips ORDER BY last_used_at DESC, id DESC LIMIT -1 OFFSET ?1"
        };
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map(params![limits.max_count as i64], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (id, size) = row?;
            if seen.insert(id) {
                to_delete.push(id);
                already_freed = already_freed.saturating_add(size.max(0) as u64);
            }
        }
    } else if limits.max_count > 0 {
        let sql = if keep_pinned {
            "SELECT id, byte_size FROM clips WHERE pinned_at IS NULL ORDER BY last_used_at DESC, id DESC"
        } else {
            "SELECT id, byte_size FROM clips ORDER BY last_used_at DESC, id DESC"
        };
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?;
        let mut kept = 0u32;
        for row in rows {
            let (id, size) = row?;
            if seen.contains(&id) {
                continue;
            }
            if kept < limits.max_count {
                kept += 1;
            } else if seen.insert(id) {
                to_delete.push(id);
                already_freed = already_freed.saturating_add(size.max(0) as u64);
            }
        }
    }

    // 4. Disk size rule (sum of all clips' byte_size; evicts oldest eligible clips).
    if limits.max_bytes > 0 {
        let total_bytes: i64 =
            conn.query_row("SELECT COALESCE(SUM(byte_size), 0) FROM clips", [], |row| {
                row.get(0)
            })?;
        let mut projected = (total_bytes.max(0) as u64).saturating_sub(already_freed);
        if projected > limits.max_bytes {
            let sql = if keep_pinned {
                "SELECT id, byte_size FROM clips WHERE pinned_at IS NULL ORDER BY last_used_at ASC, id ASC"
            } else {
                "SELECT id, byte_size FROM clips ORDER BY last_used_at ASC, id ASC"
            };
            let mut stmt = conn.prepare_cached(sql)?;
            let rows =
                stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?;
            for row in rows {
                if projected <= limits.max_bytes {
                    break;
                }
                let (id, size) = row?;
                if seen.insert(id) {
                    let bytes = size.max(0) as u64;
                    to_delete.push(id);
                    already_freed = already_freed.saturating_add(bytes);
                    projected = projected.saturating_sub(bytes);
                }
            }
        }
    }

    if to_delete.is_empty() {
        return Ok(PruneExecOutcome {
            deleted_ids: Vec::new(),
            freed_bytes: 0,
        });
    }

    let deleted = delete_clip_ids(conn, data_dir, &to_delete, reclaim)?;
    if deleted == 0 {
        Ok(PruneExecOutcome {
            deleted_ids: Vec::new(),
            freed_bytes: 0,
        })
    } else {
        Ok(PruneExecOutcome {
            deleted_ids: to_delete,
            freed_bytes: already_freed,
        })
    }
}

/// Scans `blobs/` and `thumbs/` and deletes files not referenced by any row in SQLite.
pub(crate) fn exec_cleanup_orphans(
    conn: &Connection,
    data_dir: &Path,
) -> Result<usize, StoreError> {
    let mut referenced_blobs = HashSet::new();
    {
        let mut stmt = conn
            .prepare("SELECT DISTINCT blob_path FROM clip_formats WHERE blob_path IS NOT NULL")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for path in rows {
            referenced_blobs.insert(path?);
        }
    }

    let referenced_thumbs = collect_all_referenced_thumbs(conn)?;
    let mut removed = 0usize;

    // Walk blobs/<prefix>/<sha256> (and any stray files directly inside blobs/).
    let blobs_root = data_dir.join("blobs");
    if blobs_root.is_dir() {
        for entry in fs::read_dir(&blobs_root)? {
            let entry = entry?;
            let entry_path = entry.path();
            if entry_path.is_file() {
                if fs::remove_file(&entry_path).is_ok() {
                    removed += 1;
                }
                continue;
            }
            if !entry_path.is_dir() {
                continue;
            }
            let prefix = entry.file_name();
            for file in fs::read_dir(&entry_path)? {
                let file = file?;
                let file_path = file.path();
                if !file_path.is_file() {
                    continue;
                }
                let rel = format!(
                    "blobs/{}/{}",
                    prefix.to_string_lossy(),
                    file.file_name().to_string_lossy()
                );
                if !referenced_blobs.contains(&rel) && fs::remove_file(&file_path).is_ok() {
                    removed += 1;
                }
            }
            let _ = fs::remove_dir(&entry_path);
        }
    }

    // Walk thumbs/<sha256>.png
    let thumbs_root = data_dir.join("thumbs");
    if thumbs_root.is_dir() {
        for file in fs::read_dir(&thumbs_root)? {
            let file = file?;
            let file_path = file.path();
            if !file_path.is_file() {
                continue;
            }
            let rel = format!("thumbs/{}", file.file_name().to_string_lossy());
            if !referenced_thumbs.contains(&rel) && fs::remove_file(&file_path).is_ok() {
                removed += 1;
            }
        }
    }

    Ok(removed)
}
