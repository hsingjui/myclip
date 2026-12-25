//! Unit and integration tests for SQLite storage and `StoreEngine`.

use std::{
    fs,
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::Connection;
use tempfile::TempDir;

use super::{
    db::StoreEngine,
    schema::{CURRENT_SCHEMA_VERSION, INLINE_BLOB_THRESHOLD},
    types::{
        ClearOptions, ClipFilter, ClipKind, ClipListQuery, NewClip, NewClipFile, NewClipFormat,
        StoreChangeReason, StoreLimits, UpsertOutcome, hash_files, hash_image, hash_rich,
        hash_text, make_files_preview, make_text_preview,
    },
};

fn text_clip(text: &str, ts: i64) -> NewClip {
    NewClip {
        kind: ClipKind::Text,
        hash: hash_text(text),
        preview: make_text_preview(text),
        search_text: text.to_owned(),
        meta: None,
        source_app: Some("com.apple.Notes".to_owned()),
        timestamp_ms: Some(ts),
        formats: vec![NewClipFormat {
            format: "text/plain".to_owned(),
            data: text.as_bytes().to_vec(),
        }],
        files: Vec::new(),
    }
}

fn rich_clip(plain: &str, html: &str, ts: i64) -> NewClip {
    NewClip {
        kind: ClipKind::Rich,
        hash: hash_rich(plain, html),
        preview: make_text_preview(plain),
        search_text: plain.to_owned(),
        meta: None,
        source_app: Some("com.apple.Safari".to_owned()),
        timestamp_ms: Some(ts),
        formats: vec![
            NewClipFormat {
                format: "text/plain".to_owned(),
                data: plain.as_bytes().to_vec(),
            },
            NewClipFormat {
                format: "text/html".to_owned(),
                data: html.as_bytes().to_vec(),
            },
        ],
        files: Vec::new(),
    }
}

fn image_clip(png_bytes: Vec<u8>, thumb_path: Option<&str>, ts: i64) -> NewClip {
    let meta = thumb_path.map(|p| format!(r#"{{"width":100,"height":80,"thumbPath":"{p}"}}"#));
    NewClip {
        kind: ClipKind::Image,
        hash: hash_image(&png_bytes),
        preview: "Image 100×80".to_owned(),
        search_text: "Image 100x80".to_owned(),
        meta,
        source_app: Some("com.apple.Preview".to_owned()),
        timestamp_ms: Some(ts),
        formats: vec![NewClipFormat {
            format: "image/png".to_owned(),
            data: png_bytes,
        }],
        files: Vec::new(),
    }
}

fn files_clip(paths: &[(&str, &str, bool)], ts: i64) -> NewClip {
    let raw_paths: Vec<&str> = paths.iter().map(|(p, _, _)| *p).collect();
    let files: Vec<NewClipFile> = paths
        .iter()
        .map(|(path, name, is_dir)| NewClipFile {
            path: (*path).to_owned(),
            name: (*name).to_owned(),
            is_dir: *is_dir,
            size: if *is_dir { None } else { Some(1234) },
            mtime: Some(ts),
        })
        .collect();
    let search_text = files
        .iter()
        .map(|f| format!("{} {}", f.name, f.path))
        .collect::<Vec<_>>()
        .join("\n");
    NewClip {
        kind: ClipKind::Files,
        hash: hash_files(&raw_paths),
        preview: make_files_preview(&files),
        search_text,
        meta: Some(format!(r#"{{"fileCount":{}}}"#, files.len())),
        source_app: Some("com.apple.finder".to_owned()),
        timestamp_ms: Some(ts),
        formats: Vec::new(),
        files,
    }
}

#[tokio::test]
async fn schema_pragmas_and_idempotent_migration() {
    let dir = TempDir::new().unwrap();
    {
        let engine = StoreEngine::open(dir.path()).unwrap();
        assert_eq!(engine.usage().await.unwrap().count, 0);
    }

    // Re-opening must be idempotent and preserve schema pragmas.
    {
        let _engine = StoreEngine::open(dir.path()).unwrap();
        let conn = Connection::open(dir.path().join("myclip.db")).unwrap();
        let user_version: u32 = conn
            .query_row("PRAGMA user_version;", [], |row| row.get(0))
            .unwrap();
        assert_eq!(user_version, CURRENT_SCHEMA_VERSION);

        let journal_mode: String = conn
            .query_row("PRAGMA journal_mode;", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_mode.to_lowercase(), "wal");

        let auto_vacuum: i64 = conn
            .query_row("PRAGMA auto_vacuum;", [], |row| row.get(0))
            .unwrap();
        assert_eq!(auto_vacuum, 2); // 2 == INCREMENTAL
    }
}

#[tokio::test]
async fn upsert_deduplicates_and_bumps_last_used_at() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();

    let first = engine
        .upsert_clip(text_clip("hello world", 1_000))
        .await
        .unwrap();
    let second = engine
        .upsert_clip(text_clip("second clip", 2_000))
        .await
        .unwrap();

    let UpsertOutcome::Inserted(id1) = first else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(id2) = second else {
        panic!("expected Inserted");
    };

    engine.set_pinned(id1, true).await.unwrap();

    // Copying "hello world" again must deduplicate, bump to top, and preserve pinned state.
    let dedup = engine
        .upsert_clip(text_clip("hello world", 5_000))
        .await
        .unwrap();
    assert_eq!(dedup, UpsertOutcome::Deduplicated(id1));

    let res = engine
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 2);
    assert_eq!(res.items[0].id, id1);
    assert_eq!(res.items[0].last_used_at, 5_000);
    assert!(res.items[0].pinned);
    assert_eq!(res.items[1].id, id2);
}

#[tokio::test]
async fn fts_chinese_substring_and_short_like_fallback() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();

    engine
        .upsert_clip(text_clip("本地优先的剪贴板管理器 MyClip", 1_000))
        .await
        .unwrap();
    engine
        .upsert_clip(text_clip("数据库查询支持中文子串匹配", 2_000))
        .await
        .unwrap();
    engine
        .upsert_clip(text_clip("100% pure_rust \"quoted\" * test", 3_000))
        .await
        .unwrap();

    // >= 3 Chinese chars: FTS5 trigram substring match.
    let res = engine
        .list(ClipListQuery {
            query: Some("剪贴板".to_owned()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 1);
    assert!(res.items[0].preview.contains("剪贴板管理器"));

    let res = engine
        .list(ClipListQuery {
            query: Some("中文子串".to_owned()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 1);
    assert!(res.items[0].preview.contains("数据库查询"));

    // >= 3 ASCII chars with FTS special punctuation must not cause FTS syntax errors.
    let res = engine
        .list(ClipListQuery {
            query: Some("\"quoted\" *".to_owned()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 1);
    assert!(res.items[0].preview.contains("pure_rust"));

    // 1-2 chars: LIKE fallback (Chinese 2 chars).
    let res = engine
        .list(ClipListQuery {
            query: Some("数据".to_owned()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 1);
    assert!(res.items[0].preview.contains("数据库查询"));

    // 1-2 chars with LIKE wildcards (`%`, `_`) must be escaped literally.
    let res = engine
        .list(ClipListQuery {
            query: Some("0%".to_owned()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 1);
    assert!(res.items[0].preview.contains("100%"));

    let res = engine
        .list(ClipListQuery {
            query: Some("e_".to_owned()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 1);
    assert!(res.items[0].preview.contains("pure_rust"));
}

#[tokio::test]
async fn filtering_and_pagination() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();

    let mut ids = Vec::new();
    for i in 0..15 {
        let out = engine
            .upsert_clip(text_clip(&format!("item number {i:02}"), 1_000 + i as i64))
            .await
            .unwrap();
        if let UpsertOutcome::Inserted(id) = out {
            ids.push(id);
        }
    }
    let UpsertOutcome::Inserted(rich_id) = engine
        .upsert_clip(rich_clip("bold text", "<b>bold text</b>", 2_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(files_id) = engine
        .upsert_clip(
            files_clip(
                &[
                    ("/tmp/report.pdf", "report.pdf", false),
                    ("/tmp/docs", "docs", true),
                ],
                2_100,
            ),
            // newest
        )
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };

    // Pin an older item; ordering must still be strictly by last_used_at DESC.
    engine.set_pinned(ids[0], true).await.unwrap();

    let page1 = engine
        .list(ClipListQuery {
            limit: 10,
            offset: Some(0),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page1.total, 17);
    assert_eq!(page1.items.len(), 10);
    assert_eq!(page1.items[0].id, files_id);
    assert_eq!(page1.items[0].preview, "report.pdf 等 2 项");
    assert_eq!(page1.items[1].id, rich_id);

    let page2 = engine
        .list(ClipListQuery {
            limit: 10,
            offset: Some(10),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page2.total, 17);
    assert_eq!(page2.items.len(), 7);
    assert_eq!(page2.items.last().unwrap().id, ids[0]);
    assert!(page2.items.last().unwrap().pinned);

    // Filter by pinned, rich, files.
    let pinned = engine
        .list(ClipListQuery {
            filter: Some(ClipFilter::Pinned),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(pinned.total, 1);
    assert_eq!(pinned.items[0].id, ids[0]);

    let text = engine
        .list(ClipListQuery {
            filter: Some(ClipFilter::Text),
            limit: 50,
            ..Default::default()
        })
        .await
        .unwrap();
    // 15 plain text clips + 1 rich clip = 16; excludes image/files clips.
    assert_eq!(text.total, 16);
    assert!(
        text.items
            .iter()
            .any(|item| item.id == rich_id && item.kind == ClipKind::Rich)
    );
    assert!(
        text.items
            .iter()
            .any(|item| item.id == ids[0] && item.kind == ClipKind::Text)
    );
    assert!(
        text.items
            .iter()
            .all(|item| matches!(item.kind, ClipKind::Text | ClipKind::Rich))
    );

    let rich = engine
        .list(ClipListQuery {
            filter: Some(ClipFilter::Rich),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(rich.total, 1);
    assert_eq!(rich.items[0].id, rich_id);
    assert_eq!(rich.items[0].kind, ClipKind::Rich);

    let files = engine
        .list(ClipListQuery {
            filter: Some(ClipFilter::Files),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(files.total, 1);
    assert_eq!(files.items[0].id, files_id);
    let stored_files = engine.get_files(files_id).await.unwrap();
    assert_eq!(stored_files.len(), 2);
    assert_eq!(stored_files[0].name, "report.pdf");
    assert!(!stored_files[0].is_dir);
    assert_eq!(stored_files[1].name, "docs");
    assert!(stored_files[1].is_dir);
    assert_eq!(stored_files[1].size, None);
}

#[tokio::test]
async fn cascade_delete_fts_sync_and_blob_refcounting() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();

    // Large payload (> 64 KB) goes to blobs/ and is content-addressed.
    let big_body = "X".repeat(INLINE_BLOB_THRESHOLD + 1024);
    let clip1 = NewClip {
        kind: ClipKind::Rich,
        hash: hash_rich("alpha unique phrase", &big_body),
        preview: "alpha unique phrase".to_owned(),
        search_text: "alpha unique phrase".to_owned(),
        meta: None,
        source_app: None,
        timestamp_ms: Some(1_000),
        formats: vec![
            NewClipFormat {
                format: "text/plain".to_owned(),
                data: b"alpha unique phrase".to_vec(),
            },
            NewClipFormat {
                format: "text/html".to_owned(),
                data: big_body.as_bytes().to_vec(),
            },
        ],
        files: Vec::new(),
    };
    let clip2 = NewClip {
        kind: ClipKind::Rich,
        hash: hash_rich("beta different phrase", &big_body),
        preview: "beta different phrase".to_owned(),
        search_text: "beta different phrase".to_owned(),
        meta: None,
        source_app: None,
        timestamp_ms: Some(2_000),
        formats: vec![
            NewClipFormat {
                format: "text/plain".to_owned(),
                data: b"beta different phrase".to_vec(),
            },
            NewClipFormat {
                format: "text/html".to_owned(),
                data: big_body.as_bytes().to_vec(),
            },
        ],
        files: Vec::new(),
    };

    let UpsertOutcome::Inserted(id1) = engine.upsert_clip(clip1).await.unwrap() else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(id2) = engine.upsert_clip(clip2).await.unwrap() else {
        panic!("expected Inserted");
    };

    let formats1 = engine.get_formats(id1).await.unwrap();
    let html_fmt = formats1.iter().find(|f| f.format == "text/html").unwrap();
    let blob_rel = html_fmt.blob_path.clone().expect("expected blob_path");
    assert!(dir.path().join(&blob_rel).exists());
    assert_eq!(html_fmt.data, big_body.as_bytes());

    // Delete clip1: shared blob must remain on disk because clip2 still references it.
    engine.remove(id1).await.unwrap();
    assert!(dir.path().join(&blob_rel).exists());
    assert!(engine.get_formats(id1).await.unwrap().is_empty());

    // FTS trigger must have removed clip1's search_text.
    let fts_res = engine
        .list(ClipListQuery {
            query: Some("alpha unique".to_owned()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(fts_res.total, 0);

    // Delete clip2: now blob has zero references and must be removed from disk.
    engine.remove(id2).await.unwrap();
    assert!(!dir.path().join(&blob_rel).exists());

    // Verify files cascade delete too.
    let UpsertOutcome::Inserted(fid) = engine
        .upsert_clip(files_clip(&[("/tmp/a.txt", "a.txt", false)], 3_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    assert_eq!(engine.get_files(fid).await.unwrap().len(), 1);
    engine.remove(fid).await.unwrap();
    assert!(engine.get_files(fid).await.unwrap().is_empty());
}

#[tokio::test]
async fn clear_with_since_and_keep_pinned() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();

    let UpsertOutcome::Inserted(old_id) = engine
        .upsert_clip(text_clip("old item", 1_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(pinned_recent_id) = engine
        .upsert_clip(text_clip("pinned recent", 5_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(_unpinned_recent_id) = engine
        .upsert_clip(text_clip("unpinned recent", 6_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };

    engine.set_pinned(pinned_recent_id, true).await.unwrap();

    // Clear recent (>= 4000) while keeping pinned.
    engine
        .clear(ClearOptions {
            since: Some(4_000),
            keep_pinned: true,
        })
        .await
        .unwrap();

    let res = engine
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 2);
    let remaining_ids: Vec<i64> = res.items.iter().map(|i| i.id).collect();
    assert_eq!(remaining_ids, vec![pinned_recent_id, old_id]);

    // Clear everything including pinned.
    engine
        .clear(ClearOptions {
            since: None,
            keep_pinned: false,
        })
        .await
        .unwrap();
    let usage = engine.usage().await.unwrap();
    assert_eq!(usage.count, 0);
    assert_eq!(usage.bytes, 0);
}

#[tokio::test]
async fn limits_pruning_exempts_pinned_and_rejects_oversized_image() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let old = now - 40 * 86_400_000i64;

    let UpsertOutcome::Inserted(pinned_old) = engine
        .upsert_clip(text_clip("pinned old item", old))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    engine.set_pinned(pinned_old, true).await.unwrap();

    engine
        .upsert_clip(text_clip("expired unpinned", old))
        .await
        .unwrap();
    engine
        .upsert_clip(text_clip("recent 1", now - 3_000))
        .await
        .unwrap();
    engine
        .upsert_clip(text_clip("recent 2", now - 2_000))
        .await
        .unwrap();
    engine
        .upsert_clip(text_clip("recent 3", now - 1_000))
        .await
        .unwrap();

    // Apply limits: maxAgeDays = 30, maxCount = 2, maxImageBytes = 100.
    // set_limits immediately prunes expired and excess unpinned items.
    engine
        .set_limits(StoreLimits {
            max_age_days: Some(30),
            max_count: 2,
            max_bytes: 1024 * 1024,
            max_image_bytes: 100,
        })
        .await
        .unwrap();

    let res = engine
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    // Pinned old item + 2 newest unpinned items remain.
    assert_eq!(res.total, 3);
    assert_eq!(res.items[0].preview, "recent 3");
    assert_eq!(res.items[1].preview, "recent 2");
    assert_eq!(res.items[2].id, pinned_old);

    // Oversized image (> 100 bytes) is skipped.
    let skipped = engine
        .upsert_clip(image_clip(vec![0u8; 256], None, now + 1_000))
        .await
        .unwrap();
    assert_eq!(skipped, UpsertOutcome::Skipped);
}

#[tokio::test]
async fn max_bytes_limit_evicts_oldest_unpinned_and_touch_used_updates_stats() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    let UpsertOutcome::Inserted(id1) = engine
        .upsert_clip(text_clip(&"a".repeat(50), now - 3_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(id2) = engine
        .upsert_clip(text_clip(&"b".repeat(50), now - 2_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(id3) = engine
        .upsert_clip(text_clip(&"c".repeat(50), now - 1_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };

    // Touching id1 bumps its last_used_at and increments use_count, making id2 the oldest.
    engine.touch_used(id1, Some(now)).await.unwrap();
    let touched = engine.get_clip(id1).await.unwrap().unwrap();
    assert_eq!(touched.use_count, 1);
    assert_eq!(touched.last_used_at, now);

    // Enforce max_bytes = 100 -> id2 (oldest) should be evicted; id1 and id3 remain.
    engine
        .set_limits(StoreLimits {
            max_age_days: None,
            max_count: 100,
            max_bytes: 100,
            max_image_bytes: 0,
        })
        .await
        .unwrap();

    let res = engine
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 2);
    let ids: Vec<i64> = res.items.iter().map(|c| c.id).collect();
    assert_eq!(ids, vec![id1, id3]);
    assert!(engine.get_clip(id2).await.unwrap().is_none());
}

#[tokio::test]
async fn concurrent_reads_and_writes_in_wal_mode() {
    let dir = TempDir::new().unwrap();
    let engine = std::sync::Arc::new(StoreEngine::open(dir.path()).unwrap());

    let mut tasks = Vec::new();
    for i in 0..20 {
        let eng = std::sync::Arc::clone(&engine);
        tasks.push(tokio::spawn(async move {
            eng.upsert_clip(text_clip(&format!("concurrent entry {i:02}"), 10_000 + i))
                .await
                .unwrap();
            let _ = eng
                .list(ClipListQuery {
                    query: Some("concurrent".to_owned()),
                    limit: 10,
                    ..Default::default()
                })
                .await
                .unwrap();
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }

    let usage = engine.usage().await.unwrap();
    assert_eq!(usage.count, 20);
}

#[tokio::test]
async fn paused_skips_upserts_and_orphan_cleanup_removes_unreferenced_files() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();

    engine.set_paused(true);
    assert!(engine.is_paused());
    let skipped = engine
        .upsert_clip(text_clip("should not save", 1_000))
        .await
        .unwrap();
    assert_eq!(skipped, UpsertOutcome::Skipped);
    assert_eq!(engine.usage().await.unwrap().count, 0);

    engine.set_paused(false);

    // Create a referenced thumbnail and an orphan blob + orphan thumbnail.
    let active_thumb = "thumbs/active.png";
    fs::write(dir.path().join(active_thumb), b"png").unwrap();
    fs::write(dir.path().join("thumbs/orphan.png"), b"old").unwrap();
    fs::create_dir_all(dir.path().join("blobs/ff")).unwrap();
    fs::write(dir.path().join("blobs/ff/orphan_hash"), b"junk").unwrap();

    engine
        .upsert_clip(image_clip(vec![1, 2, 3, 4], Some(active_thumb), 2_000))
        .await
        .unwrap();

    let cleaned = engine.cleanup_orphan_files().await.unwrap();
    assert_eq!(cleaned, 2);
    assert!(dir.path().join(active_thumb).exists());
    assert!(!dir.path().join("thumbs/orphan.png").exists());
    assert!(!dir.path().join("blobs/ff/orphan_hash").exists());
}

#[tokio::test]
async fn change_events_emitted_on_mutations() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();
    let mut rx = engine.subscribe_changes();

    let UpsertOutcome::Inserted(id) = engine
        .upsert_clip(text_clip("event test", 1_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    let ev = rx.recv().await.unwrap();
    assert_eq!(ev.reason, StoreChangeReason::Upsert);
    assert_eq!(ev.clip_id, Some(id));

    engine.set_pinned(id, true).await.unwrap();
    let ev = rx.recv().await.unwrap();
    assert_eq!(ev.reason, StoreChangeReason::Pin);
    assert_eq!(ev.clip_id, Some(id));

    engine.remove(id).await.unwrap();
    let ev = rx.recv().await.unwrap();
    assert_eq!(ev.reason, StoreChangeReason::Remove);
    assert_eq!(ev.clip_id, Some(id));
}

#[tokio::test]
async fn dedup_upsert_does_not_write_orphan_blobs() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();

    let first = rich_clip("hello rich", "<b>hello rich</b>", 1_000);
    let hash = first.hash.clone();
    let UpsertOutcome::Inserted(id) = engine.upsert_clip(first).await.unwrap() else {
        panic!("expected Inserted");
    };

    // Duplicate hash carrying a large auxiliary format (> 64 KB) must deduplicate
    // without writing any unreferenced blob files to disk.
    let dup = NewClip {
        kind: ClipKind::Rich,
        hash,
        preview: "hello rich".to_owned(),
        search_text: "hello rich".to_owned(),
        meta: None,
        source_app: Some("com.apple.TextEdit".to_owned()),
        timestamp_ms: Some(2_000),
        formats: vec![
            NewClipFormat {
                format: "text/plain".to_owned(),
                data: b"hello rich".to_vec(),
            },
            NewClipFormat {
                format: "text/rtf".to_owned(),
                data: vec![b'R'; INLINE_BLOB_THRESHOLD + 512],
            },
        ],
        files: Vec::new(),
    };
    let outcome = engine.upsert_clip(dup).await.unwrap();
    assert_eq!(outcome, UpsertOutcome::Deduplicated(id));
    assert_eq!(engine.cleanup_orphan_files().await.unwrap(), 0);
}

#[tokio::test]
async fn deliver_changes_exits_when_stopped_before_first_poll() {
    use std::rc::Rc;
    use tokio::sync::{broadcast, oneshot};

    let changes = Rc::new(super::StoreChanges::default());
    let (_tx, rx) = broadcast::channel(4);
    let (stop_tx, stop_rx) = oneshot::channel();

    // Signal stop synchronously before the delivery future is ever polled.
    let _ = stop_tx.send(());
    super::deliver_changes(Rc::downgrade(&changes), rx, stop_rx).await;
}

#[tokio::test]
async fn startup_runs_orphan_gc_and_retention_age_cleanup() {
    let dir = TempDir::new().unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let old = now - 45 * 86_400_000i64;

    let (pinned_old_id, recent_id, active_blob_rel);
    {
        let engine = StoreEngine::open(dir.path()).unwrap();
        let UpsertOutcome::Inserted(p_id) = engine
            .upsert_clip(text_clip("pinned old startup", old))
            .await
            .unwrap()
        else {
            panic!("expected Inserted");
        };
        engine.set_pinned(p_id, true).await.unwrap();
        pinned_old_id = p_id;

        // upsert_clip does not check age, so this expired unpinned clip persists until reopen.
        engine
            .upsert_clip(text_clip("expired unpinned startup", old))
            .await
            .unwrap();

        let big_text = "Z".repeat(INLINE_BLOB_THRESHOLD + 256);
        let UpsertOutcome::Inserted(r_id) = engine
            .upsert_clip(text_clip(&big_text, now - 1_000))
            .await
            .unwrap()
        else {
            panic!("expected Inserted");
        };
        recent_id = r_id;
        let formats = engine.get_formats(recent_id).await.unwrap();
        active_blob_rel = formats[0].blob_path.clone().expect("expected blob_path");
    }

    // Plant crash-leftover orphan files before reopening.
    fs::create_dir_all(dir.path().join("blobs/ee")).unwrap();
    fs::write(dir.path().join("blobs/ee/orphan_blob"), b"stale").unwrap();
    fs::write(dir.path().join("blobs/ee/orphan.tmp.123"), b"partial").unwrap();
    fs::write(dir.path().join("blobs/stray_file"), b"stray").unwrap();
    fs::write(dir.path().join("thumbs/orphan_thumb.png"), b"thumb").unwrap();

    // Reopening must run startup orphan GC and age pruning automatically.
    let engine = StoreEngine::open(dir.path()).unwrap();
    let res = engine
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    let ids: Vec<i64> = res.items.iter().map(|c| c.id).collect();
    assert_eq!(ids, vec![recent_id, pinned_old_id]);

    assert!(dir.path().join(&active_blob_rel).exists());
    assert!(!dir.path().join("blobs/ee/orphan_blob").exists());
    assert!(!dir.path().join("blobs/ee/orphan.tmp.123").exists());
    assert!(!dir.path().join("blobs/ee").exists());
    assert!(!dir.path().join("blobs/stray_file").exists());
    assert!(!dir.path().join("thumbs/orphan_thumb.png").exists());
}

#[tokio::test]
async fn cleanup_deferred_while_picker_open_and_flushes_on_close() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    engine
        .set_limits(StoreLimits {
            max_age_days: None,
            max_count: 2,
            max_bytes: 0,
            max_image_bytes: 0,
        })
        .await
        .unwrap();

    // Defer automatic cleanup while picker window is open.
    engine.set_cleanup_deferred(true);
    assert!(engine.is_cleanup_deferred());

    for i in 0..4 {
        engine
            .upsert_clip(text_clip(&format!("deferred item {i}"), now + i))
            .await
            .unwrap();
    }

    // All 4 items remain visible while deferred.
    assert_eq!(engine.usage().await.unwrap().count, 4);

    // Resume cleanup and flush deferred prune.
    engine.set_cleanup_deferred(false);
    assert!(!engine.is_cleanup_deferred());
    let _ = engine.flush_deferred_cleanup().await.unwrap();

    let res = engine
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 2);
    assert_eq!(res.items[0].preview, "deferred item 3");
    assert_eq!(res.items[1].preview, "deferred item 2");
}

#[tokio::test]
async fn periodic_age_cleanup_runs_on_interval_and_exempts_pinned() {
    use std::time::Duration;

    let dir = TempDir::new().unwrap();
    let engine =
        StoreEngine::open_with_cleanup_interval(dir.path(), Duration::from_millis(50)).unwrap();
    let mut rx = engine.subscribe_changes();

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let old = now - 40 * 86_400_000i64;

    let UpsertOutcome::Inserted(pinned_id) = engine
        .upsert_clip(text_clip("pinned survives periodic", old))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    engine.set_pinned(pinned_id, true).await.unwrap();

    engine
        .upsert_clip(text_clip("expired pruned periodically", old))
        .await
        .unwrap();

    // Wait for the periodic age cleanup to emit a Prune event.
    let pruned_event = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let ev = rx.recv().await.unwrap();
            if ev.reason == StoreChangeReason::Prune {
                return ev;
            }
        }
    })
    .await
    .expect("periodic age cleanup should emit Prune event");
    assert_eq!(pruned_event.reason, StoreChangeReason::Prune);

    let res = engine
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 1);
    assert_eq!(res.items[0].id, pinned_id);
}

#[tokio::test]
async fn max_bytes_limit_exempts_pinned_even_when_pinned_exceeds_budget() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    let UpsertOutcome::Inserted(pinned_id) = engine
        .upsert_clip(text_clip(&"P".repeat(200), now - 3_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    engine.set_pinned(pinned_id, true).await.unwrap();

    engine
        .upsert_clip(text_clip(&"U".repeat(60), now - 2_000))
        .await
        .unwrap();
    engine
        .upsert_clip(text_clip(&"V".repeat(60), now - 1_000))
        .await
        .unwrap();

    engine
        .set_limits(StoreLimits {
            max_age_days: None,
            max_count: 100,
            max_bytes: 150,
            max_image_bytes: 0,
        })
        .await
        .unwrap();

    let res = engine
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.total, 1);
    assert_eq!(res.items[0].id, pinned_id);
}

#[tokio::test]
async fn bulk_cleanup_reclaims_freelist_and_truncates_wal() {
    let dir = TempDir::new().unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    {
        let engine = StoreEngine::open(dir.path()).unwrap();
        for i in 0..30 {
            let payload = format!("item-{i:02}-{}", "X".repeat(4096));
            engine
                .upsert_clip(text_clip(&payload, now + i))
                .await
                .unwrap();
        }

        engine
            .clear(ClearOptions {
                since: None,
                keep_pinned: false,
            })
            .await
            .unwrap();
        assert_eq!(engine.usage().await.unwrap().count, 0);
    }

    let conn = Connection::open(dir.path().join("myclip.db")).unwrap();
    let auto_vacuum: i64 = conn
        .query_row("PRAGMA auto_vacuum;", [], |row| row.get(0))
        .unwrap();
    assert_eq!(auto_vacuum, 2); // INCREMENTAL

    let freelist: i64 = conn
        .query_row("PRAGMA freelist_count;", [], |row| row.get(0))
        .unwrap();
    assert_eq!(freelist, 0);

    let wal_path = dir.path().join("myclip.db-wal");
    if wal_path.exists() {
        assert_eq!(fs::metadata(&wal_path).unwrap().len(), 0);
    }
}

#[test]
fn resolve_data_dir_works_outside_reactive_runtime() {
    let dir = super::resolve_data_dir();
    assert!(!dir.as_os_str().is_empty());
}

#[tokio::test]
async fn startup_honors_persisted_limits_and_does_not_prune_longer_retention() {
    let dir = TempDir::new().unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let forty_five_days_ago = now - 45 * 86_400_000i64;

    let clip_id;
    {
        let engine = StoreEngine::open(dir.path()).unwrap();
        engine
            .set_limits(StoreLimits {
                max_age_days: Some(90),
                max_count: 5000,
                max_bytes: 5 * 1024 * 1024 * 1024,
                max_image_bytes: 50 * 1024 * 1024,
            })
            .await
            .unwrap();

        let UpsertOutcome::Inserted(id) = engine
            .upsert_clip(text_clip(
                "45-day clip survives restart",
                forty_five_days_ago,
            ))
            .await
            .unwrap()
        else {
            panic!("expected Inserted");
        };
        clip_id = id;
    }

    // Reopen: startup age pruning must use persisted 90-day limit rather than default 30-day limit.
    let engine = StoreEngine::open(dir.path()).unwrap();
    assert_eq!(engine.limits().max_age_days, Some(90));
    assert_eq!(engine.limits().max_count, 5000);
    assert!(engine.get_clip(clip_id).await.unwrap().is_some());
}

#[tokio::test]
async fn blocking_upsert_respects_deferred_cleanup_while_picker_open() {
    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    engine
        .set_limits(StoreLimits {
            max_age_days: None,
            max_count: 1,
            max_bytes: 0,
            max_image_bytes: 0,
        })
        .await
        .unwrap();

    engine.set_cleanup_deferred(true);
    engine
        .upsert_clip_blocking(text_clip("blocking 1", now))
        .unwrap();
    engine
        .upsert_clip_blocking(text_clip("blocking 2", now + 1))
        .unwrap();
    assert_eq!(engine.usage().await.unwrap().count, 2);

    engine.set_cleanup_deferred(false);
    let _ = engine.flush_deferred_cleanup().await.unwrap();
    assert_eq!(engine.usage().await.unwrap().count, 1);
}

#[tokio::test]
async fn capture_options_persist_control_dedup_and_touch_emits_touch_reason() {
    use super::CaptureOptions;

    let dir = TempDir::new().unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    let clip_id = {
        let engine = StoreEngine::open(dir.path()).unwrap();
        let mut rx = engine.subscribe_changes();

        engine.set_capture_options(CaptureOptions {
            save_images: false,
            save_files: false,
            auto_deduplicate: false,
            privacy_filter: false,
        });

        let UpsertOutcome::Inserted(id1) = engine
            .upsert_clip(text_clip("duplicate text", now))
            .await
            .unwrap()
        else {
            panic!("expected first Inserted");
        };
        let UpsertOutcome::Inserted(id2) = engine
            .upsert_clip(text_clip("duplicate text", now + 10))
            .await
            .unwrap()
        else {
            panic!("expected second Inserted when auto_deduplicate is false");
        };
        assert_ne!(id1, id2);
        assert_eq!(engine.usage().await.unwrap().count, 2);

        // Drain the two Upsert events, then verify touch_used emits Touch rather than Upsert.
        assert_eq!(rx.recv().await.unwrap().reason, StoreChangeReason::Upsert);
        assert_eq!(rx.recv().await.unwrap().reason, StoreChangeReason::Upsert);
        engine.touch_used(id1, Some(now + 20)).await.unwrap();
        let touch_event = rx.recv().await.unwrap();
        assert_eq!(touch_event.reason, StoreChangeReason::Touch);
        assert_eq!(touch_event.clip_id, Some(id1));
        id1
    };

    // Reopening preserves persisted capture options.
    let reopened = StoreEngine::open(dir.path()).unwrap();
    assert_eq!(
        reopened.capture_options(),
        CaptureOptions {
            save_images: false,
            save_files: false,
            auto_deduplicate: false,
            privacy_filter: false,
        }
    );
    assert!(reopened.get_clip(clip_id).await.unwrap().is_some());
}

#[tokio::test]
async fn schema_v3_migrates_to_v4_and_backfills_thumb_path() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("myclip.db");
    fs::create_dir_all(dir.path().join("thumbs")).unwrap();
    let thumb_file = dir.path().join("thumbs").join("legacy_v3.png");
    fs::write(&thumb_file, b"fake-png-thumb").unwrap();

    // Create a minimal v3 database without the `thumb_path` column.
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "
            CREATE TABLE clips (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                hash TEXT NOT NULL,
                preview TEXT NOT NULL,
                search_text TEXT NOT NULL,
                search_pinyin TEXT NOT NULL DEFAULT '',
                byte_size INTEGER NOT NULL,
                meta TEXT,
                source_app TEXT,
                created_at INTEGER NOT NULL,
                last_used_at INTEGER NOT NULL,
                use_count INTEGER NOT NULL DEFAULT 0,
                pinned_at INTEGER
            );
            CREATE TABLE clip_formats (
                clip_id INTEGER NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
                format TEXT NOT NULL,
                data BLOB,
                blob_path TEXT,
                size INTEGER NOT NULL,
                PRIMARY KEY (clip_id, format)
            );
            CREATE TABLE clip_files (
                clip_id INTEGER NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
                idx INTEGER NOT NULL,
                path TEXT NOT NULL,
                name TEXT NOT NULL,
                is_dir INTEGER NOT NULL,
                size INTEGER,
                mtime INTEGER,
                PRIMARY KEY (clip_id, idx)
            );
            PRAGMA user_version = 3;
            ",
        )
        .unwrap();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        conn.execute(
            "INSERT INTO clips (kind, hash, preview, search_text, search_pinyin, byte_size, meta, created_at, last_used_at)
             VALUES ('image', 'img:legacy', '100x100', 'image 100x100', '', 14, '{\"thumbPath\":\"thumbs/legacy_v3.png\"}', ?1, ?1)",
            rusqlite::params![now],
        )
        .unwrap();
    }

    let engine = StoreEngine::open(dir.path()).unwrap();
    // Referenced thumbnail must survive startup orphan GC thanks to backfilled `thumb_path`.
    assert!(thumb_file.exists());
    let conn = Connection::open(&db_path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, i64::from(CURRENT_SCHEMA_VERSION));
    let backfilled: Option<String> = conn
        .query_row("SELECT thumb_path FROM clips LIMIT 1", [], |r| r.get(0))
        .unwrap();
    assert_eq!(backfilled.as_deref(), Some("thumbs/legacy_v3.png"));
    drop(engine);
}

#[tokio::test]
async fn hot_cache_matches_sqlite_across_search_pin_dedup_touch_and_eviction() {
    let dir = TempDir::new().unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    let live_results = {
        let engine = StoreEngine::open(dir.path()).unwrap();
        engine
            .set_limits(StoreLimits {
                max_age_days: Some(30),
                max_count: 4,
                max_bytes: 1024 * 1024,
                max_image_bytes: 1024 * 1024,
            })
            .await
            .unwrap();

        let UpsertOutcome::Inserted(id_pinned) = engine
            .upsert_clip(text_clip("性能优化核心文档 Rust", now))
            .await
            .unwrap()
        else {
            panic!("expected insert");
        };
        engine.set_pinned(id_pinned, true).await.unwrap();

        for i in 1..=6 {
            engine
                .upsert_clip(text_clip(
                    &format!("项目开发记录 #{i} 剪贴板测试"),
                    now + i * 1000,
                ))
                .await
                .unwrap();
        }
        // Dedup bump an existing entry and touch another.
        engine
            .upsert_clip(text_clip("项目开发记录 #4 剪贴板测试", now + 9000))
            .await
            .unwrap();
        engine
            .touch_used(id_pinned, Some(now + 10_000))
            .await
            .unwrap();

        let all = engine
            .list(ClipListQuery {
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap();
        let q1 = engine
            .list(ClipListQuery {
                query: Some("项".to_owned()),
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap();
        let q_py = engine
            .list(ClipListQuery {
                query: Some("xn".to_owned()),
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap();
        let q_case = engine
            .list(ClipListQuery {
                query: Some("rust".to_owned()),
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap();
        let pinned = engine
            .list(ClipListQuery {
                filter: Some(ClipFilter::Pinned),
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap();
        let usage = engine.usage().await.unwrap();
        // 1 pinned + 4 unpinned kept after max_count=4 eviction.
        assert_eq!(all.total, 5);
        assert_eq!(pinned.total, 1);
        assert_eq!(q_py.total, 1);
        assert_eq!(q_case.total, 1);
        assert_eq!(all.items[0].id, id_pinned);
        assert_eq!(all.items[0].use_count, 1);
        (all, q1, q_py, q_case, pinned, usage)
    };

    // Reopen fresh from SQLite and verify every query matches the live HotCache output exactly.
    let reopened = StoreEngine::open(dir.path()).unwrap();
    assert_eq!(
        reopened
            .list(ClipListQuery {
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap(),
        live_results.0
    );
    assert_eq!(
        reopened
            .list(ClipListQuery {
                query: Some("项".to_owned()),
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap(),
        live_results.1
    );
    assert_eq!(
        reopened
            .list(ClipListQuery {
                query: Some("xn".to_owned()),
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap(),
        live_results.2
    );
    assert_eq!(
        reopened
            .list(ClipListQuery {
                query: Some("rust".to_owned()),
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap(),
        live_results.3
    );
    assert_eq!(
        reopened
            .list(ClipListQuery {
                filter: Some(ClipFilter::Pinned),
                limit: 20,
                ..Default::default()
            })
            .await
            .unwrap(),
        live_results.4
    );
    assert_eq!(reopened.usage().await.unwrap(), live_results.5);
}

#[tokio::test]
async fn schema_v4_rewrites_legacy_image_hashes_so_recopies_deduplicate() {
    let dir = TempDir::new().unwrap();
    let png_bytes = vec![7u8, 8, 9, 10];
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let clip_id = {
        let engine = StoreEngine::open(dir.path()).unwrap();
        match engine
            .upsert_clip(image_clip(png_bytes.clone(), None, now))
            .await
            .unwrap()
        {
            UpsertOutcome::Inserted(id) => id,
            other => panic!("expected insert, got {other:?}"),
        }
    };

    // Downgrade to a v4 database holding the pre-`img:` image hash format.
    {
        let conn = Connection::open(dir.path().join("myclip.db")).unwrap();
        conn.execute(
            "UPDATE clips SET hash = 'legacy-image-digest' WHERE id = ?1",
            [clip_id],
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 4).unwrap();
    }

    let reopened = StoreEngine::open(dir.path()).unwrap();
    let conn = Connection::open(dir.path().join("myclip.db")).unwrap();
    let hash: String = conn
        .query_row("SELECT hash FROM clips WHERE id = ?1", [clip_id], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(hash, hash_image(&png_bytes));
    assert_eq!(
        reopened
            .upsert_clip(image_clip(png_bytes, None, now + 1_000))
            .await
            .unwrap(),
        UpsertOutcome::Deduplicated(clip_id)
    );
}

#[tokio::test]
async fn prune_with_options_respects_keep_pinned_and_image_size_limit_and_cleans_orphans() {
    use super::{CaptureOptions, PruneOptions};

    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let old = now - 40 * 86_400_000i64;

    // Start with unlimited limits so all fixtures stay in the store until manual prune.
    engine
        .set_limits(StoreLimits {
            max_age_days: None,
            max_count: 0,
            max_bytes: 0,
            max_image_bytes: 0,
        })
        .await
        .unwrap();

    let UpsertOutcome::Inserted(pinned_old) = engine
        .upsert_clip(text_clip("pinned expired", old))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    engine.set_pinned(pinned_old, true).await.unwrap();

    let UpsertOutcome::Inserted(pinned_big_img) = engine
        .upsert_clip(image_clip(vec![9u8; 300], None, now - 4_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    engine.set_pinned(pinned_big_img, true).await.unwrap();

    let UpsertOutcome::Inserted(unpinned_big_img) = engine
        .upsert_clip(image_clip(vec![5u8; 250], None, now - 3_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };

    let UpsertOutcome::Inserted(recent_1) = engine
        .upsert_clip(text_clip("recent 1", now - 2_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(recent_2) = engine
        .upsert_clip(text_clip("recent 2", now - 1_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };

    // Write an orphan file so manual prune reports orphan cleanup as well.
    let orphan_thumb = dir.path().join("thumbs").join("orphan-manual.png");
    fs::write(&orphan_thumb, b"orphan").unwrap();

    // Update limits: keep max 2 clips, 30 days retention, 100 bytes max image.
    // set_limits itself does not prune existing oversized images or pinned items.
    engine
        .set_limits(StoreLimits {
            max_age_days: Some(30),
            max_count: 2,
            max_bytes: 1024 * 1024,
            max_image_bytes: 100,
        })
        .await
        .unwrap();

    // set_limits already evicted unpinned_big_img via max_count (recent_1 and recent_2 are newer).
    assert!(engine.get_clip(unpinned_big_img).await.unwrap().is_none());
    assert!(engine.get_clip(pinned_old).await.unwrap().is_some());
    assert!(engine.get_clip(pinned_big_img).await.unwrap().is_some());
    assert!(engine.get_clip(recent_1).await.unwrap().is_some());
    assert!(engine.get_clip(recent_2).await.unwrap().is_some());

    // Manual prune with keep_pinned = true preserves both pinned items and cleans orphan files.
    let keep_res = engine
        .prune_with_options(PruneOptions { keep_pinned: true }, Some(now))
        .await
        .unwrap();
    assert_eq!(keep_res.removed_clips, 0);
    assert_eq!(keep_res.removed_orphans, 1);
    assert!(!orphan_thumb.exists());
    assert!(engine.get_clip(pinned_old).await.unwrap().is_some());
    assert!(engine.get_clip(pinned_big_img).await.unwrap().is_some());

    // When save_images is false, max_image_bytes is skipped during manual prune,
    // so only pinned_old (expired) + max_count/max_bytes apply.
    engine.set_capture_options(CaptureOptions {
        save_images: false,
        save_files: true,
        auto_deduplicate: true,
        privacy_filter: true,
    });
    // Temporarily raise max_count so pinned_big_img would only be pruned if image limit ran.
    engine
        .set_limits(StoreLimits {
            max_age_days: Some(30),
            max_count: 10,
            max_bytes: 1024 * 1024,
            max_image_bytes: 100,
        })
        .await
        .unwrap();

    let no_img_res = engine
        .prune_with_options(PruneOptions { keep_pinned: false }, Some(now))
        .await
        .unwrap();
    assert_eq!(no_img_res.removed_clips, 1);
    assert!(engine.get_clip(pinned_old).await.unwrap().is_none());
    assert!(engine.get_clip(pinned_big_img).await.unwrap().is_some());

    // Re-enable save_images: manual prune with keep_pinned = false now also removes pinned_big_img.
    engine.set_capture_options(CaptureOptions {
        save_images: true,
        save_files: true,
        auto_deduplicate: true,
        privacy_filter: true,
    });
    let img_res = engine
        .prune_with_options(PruneOptions { keep_pinned: false }, Some(now))
        .await
        .unwrap();
    assert_eq!(img_res.removed_clips, 1);
    assert_eq!(img_res.freed_bytes, 300);
    assert!(engine.get_clip(pinned_big_img).await.unwrap().is_none());
    assert_eq!(engine.usage().await.unwrap().count, 2);
}

#[tokio::test]
async fn prune_with_options_enforces_max_count_and_max_bytes_on_pinned_when_allowed() {
    use super::PruneOptions;

    let dir = TempDir::new().unwrap();
    let engine = StoreEngine::open(dir.path()).unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    engine
        .set_limits(StoreLimits {
            max_age_days: None,
            max_count: 0,
            max_bytes: 0,
            max_image_bytes: 0,
        })
        .await
        .unwrap();

    let UpsertOutcome::Inserted(p1) = engine
        .upsert_clip(text_clip(&"a".repeat(60), now - 3_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(p2) = engine
        .upsert_clip(text_clip(&"b".repeat(60), now - 2_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    let UpsertOutcome::Inserted(p3) = engine
        .upsert_clip(text_clip(&"c".repeat(60), now - 1_000))
        .await
        .unwrap()
    else {
        panic!("expected Inserted");
    };
    engine.set_pinned(p1, true).await.unwrap();
    engine.set_pinned(p2, true).await.unwrap();
    engine.set_pinned(p3, true).await.unwrap();

    // Limit to 2 items and 70 bytes total: only newest pinned item p3 fits both rules.
    engine
        .set_limits(StoreLimits {
            max_age_days: None,
            max_count: 2,
            max_bytes: 70,
            max_image_bytes: 0,
        })
        .await
        .unwrap();
    // Automatic set_limits preserves all 3 pinned clips.
    assert_eq!(engine.usage().await.unwrap().count, 3);

    // Manual prune with keep_pinned = false evicts p1 (count) and p2 (bytes), keeping p3.
    let res = engine
        .prune_with_options(PruneOptions { keep_pinned: false }, Some(now))
        .await
        .unwrap();
    assert_eq!(res.removed_clips, 2);
    assert_eq!(res.freed_bytes, 120);
    assert!(engine.get_clip(p1).await.unwrap().is_none());
    assert!(engine.get_clip(p2).await.unwrap().is_none());
    assert!(engine.get_clip(p3).await.unwrap().is_some());
}
