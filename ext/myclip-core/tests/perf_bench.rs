//! Performance benchmark suite measuring MyClip's core hot paths before and after optimization.
//!
//! Run with:
//! `cargo test --manifest-path ext/myclip-core/Cargo.toml --release --test perf_bench -- --ignored --nocapture`

use std::{
    io::Cursor,
    time::{Duration, Instant},
};

use clipboard_rs::ContentFormat;
use image::{ImageFormat, Rgba, RgbaImage};
use myclip_core::{
    capture::{ClipboardSource, capture_once},
    platform::resolve_app_info,
    store::{
        ClipFilter, ClipKind, ClipListQuery, NewClip, NewClipFile, NewClipFormat, StoreLimits,
        db::StoreEngine,
        types::{
            build_search_pinyin, hash_files, hash_image, hash_rich, hash_text, make_files_preview,
            make_text_preview,
        },
    },
};
use tempfile::TempDir;

struct BenchImageSource {
    png: Vec<u8>,
}

impl ClipboardSource for BenchImageSource {
    fn available_formats(&self) -> Vec<String> {
        vec!["public.png".to_owned()]
    }

    fn has(&self, format: ContentFormat) -> bool {
        matches!(format, ContentFormat::Image)
    }

    fn get_buffer(&self, format: &str) -> Option<Vec<u8>> {
        if format == "public.png" {
            Some(self.png.clone())
        } else {
            None
        }
    }

    fn get_text(&self) -> Option<String> {
        None
    }

    fn get_html(&self) -> Option<String> {
        None
    }

    fn get_rtf(&self) -> Option<String> {
        None
    }

    fn get_files(&self) -> Option<Vec<String>> {
        None
    }

    fn get_image_png(&self) -> Option<Vec<u8>> {
        Some(self.png.clone())
    }

    fn source_app(&self) -> Option<String> {
        Some("com.apple.Safari".to_owned())
    }
}

fn make_sample_png(width: u32, height: u32) -> Vec<u8> {
    let mut img = RgbaImage::new(width, height);
    for (x, y, px) in img.enumerate_pixels_mut() {
        *px = Rgba([
            ((x * 3 + y) % 256) as u8,
            ((x + y * 5) % 256) as u8,
            ((x ^ y) % 256) as u8,
            255,
        ]);
    }
    let mut bytes = Vec::new();
    img.write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
        .expect("encode sample png");
    bytes
}

fn seed_clip(index: usize, ts: i64) -> NewClip {
    match index % 10 {
        0 => {
            let png = format!("fake-png-payload-{index:04}-{}", "P".repeat(2048)).into_bytes();
            let thumb = format!("thumbs/bench_{index:04}.png");
            NewClip {
                kind: ClipKind::Image,
                hash: hash_image(&png),
                preview: "1920×1080".to_owned(),
                search_text: format!("image 1920x1080 截图 {index}"),
                meta: Some(format!(
                    r#"{{"width":1920,"height":1080,"thumbPath":"{thumb}"}}"#
                )),
                source_app: Some("com.apple.Preview".to_owned()),
                timestamp_ms: Some(ts),
                formats: vec![NewClipFormat {
                    format: "image/png".to_owned(),
                    data: png,
                }],
                files: Vec::new(),
            }
        }
        1 => {
            let path = format!("/Users/demo/Documents/项目报告_{index:04}.pdf");
            let name = format!("项目报告_{index:04}.pdf");
            let files = vec![NewClipFile {
                path: path.clone(),
                name: name.clone(),
                is_dir: false,
                size: Some(42_000 + index as i64),
                mtime: Some(ts),
            }];
            NewClip {
                kind: ClipKind::Files,
                hash: hash_files(&[path.as_str()]),
                preview: make_files_preview(&files),
                search_text: format!("{name}\n{path}"),
                meta: Some(r#"{"fileCount":1,"totalSize":42000}"#.to_owned()),
                source_app: Some("com.apple.finder".to_owned()),
                timestamp_ms: Some(ts),
                formats: Vec::new(),
                files,
            }
        }
        2 => {
            let plain = format!(
                "MyClip 性能测试富文本记录 #{index}：包含中文与英文关键词 Rust SQLite NSH。\n{}",
                "性能优化说明段落内容重复填充。".repeat(25)
            );
            let html = format!("<p>{plain}</p>");
            NewClip {
                kind: ClipKind::Rich,
                hash: hash_rich(&plain, &html),
                preview: make_text_preview(&plain),
                search_text: plain.clone(),
                meta: None,
                source_app: Some("com.apple.Safari".to_owned()),
                timestamp_ms: Some(ts),
                formats: vec![
                    NewClipFormat {
                        format: "text/plain".to_owned(),
                        data: plain.into_bytes(),
                    },
                    NewClipFormat {
                        format: "text/html".to_owned(),
                        data: html.into_bytes(),
                    },
                ],
                files: Vec::new(),
            }
        }
        _ => {
            // Mix of short snippets and larger 8-20KB text bodies so LIKE/FTS scans realistic data.
            let body = if index.is_multiple_of(7) {
                format!(
                    "大型日志片段 #{index} 剪贴板性能基准测试数据 {}\n",
                    "line_payload_with_chinese_文字与英文标识_0123456789abcdef\n".repeat(220)
                )
            } else {
                format!(
                    "普通剪贴板文本 #{index}: https://example.com/item/{index}?utm_source=test&id={index} 项目开发笔记 {}",
                    "示例内容 ".repeat(12)
                )
            };
            NewClip {
                kind: ClipKind::Text,
                hash: hash_text(&body),
                preview: make_text_preview(&body),
                search_text: body.clone(),
                meta: None,
                source_app: Some("com.apple.Notes".to_owned()),
                timestamp_ms: Some(ts),
                formats: vec![NewClipFormat {
                    format: "text/plain".to_owned(),
                    data: body.into_bytes(),
                }],
                files: Vec::new(),
            }
        }
    }
}

fn fmt_us(d: Duration, iters: usize) -> String {
    let avg_us = d.as_secs_f64() * 1_000_000.0 / (iters as f64);
    if avg_us >= 1000.0 {
        format!(
            "{:.3} ms/op ({iters} ops in {:.1} ms)",
            avg_us / 1000.0,
            d.as_secs_f64() * 1000.0
        )
    } else {
        format!(
            "{:.2} us/op ({iters} ops in {:.2} ms)",
            avg_us,
            d.as_secs_f64() * 1000.0
        )
    }
}

#[tokio::test]
#[ignore = "run explicitly with --release -- --ignored --nocapture"]
async fn benchmark_core_paths() {
    let dir = TempDir::new().expect("tempdir");
    let engine = StoreEngine::open(dir.path()).expect("open store");
    let limits = StoreLimits {
        max_age_days: Some(30),
        max_count: 1000,
        max_bytes: 1024 * 1024 * 1024,
        max_image_bytes: 20 * 1024 * 1024,
    };
    engine.set_limits(limits).await.expect("set limits");

    // Seed 1,000 realistic clips (plus 1 large 512KB text clip for preview benchmark).
    let base_ts = 1_770_000_000_000i64;
    let mut pinned_ids = Vec::new();
    let mut normal_text_id = 0i64;
    for i in 0..999 {
        let outcome = engine
            .upsert_clip(seed_clip(i, base_ts + i as i64 * 1000))
            .await
            .expect("seed upsert");
        if let myclip_core::store::UpsertOutcome::Inserted(id) = outcome {
            if i % 25 == 0 {
                pinned_ids.push(id);
            }
            if i == 503 {
                normal_text_id = id;
            }
        }
    }
    for id in pinned_ids {
        engine.set_pinned(id, true).await.expect("pin");
    }

    let big_text = format!(
        "大文本预览基准测试标题\n{}",
        "这是一行用于验证大文件预览截断与统计性能的测试数据 0123456789 abcdefghijklmnopqrstuvwxyz\n"
            .repeat(6000)
    );
    let large_text_id = match engine
        .upsert_clip(NewClip {
            kind: ClipKind::Text,
            hash: hash_text(&big_text),
            preview: make_text_preview(&big_text),
            search_text: big_text.clone(),
            meta: None,
            source_app: Some("com.apple.Notes".to_owned()),
            timestamp_ms: Some(base_ts + 2_000_000),
            formats: vec![NewClipFormat {
                format: "text/plain".to_owned(),
                data: big_text.into_bytes(),
            }],
            files: Vec::new(),
        })
        .await
        .expect("insert large text")
    {
        myclip_core::store::UpsertOutcome::Inserted(id) => id,
        other => panic!("unexpected outcome: {other:?}"),
    };

    println!("\n================ MYCLIP PERF BENCHMARK (1,000 CLIPS) ================");

    // 1. Read paths
    let n_read = 500;
    let t = Instant::now();
    for _ in 0..n_read {
        let res = engine
            .list(ClipListQuery {
                query: None,
                filter: None,
                limit: 10,
                offset: Some(0),
            })
            .await
            .unwrap();
        assert_eq!(res.items.len(), 10);
    }
    println!(
        "[read]  list(all, page 0):       {}",
        fmt_us(t.elapsed(), n_read)
    );

    let t = Instant::now();
    for _ in 0..n_read {
        let res = engine
            .list(ClipListQuery {
                query: None,
                filter: Some(ClipFilter::Image),
                limit: 10,
                offset: Some(0),
            })
            .await
            .unwrap();
        assert!(!res.items.is_empty());
    }
    println!(
        "[read]  list(filter=image):      {}",
        fmt_us(t.elapsed(), n_read)
    );

    let t = Instant::now();
    for _ in 0..n_read {
        let res = engine
            .list(ClipListQuery {
                query: None,
                filter: Some(ClipFilter::Pinned),
                limit: 10,
                offset: Some(0),
            })
            .await
            .unwrap();
        assert!(!res.items.is_empty());
    }
    println!(
        "[read]  list(filter=pinned):     {}",
        fmt_us(t.elapsed(), n_read)
    );

    let n_search = 100;
    let t = Instant::now();
    for _ in 0..n_search {
        let res = engine
            .list(ClipListQuery {
                query: Some("项".to_owned()),
                filter: None,
                limit: 10,
                offset: Some(0),
            })
            .await
            .unwrap();
        assert!(!res.items.is_empty());
    }
    println!(
        "[read]  search 1-char ('项'):    {}",
        fmt_us(t.elapsed(), n_search)
    );

    let t = Instant::now();
    for _ in 0..n_search {
        let res = engine
            .list(ClipListQuery {
                query: Some("性能".to_owned()),
                filter: None,
                limit: 10,
                offset: Some(0),
            })
            .await
            .unwrap();
        assert!(!res.items.is_empty());
    }
    println!(
        "[read]  search 2-char ('性能'):  {}",
        fmt_us(t.elapsed(), n_search)
    );

    let t = Instant::now();
    for _ in 0..n_search {
        let res = engine
            .list(ClipListQuery {
                query: Some("xn".to_owned()),
                filter: None,
                limit: 10,
                offset: Some(0),
            })
            .await
            .unwrap();
        assert!(!res.items.is_empty());
    }
    println!(
        "[read]  search 2-char pinyin:    {}",
        fmt_us(t.elapsed(), n_search)
    );

    let t = Instant::now();
    for _ in 0..n_search {
        let res = engine
            .list(ClipListQuery {
                query: Some("性能测试".to_owned()),
                filter: None,
                limit: 10,
                offset: Some(0),
            })
            .await
            .unwrap();
        assert!(!res.items.is_empty());
    }
    println!(
        "[read]  search >=3-char FTS:     {}",
        fmt_us(t.elapsed(), n_search)
    );

    // 2. Write path at capacity (1,000 clips -> every insert triggers prune)
    let n_write = 60;
    let t = Instant::now();
    for i in 0..n_write {
        let text = format!("新复制的剪贴板内容用于测试满额写入淘汰速度 #{i}");
        engine
            .upsert_clip(NewClip {
                kind: ClipKind::Text,
                hash: hash_text(&text),
                preview: make_text_preview(&text),
                search_text: text.clone(),
                meta: None,
                source_app: Some("com.apple.Notes".to_owned()),
                timestamp_ms: Some(base_ts + 3_000_000 + i as i64 * 1000),
                formats: vec![NewClipFormat {
                    format: "text/plain".to_owned(),
                    data: text.into_bytes(),
                }],
                files: Vec::new(),
            })
            .await
            .unwrap();
    }
    println!(
        "[write] upsert @ maxCount=1000:  {}",
        fmt_us(t.elapsed(), n_write)
    );

    let dup_text = "新复制的剪贴板内容用于测试满额写入淘汰速度 #0".to_owned();
    let t = Instant::now();
    for i in 0..n_write {
        engine
            .upsert_clip(NewClip {
                kind: ClipKind::Text,
                hash: hash_text(&dup_text),
                preview: make_text_preview(&dup_text),
                search_text: dup_text.clone(),
                meta: None,
                source_app: Some("com.apple.Notes".to_owned()),
                timestamp_ms: Some(base_ts + 4_000_000 + i as i64 * 1000),
                formats: vec![NewClipFormat {
                    format: "text/plain".to_owned(),
                    data: dup_text.as_bytes().to_vec(),
                }],
                files: Vec::new(),
            })
            .await
            .unwrap();
    }
    println!(
        "[write] upsert dedup hit:        {}",
        fmt_us(t.elapsed(), n_write)
    );

    // 3. Text processing microbenchmarks
    let one_mb_text =
        "这是一段用于测试超大文本预览生成性能的样本数据 line 1234567890   \n".repeat(16_000);
    let n_text = 30;
    let t = Instant::now();
    for _ in 0..n_text {
        let p = make_text_preview(&one_mb_text);
        assert!(!p.is_empty());
    }
    println!(
        "[text]  make_text_preview (1MB): {}",
        fmt_us(t.elapsed(), n_text)
    );

    let hundred_kb_ascii = "fn benchmark_ascii_code() { let x = 42; }\n".repeat(2500);
    let n_py = 50;
    let t = Instant::now();
    for _ in 0..n_py {
        let py = build_search_pinyin(&hundred_kb_ascii);
        assert!(py.is_empty());
    }
    println!(
        "[text]  pinyin scan ASCII 100KB: {}",
        fmt_us(t.elapsed(), n_py)
    );

    let hundred_kb_mixed = "剪贴板性能优化测试 Rust SQLite 数据处理引擎\n".repeat(1800);
    let t = Instant::now();
    for _ in 0..n_py {
        let py = build_search_pinyin(&hundred_kb_mixed);
        assert!(!py.is_empty());
    }
    println!(
        "[text]  pinyin build Han 100KB:  {}",
        fmt_us(t.elapsed(), n_py)
    );

    // 4. Image capture (1920x1080 PNG): first capture vs dedup capture
    let big_png = make_sample_png(1920, 1080);
    let img_source = BenchImageSource { png: big_png };
    let t = Instant::now();
    let _ = capture_once(&img_source, &engine).unwrap();
    println!(
        "[image] capture 1080p PNG first: {}",
        fmt_us(t.elapsed(), 1)
    );

    let n_img_dup = 5;
    let t = Instant::now();
    for _ in 0..n_img_dup {
        let _ = capture_once(&img_source, &engine).unwrap();
    }
    println!(
        "[image] capture 1080p PNG dedup: {}",
        fmt_us(t.elapsed(), n_img_dup)
    );

    // 5. Preview paths
    let n_prev = 100;
    let t = Instant::now();
    for _ in 0..n_prev {
        let p = engine.get_preview(normal_text_id).await.unwrap();
        assert!(p.is_some());
    }
    println!(
        "[prev]  get_preview (small txt): {}",
        fmt_us(t.elapsed(), n_prev)
    );

    let n_prev_big = 30;
    let t = Instant::now();
    for _ in 0..n_prev_big {
        let p = engine.get_preview(large_text_id).await.unwrap();
        assert!(p.unwrap().text_truncated);
    }
    println!(
        "[prev]  get_preview (512KB txt): {}",
        fmt_us(t.elapsed(), n_prev_big)
    );

    let n_app = 100;
    let t = Instant::now();
    for _ in 0..n_app {
        let _ = resolve_app_info("com.apple.Safari", dir.path());
    }
    println!(
        "[prev]  resolve_app_info:        {}",
        fmt_us(t.elapsed(), n_app)
    );

    println!("=====================================================================\n");
}
