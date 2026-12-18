//! In-memory hot index for sub-millisecond list, category filtering, search, usage, and hash dedup.
//!
//! Uses stable slot IDs plus compact per-character and per-pinyin-bigram bitsets so:
//! - Moving an entry to the top on dedup / `touch_used` only shifts a `usize` in `order` (no map rebuild).
//! - 1-char queries and 2-char ASCII/pinyin queries resolve directly from exact bitsets without
//!   scanning megabytes of text bodies.
//! - Multi-char queries intersect bitsets to skip non-matching entries before SIMD `memmem` verification.

use std::collections::{HashMap, HashSet};

use memchr::memmem;
use rusqlite::Connection;

use super::{
    db::StoreError,
    types::{
        ClipFilter, ClipItem, ClipKind, ClipListQuery, ClipListResult, StoreLimits, StoreUsage,
    },
};

/// Maximum number of clips kept in the complete in-memory hot index: the largest selectable
/// count limit (5000) plus headroom for pinned clips, which count limits never evict.
/// When the store exceeds this count, queries seamlessly fall back to SQLite.
const HOT_CACHE_MAX_ITEMS: usize = 6_000;

/// Upper bound on searchable text (`search_text_lower` + `search_pinyin`) held in memory, so a
/// few huge copies (logs, source files) fall back to SQLite instead of inflating resident memory.
const HOT_CACHE_MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;

/// Size limits beyond which the hot index gives up and defers to SQLite.
#[derive(Debug, Clone, Copy)]
pub(crate) struct HotCacheBudget {
    pub(crate) max_items: usize,
    pub(crate) max_text_bytes: usize,
}

impl HotCacheBudget {
    const DEFAULT: Self = Self {
        max_items: HOT_CACHE_MAX_ITEMS,
        max_text_bytes: HOT_CACHE_MAX_TEXT_BYTES,
    };
}

/// Single clip record stored in the hot index.
pub(crate) struct HotEntry {
    pub(crate) item: ClipItem,
    pub(crate) hash: String,
    pub(crate) search_text_lower: String,
    pub(crate) search_pinyin: String,
}

impl HotEntry {
    pub(crate) fn new(
        item: ClipItem,
        hash: String,
        search_text_lower: String,
        search_pinyin: String,
    ) -> Self {
        Self {
            item,
            hash,
            search_text_lower,
            search_pinyin,
        }
    }
}

struct SlotRecord {
    entry: HotEntry,
    /// Deduplicated characters present in `search_text_lower` for O(k) removal from `char_bits`.
    unique_chars: Vec<char>,
    /// Deduplicated ASCII bytes present in `search_pinyin`.
    unique_py_chars: Vec<u8>,
    /// Deduplicated adjacent ASCII byte bigrams present in `search_pinyin`.
    unique_py_bigrams: Vec<u16>,
}

impl SlotRecord {
    fn from_entry(entry: HotEntry) -> Self {
        let mut char_set = HashSet::new();
        let mut unique_chars = Vec::new();
        for ch in entry.search_text_lower.chars() {
            if char_set.insert(ch) {
                unique_chars.push(ch);
            }
        }

        let mut py_char_seen = [false; 128];
        let mut unique_py_chars = Vec::new();
        let mut py_bigram_set = HashSet::new();
        let mut unique_py_bigrams = Vec::new();
        let py_bytes = entry.search_pinyin.as_bytes();
        let mut prev: Option<u8> = None;
        for &b in py_bytes {
            if b < 128 {
                if !py_char_seen[b as usize] {
                    py_char_seen[b as usize] = true;
                    unique_py_chars.push(b);
                }
                if let Some(p) = prev {
                    let key = ((p as u16) << 8) | (b as u16);
                    if py_bigram_set.insert(key) {
                        unique_py_bigrams.push(key);
                    }
                }
                prev = Some(b);
            } else {
                prev = None;
            }
        }

        Self {
            entry,
            unique_chars,
            unique_py_chars,
            unique_py_bigrams,
        }
    }
}

#[inline]
fn set_slot_bit(words: &mut Vec<u64>, slot: usize) {
    let w = slot >> 6;
    if words.len() <= w {
        words.resize(w + 1, 0);
    }
    words[w] |= 1u64 << (slot & 63);
}

#[inline]
fn clear_slot_bit(words: &mut [u64], slot: usize) {
    let w = slot >> 6;
    if let Some(word) = words.get_mut(w) {
        *word &= !(1u64 << (slot & 63));
    }
}

#[inline]
fn has_slot_bit(words: &[u64], slot: usize) -> bool {
    let w = slot >> 6;
    words
        .get(w)
        .is_some_and(|&word| (word & (1u64 << (slot & 63))) != 0)
}

#[inline]
fn intersect_into(acc: &mut [u64], other: &[u64]) {
    let common = acc.len().min(other.len());
    for i in 0..common {
        acc[i] &= other[i];
    }
    for word in &mut acc[common..] {
        *word = 0;
    }
}

#[inline]
fn is_all_zero(words: &[u64]) -> bool {
    words.iter().all(|&w| w == 0)
}

/// Complete sorted in-memory view of `clips` maintained synchronously by the writer thread.
pub(crate) struct HotCache {
    complete: bool,
    budget: HotCacheBudget,
    /// Bytes of searchable text across live entries, checked against `budget.max_text_bytes`.
    text_bytes: usize,
    /// Stable slot storage; `None` entries are recycled via `free_slots`.
    slots: Vec<Option<SlotRecord>>,
    free_slots: Vec<usize>,
    /// Live slot indices sorted by `(last_used_at DESC, id DESC)`.
    order: Vec<usize>,
    /// Maps `clip_id -> slot` (stable across reordering!).
    by_id: HashMap<i64, usize>,
    /// Maps `content hash -> most recently used clip id` (O(1) dedup pre-check).
    by_hash: HashMap<String, i64>,
    /// Exact bitset of slots whose `search_text_lower` contains `char`.
    char_bits: HashMap<char, Vec<u64>>,
    /// Exact bitset of slots whose `search_pinyin` contains ASCII byte `b`.
    py_char_bits: Vec<Vec<u64>>,
    /// Exact bitset of slots whose `search_pinyin` contains adjacent ASCII byte pair `(b0 << 8) | b1`.
    py_bigram_bits: HashMap<u16, Vec<u64>>,
    total_bytes: u64,
    unpinned_count: usize,
}

#[inline]
fn entry_text_bytes(entry: &HotEntry) -> usize {
    entry.search_text_lower.len() + entry.search_pinyin.len()
}

impl HotCache {
    /// Loads the complete hot index from SQLite if the store fits [`HotCacheBudget::DEFAULT`].
    pub(crate) fn load_from_conn(conn: &Connection) -> Result<Self, StoreError> {
        Self::load_with_budget(conn, HotCacheBudget::DEFAULT)
    }

    /// Loads the complete hot index if the store fits `budget`.
    pub(crate) fn load_with_budget(
        conn: &Connection,
        budget: HotCacheBudget,
    ) -> Result<Self, StoreError> {
        // `octet_length` reads only record headers, so this precheck stays cheap even when an
        // incomplete cache retries after every deletion.
        let (count, text_bytes): (i64, i64) = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(octet_length(search_text) + octet_length(search_pinyin)), 0) FROM clips",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if count as usize > budget.max_items || text_bytes as usize > budget.max_text_bytes {
            return Ok(Self::incomplete(budget));
        }

        let cap = count.max(0) as usize;
        let mut cache = Self {
            complete: true,
            budget,
            text_bytes: 0,
            slots: Vec::with_capacity(cap),
            free_slots: Vec::new(),
            order: Vec::with_capacity(cap),
            by_id: HashMap::with_capacity(cap),
            by_hash: HashMap::with_capacity(cap),
            char_bits: HashMap::with_capacity(512),
            py_char_bits: vec![Vec::new(); 128],
            py_bigram_bits: HashMap::with_capacity(512),
            total_bytes: 0,
            unpinned_count: 0,
        };

        let mut stmt = conn.prepare(
            "SELECT id, kind, hash, preview, search_text, search_pinyin, byte_size, source_app, meta, created_at, last_used_at, use_count, pinned_at
             FROM clips
             ORDER BY last_used_at DESC, id DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            let kind_str: String = row.get(1)?;
            let kind = ClipKind::parse(&kind_str).unwrap_or(ClipKind::Text);
            let pinned_at: Option<i64> = row.get(12)?;
            let search_text: String = row.get(4)?;
            let search_pinyin: String = row.get(5)?;
            Ok(HotEntry::new(
                ClipItem {
                    id: row.get(0)?,
                    kind,
                    preview: row.get(3)?,
                    byte_size: row.get(6)?,
                    source_app: row.get(7)?,
                    meta: row.get(8)?,
                    created_at: row.get(9)?,
                    last_used_at: row.get(10)?,
                    use_count: row.get(11)?,
                    pinned: pinned_at.is_some(),
                    pinned_at,
                },
                row.get(2)?,
                search_text.to_lowercase(),
                search_pinyin,
            ))
        })?;

        for row in rows {
            let entry = row?;
            let id = entry.item.id;
            let bytes = entry.item.byte_size.max(0) as u64;
            let pinned = entry.item.pinned;
            let slot = cache.alloc_slot(entry);
            cache.order.push(slot);
            cache.by_id.insert(id, slot);
            // Rows arrive sorted DESC, so the first occurrence of a hash is the newest.
            let hash = &cache.slots[slot].as_ref().unwrap().entry.hash;
            cache.by_hash.entry(hash.clone()).or_insert(id);
            cache.total_bytes = cache.total_bytes.saturating_add(bytes);
            if !pinned {
                cache.unpinned_count += 1;
            }
            // Lowercasing can grow text slightly past the precheck estimate.
            if cache.text_bytes > budget.max_text_bytes {
                return Ok(Self::incomplete(budget));
            }
        }

        Ok(cache)
    }

    fn incomplete(budget: HotCacheBudget) -> Self {
        Self {
            complete: false,
            budget,
            text_bytes: 0,
            slots: Vec::new(),
            free_slots: Vec::new(),
            order: Vec::new(),
            by_id: HashMap::new(),
            by_hash: HashMap::new(),
            char_bits: HashMap::new(),
            py_char_bits: Vec::new(),
            py_bigram_bits: HashMap::new(),
            total_bytes: 0,
            unpinned_count: 0,
        }
    }

    /// Computes exact unpinned clip IDs to evict for `max_count` / `max_bytes` limits in O(k)
    /// without running any SQL `COUNT(*)` / `SUM(byte_size)` / `OFFSET` queries.
    /// Returns `None` when the cache is incomplete and caller should fall back to SQLite.
    pub(crate) fn quota_eviction_ids(&self, limits: &StoreLimits) -> Option<Vec<i64>> {
        if !self.complete {
            return None;
        }
        let over_count = limits.max_count > 0 && self.unpinned_count > limits.max_count as usize;
        let over_bytes = limits.max_bytes > 0 && self.total_bytes > limits.max_bytes;
        if !over_count && !over_bytes {
            return Some(Vec::new());
        }

        let mut evict = Vec::new();
        let mut remaining_unpinned = self.unpinned_count;
        let mut remaining_bytes = self.total_bytes;

        for &slot in self.order.iter().rev() {
            let item = &self.slot_entry(slot).item;
            if item.pinned {
                continue;
            }
            let still_over_count =
                limits.max_count > 0 && remaining_unpinned > limits.max_count as usize;
            let still_over_bytes = limits.max_bytes > 0 && remaining_bytes > limits.max_bytes;
            if !still_over_count && !still_over_bytes {
                break;
            }
            evict.push(item.id);
            remaining_unpinned = remaining_unpinned.saturating_sub(1);
            remaining_bytes = remaining_bytes.saturating_sub(item.byte_size.max(0) as u64);
        }

        Some(evict)
    }

    /// Returns total clip count and byte size when complete.
    pub(crate) fn usage(&self) -> Option<StoreUsage> {
        self.complete.then_some(StoreUsage {
            count: self.order.len() as u64,
            bytes: self.total_bytes,
        })
    }

    /// O(1) clip lookup by id when complete.
    pub(crate) fn get_clip(&self, id: i64) -> Option<Option<ClipItem>> {
        if !self.complete {
            return None;
        }
        Some(
            self.by_id
                .get(&id)
                .map(|&slot| self.slot_entry(slot).item.clone()),
        )
    }

    /// O(1) lookup for whether an entry with `hash` already exists.
    pub(crate) fn find_id_by_hash(&self, hash: &str) -> Option<Option<i64>> {
        if !self.complete {
            return None;
        }
        Some(self.by_hash.get(hash).copied())
    }

    /// Serves `Store.list` directly from memory using exact character/bigram bitsets + SIMD `memmem`.
    pub(crate) fn list(&self, query: &ClipListQuery, max_limit: u32) -> Option<ClipListResult> {
        if !self.complete {
            return None;
        }

        let limit = query.limit.min(max_limit) as usize;
        let offset = query.offset.unwrap_or(0) as usize;
        let keyword = query
            .query
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        // Fast path 1: unfiltered, no search query -> O(limit) slice!
        if query.filter.is_none() && keyword.is_none() {
            let total = self.order.len() as u64;
            let items = if limit == 0 || offset >= self.order.len() {
                Vec::new()
            } else {
                let end = (offset + limit).min(self.order.len());
                self.order[offset..end]
                    .iter()
                    .map(|&slot| self.slot_entry(slot).item.clone())
                    .collect()
            };
            return Some(ClipListResult { items, total });
        }

        // Fast path 2: filter only, no search query.
        let Some(keyword) = keyword else {
            let filter = query.filter.unwrap();
            let mut total = 0u64;
            let mut items = Vec::with_capacity(limit.min(64));
            for &slot in &self.order {
                let item = &self.slot_entry(slot).item;
                if !matches_filter(item, filter) {
                    continue;
                }
                let idx = total as usize;
                total += 1;
                if limit > 0 && idx >= offset && items.len() < limit {
                    items.push(item.clone());
                }
            }
            return Some(ClipListResult { items, total });
        };

        // Search path with exact character / pinyin-bigram bitset filtering.
        let kw_lower = keyword.to_lowercase();
        let word_len = self.slots.len().div_ceil(64);
        if word_len == 0 {
            return Some(ClipListResult {
                items: Vec::new(),
                total: 0,
            });
        }

        let char_count = kw_lower.chars().count();
        let is_ascii = kw_lower.is_ascii();

        // 1) Candidate bitset for `search_text_lower`.
        let text_cand = self.build_text_candidates(&kw_lower, word_len);
        let text_exact = char_count == 1;

        // 2) Candidate bitset for `search_pinyin` (only possible when query is pure ASCII).
        let (py_cand, py_exact) = if is_ascii {
            self.build_pinyin_candidates(kw_lower.as_bytes(), word_len)
        } else {
            (None, false)
        };

        if text_cand.is_none() && py_cand.is_none() {
            return Some(ClipListResult {
                items: Vec::new(),
                total: 0,
            });
        }

        // Only allocate SIMD finder if at least one candidate branch needs substring verification.
        let needs_verify = (text_cand.is_some() && !text_exact) || (py_cand.is_some() && !py_exact);
        let finder = needs_verify.then(|| memmem::Finder::new(kw_lower.as_bytes()));

        let mut total = 0u64;
        let mut items = Vec::with_capacity(limit.min(64));

        for &slot in &self.order {
            let in_text = text_cand
                .as_deref()
                .is_some_and(|bits| has_slot_bit(bits, slot));
            let in_py = py_cand
                .as_deref()
                .is_some_and(|bits| has_slot_bit(bits, slot));
            if !in_text && !in_py {
                continue;
            }

            let entry = self.slot_entry(slot);
            if let Some(filter) = query.filter
                && !matches_filter(&entry.item, filter)
            {
                continue;
            }

            let matched = if (in_text && text_exact) || (in_py && py_exact) {
                true
            } else if let Some(ref f) = finder {
                (in_text && f.find(entry.search_text_lower.as_bytes()).is_some())
                    || (in_py && f.find(entry.search_pinyin.as_bytes()).is_some())
            } else {
                false
            };

            if !matched {
                continue;
            }

            let idx = total as usize;
            total += 1;
            if limit > 0 && idx >= offset && items.len() < limit {
                items.push(entry.item.clone());
            }
        }

        Some(ClipListResult { items, total })
    }

    /// Inserts a newly persisted entry at its sorted position without rebuilding maps.
    pub(crate) fn insert(&mut self, entry: HotEntry) {
        if !self.complete {
            return;
        }
        let id = entry.item.id;
        let last_used_at = entry.item.last_used_at;
        let bytes = entry.item.byte_size.max(0) as u64;
        let pinned = entry.item.pinned;
        let hash = entry.hash.clone();

        let slot = self.alloc_slot(entry);
        let pos = self.sorted_position(last_used_at, id);
        self.order.insert(pos, slot);
        self.by_id.insert(id, slot);
        if pos == 0 {
            self.by_hash.insert(hash, id);
        } else {
            self.by_hash.entry(hash).or_insert(id);
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        if !pinned {
            self.unpinned_count += 1;
        }
    }

    /// Updates an existing entry after deduplication (`last_used_at`, optional `source_app`/`meta`).
    pub(crate) fn update_dedup(
        &mut self,
        id: i64,
        last_used_at: i64,
        source_app: Option<String>,
        refreshed_meta: Option<String>,
    ) {
        if !self.complete {
            return;
        }
        let Some(&slot) = self.by_id.get(&id) else {
            return;
        };
        if let Some(rec) = self.slots[slot].as_mut() {
            rec.entry.item.last_used_at = last_used_at;
            if let Some(app) = source_app {
                rec.entry.item.source_app = Some(app);
            }
            if let Some(meta) = refreshed_meta {
                rec.entry.item.meta = Some(meta);
            }
        }
        self.reposition_slot(slot);
    }

    /// Updates an entry's `last_used_at` and increments `use_count`.
    pub(crate) fn touch_used(&mut self, id: i64, now_ms: i64) {
        if !self.complete {
            return;
        }
        let Some(&slot) = self.by_id.get(&id) else {
            return;
        };
        if let Some(rec) = self.slots[slot].as_mut() {
            rec.entry.item.last_used_at = now_ms;
            rec.entry.item.use_count += 1;
        }
        self.reposition_slot(slot);
    }

    /// Updates an entry's pinned state.
    pub(crate) fn set_pinned(&mut self, id: i64, pinned_at: Option<i64>) {
        if !self.complete {
            return;
        }
        let Some(&slot) = self.by_id.get(&id) else {
            return;
        };
        let Some(rec) = self.slots[slot].as_mut() else {
            return;
        };
        let was_pinned = rec.entry.item.pinned;
        let now_pinned = pinned_at.is_some();
        rec.entry.item.pinned = now_pinned;
        rec.entry.item.pinned_at = pinned_at;
        if was_pinned != now_pinned {
            if now_pinned {
                self.unpinned_count = self.unpinned_count.saturating_sub(1);
            } else {
                self.unpinned_count += 1;
            }
        }
    }

    /// Removes one or more deleted clip ids from the cache.
    pub(crate) fn remove_ids(&mut self, ids: &[i64]) {
        if !self.complete || ids.is_empty() {
            return;
        }
        let mut removed_slots = Vec::with_capacity(ids.len());
        let mut hashes_to_refresh = Vec::new();
        for &id in ids {
            if let Some(slot) = self.by_id.remove(&id)
                && let Some(rec) = self.slots[slot].take()
            {
                self.clear_slot_bits(&rec, slot);
                self.free_slots.push(slot);
                removed_slots.push(slot);
                self.total_bytes = self
                    .total_bytes
                    .saturating_sub(rec.entry.item.byte_size.max(0) as u64);
                self.text_bytes = self.text_bytes.saturating_sub(entry_text_bytes(&rec.entry));
                if !rec.entry.item.pinned {
                    self.unpinned_count = self.unpinned_count.saturating_sub(1);
                }
                if self.by_hash.get(&rec.entry.hash).copied() == Some(id) {
                    hashes_to_refresh.push(rec.entry.hash);
                }
            }
        }

        if removed_slots.is_empty() {
            return;
        }

        if removed_slots.len() == 1 {
            let target = removed_slots[0];
            if let Some(pos) = self.order.iter().rposition(|&s| s == target) {
                self.order.remove(pos);
            }
        } else {
            let drop_slots: HashSet<usize> = removed_slots.into_iter().collect();
            self.order.retain(|s| !drop_slots.contains(s));
        }

        for hash in hashes_to_refresh {
            let replacement = self.order.iter().find_map(|&slot| {
                let entry = self.slot_entry(slot);
                (entry.hash == hash).then_some(entry.item.id)
            });
            if let Some(new_id) = replacement {
                self.by_hash.insert(hash, new_id);
            } else {
                self.by_hash.remove(&hash);
            }
        }
    }

    /// Falls back to SQLite once live entries exceed the item or text-byte budget.
    ///
    /// Called after quota eviction (not inside [`Self::insert`]) so an insert that the same
    /// write immediately evicts back under the limit never drops the index.
    pub(crate) fn enforce_capacity(&mut self) {
        if self.complete
            && (self.order.len() > self.budget.max_items
                || self.text_bytes > self.budget.max_text_bytes)
        {
            self.mark_incomplete();
        }
    }

    /// Applies deleted clip ids. An incomplete cache instead retries a full reload, so the
    /// index comes back as soon as deletions bring the store under capacity again.
    pub(crate) fn sync_after_delete(&mut self, conn: &Connection, ids: &[i64]) {
        if self.complete {
            self.remove_ids(ids);
        } else {
            self.reload_from_conn(conn);
        }
    }

    /// Reloads the hot cache from SQLite (e.g. after bulk clear brings count back under threshold).
    pub(crate) fn reload_from_conn(&mut self, conn: &Connection) {
        if let Ok(fresh) = Self::load_with_budget(conn, self.budget) {
            *self = fresh;
        } else {
            self.mark_incomplete();
        }
    }

    fn alloc_slot(&mut self, entry: HotEntry) -> usize {
        self.text_bytes += entry_text_bytes(&entry);
        let rec = SlotRecord::from_entry(entry);
        let slot = if let Some(reused) = self.free_slots.pop() {
            reused
        } else {
            let idx = self.slots.len();
            self.slots.push(None);
            idx
        };

        for &ch in &rec.unique_chars {
            set_slot_bit(self.char_bits.entry(ch).or_default(), slot);
        }
        for &b in &rec.unique_py_chars {
            set_slot_bit(&mut self.py_char_bits[b as usize], slot);
        }
        for &bg in &rec.unique_py_bigrams {
            set_slot_bit(self.py_bigram_bits.entry(bg).or_default(), slot);
        }

        self.slots[slot] = Some(rec);
        slot
    }

    fn clear_slot_bits(&mut self, rec: &SlotRecord, slot: usize) {
        for &ch in &rec.unique_chars {
            if let Some(words) = self.char_bits.get_mut(&ch) {
                clear_slot_bit(words, slot);
            }
        }
        for &b in &rec.unique_py_chars {
            clear_slot_bit(&mut self.py_char_bits[b as usize], slot);
        }
        for &bg in &rec.unique_py_bigrams {
            if let Some(words) = self.py_bigram_bits.get_mut(&bg) {
                clear_slot_bit(words, slot);
            }
        }
    }

    fn build_text_candidates(&self, kw_lower: &str, word_len: usize) -> Option<Vec<u64>> {
        let mut iter = kw_lower.chars();
        let first = iter.next()?;
        let first_bits = self.char_bits.get(&first)?;
        let mut acc = vec![0u64; word_len];
        let copy_len = first_bits.len().min(word_len);
        acc[..copy_len].copy_from_slice(&first_bits[..copy_len]);
        if is_all_zero(&acc) {
            return None;
        }
        for ch in iter {
            let bits = self.char_bits.get(&ch)?;
            intersect_into(&mut acc, bits);
            if is_all_zero(&acc) {
                return None;
            }
        }
        Some(acc)
    }

    fn build_pinyin_candidates(
        &self,
        kw_bytes: &[u8],
        word_len: usize,
    ) -> (Option<Vec<u64>>, bool) {
        if kw_bytes.is_empty() {
            return (None, false);
        }
        if kw_bytes.len() == 1 {
            let b = kw_bytes[0];
            if b >= 128 {
                return (None, false);
            }
            let src = &self.py_char_bits[b as usize];
            if is_all_zero(src) {
                return (None, false);
            }
            let mut acc = vec![0u64; word_len];
            let copy_len = src.len().min(word_len);
            acc[..copy_len].copy_from_slice(&src[..copy_len]);
            return (Some(acc), true);
        }

        // For 2+ ASCII bytes, intersect adjacent bigram bitsets; for exactly 2 bytes this is 100% exact!
        let first_key = ((kw_bytes[0] as u16) << 8) | (kw_bytes[1] as u16);
        let Some(first_bits) = self.py_bigram_bits.get(&first_key) else {
            return (None, false);
        };
        let mut acc = vec![0u64; word_len];
        let copy_len = first_bits.len().min(word_len);
        acc[..copy_len].copy_from_slice(&first_bits[..copy_len]);
        if is_all_zero(&acc) {
            return (None, false);
        }
        for pair in kw_bytes.windows(2).skip(1) {
            let key = ((pair[0] as u16) << 8) | (pair[1] as u16);
            let Some(bits) = self.py_bigram_bits.get(&key) else {
                return (None, false);
            };
            intersect_into(&mut acc, bits);
            if is_all_zero(&acc) {
                return (None, false);
            }
        }
        (Some(acc), kw_bytes.len() == 2)
    }

    fn mark_incomplete(&mut self) {
        self.complete = false;
        self.slots.clear();
        self.free_slots.clear();
        self.order.clear();
        self.by_id.clear();
        self.by_hash.clear();
        self.char_bits.clear();
        self.py_char_bits.clear();
        self.py_bigram_bits.clear();
        self.total_bytes = 0;
        self.text_bytes = 0;
        self.unpinned_count = 0;
    }

    #[inline]
    fn slot_entry(&self, slot: usize) -> &HotEntry {
        &self.slots[slot]
            .as_ref()
            .expect("live hot cache slot")
            .entry
    }

    #[inline]
    fn slot_sort_key(&self, slot: usize) -> (i64, i64) {
        let item = &self.slot_entry(slot).item;
        (item.last_used_at, item.id)
    }

    fn sorted_position(&self, last_used_at: i64, id: i64) -> usize {
        if let Some(&first_slot) = self.order.first()
            && (last_used_at, id) >= self.slot_sort_key(first_slot)
        {
            return 0;
        }
        self.order
            .binary_search_by(|&slot| (last_used_at, id).cmp(&self.slot_sort_key(slot)))
            .unwrap_or_else(|pos| pos)
    }

    fn reposition_slot(&mut self, slot: usize) {
        let Some(old_pos) = self.order.iter().position(|&s| s == slot) else {
            return;
        };
        let key = self.slot_sort_key(slot);
        let fits_left = old_pos == 0 || self.slot_sort_key(self.order[old_pos - 1]) >= key;
        let fits_right =
            old_pos + 1 >= self.order.len() || key >= self.slot_sort_key(self.order[old_pos + 1]);
        if fits_left && fits_right {
            return;
        }
        self.order.remove(old_pos);
        let new_pos = self.sorted_position(key.0, key.1);
        self.order.insert(new_pos, slot);
        if new_pos == 0 {
            let entry = self.slot_entry(slot);
            self.by_hash.insert(entry.hash.clone(), entry.item.id);
        }
    }
}

fn matches_filter(item: &ClipItem, filter: ClipFilter) -> bool {
    match filter {
        ClipFilter::Pinned => item.pinned,
        ClipFilter::Text => matches!(item.kind, ClipKind::Text | ClipKind::Rich),
        ClipFilter::Rich => item.kind == ClipKind::Rich,
        ClipFilter::Image => item.kind == ClipKind::Image,
        ClipFilter::Files => item.kind == ClipKind::Files,
    }
}
