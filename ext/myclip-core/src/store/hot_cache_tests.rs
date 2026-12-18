//! Capacity and recovery tests for the in-memory [`HotCache`].

use rusqlite::{Connection, params};

use super::{
    hot_cache::{HotCache, HotCacheBudget, HotEntry},
    schema::migrate,
    types::{ClipItem, ClipKind, ClipListQuery, StoreLimits},
};

const CAPACITY: HotCacheBudget = HotCacheBudget {
    max_items: 3,
    max_text_bytes: usize::MAX,
};

fn open_db() -> Connection {
    let mut conn = Connection::open_in_memory().unwrap();
    migrate(&mut conn).unwrap();
    conn
}

/// Inserts a text clip row directly into SQLite and returns its id.
fn insert_row(conn: &Connection, text: &str, ts: i64) -> i64 {
    conn.execute(
        "INSERT INTO clips (kind, hash, preview, search_text, search_pinyin, byte_size, created_at, last_used_at)
         VALUES ('text', ?1, ?2, ?2, '', 1, ?3, ?3)",
        params![format!("h-{text}"), text, ts],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn entry(id: i64, text: &str, ts: i64) -> HotEntry {
    HotEntry::new(
        ClipItem {
            id,
            kind: ClipKind::Text,
            preview: text.to_owned(),
            byte_size: 1,
            source_app: None,
            meta: None,
            created_at: ts,
            last_used_at: ts,
            use_count: 0,
            pinned: false,
            pinned_at: None,
        },
        format!("h-{text}"),
        text.to_owned(),
        String::new(),
    )
}

fn count_limit(max_count: u32) -> StoreLimits {
    StoreLimits {
        max_age_days: None,
        max_count,
        max_bytes: 0,
        max_image_bytes: 0,
    }
}

fn listed_ids(cache: &HotCache) -> Option<Vec<i64>> {
    let query = ClipListQuery {
        query: None,
        filter: None,
        limit: 100,
        offset: None,
    };
    cache
        .list(&query, 1000)
        .map(|result| result.items.iter().map(|item| item.id).collect())
}

#[test]
fn insert_evicted_back_to_capacity_keeps_cache_complete() {
    let conn = open_db();
    let mut cache = HotCache::load_with_budget(&conn, CAPACITY).unwrap();
    for (i, text) in ["a", "b", "c"].into_iter().enumerate() {
        cache.insert(entry(i as i64 + 1, text, i as i64 + 1));
    }

    // A 4th insert briefly exceeds capacity; the same write evicts the oldest one.
    cache.insert(entry(4, "d", 4));
    let evicted = cache.quota_eviction_ids(&count_limit(3)).unwrap();
    assert_eq!(evicted, vec![1]);
    cache.sync_after_delete(&conn, &evicted);
    cache.enforce_capacity();

    assert_eq!(listed_ids(&cache), Some(vec![4, 3, 2]));
}

#[test]
fn exceeding_capacity_falls_back_to_sqlite() {
    let conn = open_db();
    let mut cache = HotCache::load_with_budget(&conn, CAPACITY).unwrap();
    for (i, text) in ["a", "b", "c", "d"].into_iter().enumerate() {
        cache.insert(entry(i as i64 + 1, text, i as i64 + 1));
    }
    cache.enforce_capacity();

    assert!(cache.usage().is_none());
    assert_eq!(listed_ids(&cache), None);
}

#[test]
fn incomplete_cache_recovers_once_deletions_fit_capacity() {
    let conn = open_db();
    let ids: Vec<i64> = ["a", "b", "c", "d"]
        .into_iter()
        .enumerate()
        .map(|(i, text)| insert_row(&conn, text, i as i64 + 1))
        .collect();
    let mut cache = HotCache::load_with_budget(&conn, CAPACITY).unwrap();
    assert!(cache.usage().is_none());

    conn.execute("DELETE FROM clips WHERE id = ?1", params![ids[0]])
        .unwrap();
    cache.sync_after_delete(&conn, &[ids[0]]);

    assert_eq!(listed_ids(&cache), Some(vec![ids[3], ids[2], ids[1]]));
    assert_eq!(cache.usage().map(|usage| usage.count), Some(3));
}

#[test]
fn text_budget_falls_back_and_recovers_after_large_clip_is_deleted() {
    let conn = open_db();
    let budget = HotCacheBudget {
        max_items: 100,
        max_text_bytes: 16,
    };
    let small = insert_row(&conn, "short", 1);
    let mut cache = HotCache::load_with_budget(&conn, budget).unwrap();
    assert_eq!(listed_ids(&cache), Some(vec![small]));

    let huge_text = "x".repeat(32);
    let huge = insert_row(&conn, &huge_text, 2);
    cache.insert(entry(huge, &huge_text, 2));
    cache.enforce_capacity();
    assert_eq!(listed_ids(&cache), None);

    // While still over budget, a reload attempt keeps deferring to SQLite.
    cache.reload_from_conn(&conn);
    assert_eq!(listed_ids(&cache), None);

    conn.execute("DELETE FROM clips WHERE id = ?1", params![huge])
        .unwrap();
    cache.sync_after_delete(&conn, &[huge]);
    assert_eq!(listed_ids(&cache), Some(vec![small]));
}
