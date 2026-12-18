use std::{
    fs,
    io::Cursor,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::Duration,
};

use clipboard_rs::ContentFormat;
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use tempfile::TempDir;

use crate::store::{
    ClipKind, ClipListQuery, StoreChangeReason, StoreLimits, db::StoreEngine,
    schema::INLINE_BLOB_THRESHOLD,
};

use super::{
    CaptureOutcome, ClipboardSource, DEBOUNCE_DURATION, DebouncedCapturer, SELF_WRITE_FORMAT,
    THUMBNAIL_MAX_EDGE, capture_once, normalize_file_path, should_skip_formats,
};

#[derive(Default, Clone)]
struct MockSnapshot {
    formats: Vec<String>,
    buffers: std::collections::HashMap<String, Vec<u8>>,
    text: Option<String>,
    html: Option<String>,
    rtf: Option<String>,
    files: Option<Vec<String>>,
    image_png: Option<Vec<u8>>,
}

#[derive(Clone)]
struct MockClipboard {
    state: Arc<Mutex<MockSnapshot>>,
    reads: Arc<AtomicUsize>,
}

impl MockClipboard {
    fn new(snapshot: MockSnapshot) -> Self {
        Self {
            state: Arc::new(Mutex::new(snapshot)),
            reads: Arc::new(AtomicUsize::new(0)),
        }
    }

    fn set(&self, snapshot: MockSnapshot) {
        *self.state.lock().unwrap() = snapshot;
    }

    fn read_count(&self) -> usize {
        self.reads.load(Ordering::SeqCst)
    }
}

impl ClipboardSource for MockClipboard {
    fn available_formats(&self) -> Vec<String> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        self.state.lock().unwrap().formats.clone()
    }

    fn has(&self, format: ContentFormat) -> bool {
        let s = self.state.lock().unwrap();
        match format {
            ContentFormat::Text => s.text.is_some(),
            ContentFormat::Html => s.html.is_some(),
            ContentFormat::Rtf => s.rtf.is_some(),
            ContentFormat::Files => s.files.is_some(),
            ContentFormat::Image => s.image_png.is_some(),
            ContentFormat::Other(name) => s
                .formats
                .iter()
                .any(|existing| existing.eq_ignore_ascii_case(&name)),
        }
    }

    fn get_buffer(&self, format: &str) -> Option<Vec<u8>> {
        self.state.lock().unwrap().buffers.get(format).cloned()
    }

    fn get_text(&self) -> Option<String> {
        self.state.lock().unwrap().text.clone()
    }

    fn get_html(&self) -> Option<String> {
        self.state.lock().unwrap().html.clone()
    }

    fn get_rtf(&self) -> Option<String> {
        self.state.lock().unwrap().rtf.clone()
    }

    fn get_files(&self) -> Option<Vec<String>> {
        self.state.lock().unwrap().files.clone()
    }

    fn get_image_png(&self) -> Option<Vec<u8>> {
        self.state.lock().unwrap().image_png.clone()
    }
}

fn make_test_png(width: u32, height: u32) -> Vec<u8> {
    let mut img = RgbaImage::new(width, height);
    for (x, y, pixel) in img.enumerate_pixels_mut() {
        *pixel = Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255]);
    }
    let mut out = Vec::new();
    DynamicImage::ImageRgba8(img)
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .expect("encode test png");
    out
}

#[tokio::test]
async fn priority_order_files_over_image_over_rich_over_text() {
    let dir = TempDir::new().unwrap();
    let store = StoreEngine::open(dir.path()).unwrap();

    let file_path = dir.path().join("report.txt");
    let sub_dir = dir.path().join("folder_a");
    fs::write(&file_path, b"hello file").unwrap();
    fs::create_dir(&sub_dir).unwrap();

    let png = make_test_png(32, 32);

    // 1. All four present -> Files wins
    let mock = MockClipboard::new(MockSnapshot {
        formats: vec!["public.file-url".into(), "public.utf8-plain-text".into()],
        files: Some(vec![
            file_path.to_string_lossy().into_owned(),
            sub_dir.to_string_lossy().into_owned(),
        ]),
        image_png: Some(png.clone()),
        html: Some("<b>hi</b>".into()),
        text: Some("report.txt".into()),
        ..Default::default()
    });
    let CaptureOutcome::Inserted(files_id) = capture_once(&mock, &store).unwrap() else {
        panic!("expected files clip insert");
    };
    let item = store.get_clip(files_id).await.unwrap().unwrap();
    assert_eq!(item.kind, ClipKind::Files);
    assert_eq!(item.preview, "report.txt 等 2 项");
    let meta: serde_json::Value = serde_json::from_str(item.meta.as_deref().unwrap()).unwrap();
    assert_eq!(meta["fileCount"], 2);
    // A directory has no cheap size, so the total is omitted rather than understated.
    assert!(meta.get("totalSize").is_none());
    let stored_files = store.get_files(files_id).await.unwrap();
    assert_eq!(stored_files.len(), 2);
    assert!(!stored_files[0].is_dir);
    assert_eq!(stored_files[0].size, Some(10));
    assert!(stored_files[1].is_dir);
    assert_eq!(stored_files[1].size, None);

    // 2. Image + Rich + Text (no files) -> Image wins
    mock.set(MockSnapshot {
        formats: vec!["public.png".into(), "public.html".into()],
        image_png: Some(png),
        html: Some("<img src='x'/>".into()),
        text: Some("alt".into()),
        ..Default::default()
    });
    let CaptureOutcome::Inserted(img_id) = capture_once(&mock, &store).unwrap() else {
        panic!("expected image clip insert");
    };
    assert_eq!(
        store.get_clip(img_id).await.unwrap().unwrap().kind,
        ClipKind::Image
    );

    // 3. Rich (HTML + RTF + Text) -> Rich wins and stores all formats
    mock.set(MockSnapshot {
        formats: vec![
            "public.html".into(),
            "public.rtf".into(),
            "public.utf8-plain-text".into(),
        ],
        html: Some("<p>Hello <b>World</b></p>".into()),
        rtf: Some(r"{\rtf1 Hello World}".into()),
        text: Some("Hello World".into()),
        ..Default::default()
    });
    let CaptureOutcome::Inserted(rich_id) = capture_once(&mock, &store).unwrap() else {
        panic!("expected rich clip insert");
    };
    let rich_item = store.get_clip(rich_id).await.unwrap().unwrap();
    assert_eq!(rich_item.kind, ClipKind::Rich);
    assert_eq!(rich_item.preview, "Hello World");
    let rich_formats = store.get_formats(rich_id).await.unwrap();
    let names: Vec<&str> = rich_formats.iter().map(|f| f.format.as_str()).collect();
    assert_eq!(names, vec!["text/html", "text/plain", "text/rtf"]);

    // 4. Plain text only -> Text
    mock.set(MockSnapshot {
        formats: vec!["public.utf8-plain-text".into()],
        text: Some("plain text clip".into()),
        ..Default::default()
    });
    let CaptureOutcome::Inserted(text_id) = capture_once(&mock, &store).unwrap() else {
        panic!("expected text clip insert");
    };
    let text_item = store.get_clip(text_id).await.unwrap().unwrap();
    assert_eq!(text_item.kind, ClipKind::Text);
    assert_eq!(text_item.preview, "plain text clip");
}

#[tokio::test]
async fn copied_image_file_gets_thumbnail_and_previews_as_image() {
    let dir = TempDir::new().unwrap();
    let store = StoreEngine::open(dir.path().join("data")).unwrap();
    let image_path = dir.path().join("photo.PNG");
    fs::write(&image_path, make_test_png(400, 100)).unwrap();
    let image_path = image_path.to_string_lossy().into_owned();

    let mock = MockClipboard::new(MockSnapshot {
        formats: vec!["public.file-url".into()],
        files: Some(vec![image_path.clone()]),
        ..Default::default()
    });
    let CaptureOutcome::Inserted(id) = capture_once(&mock, &store).unwrap() else {
        panic!("expected files clip insert");
    };
    let item = store.get_clip(id).await.unwrap().unwrap();
    assert_eq!(item.kind, ClipKind::Files);
    let meta: serde_json::Value = serde_json::from_str(item.meta.as_deref().unwrap()).unwrap();
    assert_eq!(meta["width"], 400);
    assert_eq!(meta["height"], 100);
    assert!(meta["totalSize"].as_i64().unwrap() > 0);
    let thumb_rel = meta["thumbPath"].as_str().unwrap();
    let thumb = image::open(dir.path().join("data").join(thumb_rel)).unwrap();
    assert_eq!(thumb.width(), THUMBNAIL_MAX_EDGE);

    let preview = store.get_preview(id).await.unwrap().unwrap();
    assert_eq!(preview.image_path.as_deref(), Some(image_path.as_str()));
    assert_eq!(
        (preview.image_width, preview.image_height),
        (Some(400), Some(100))
    );

    // Once the original is gone the preview falls back to the stored thumbnail.
    fs::remove_file(&image_path).unwrap();
    let preview = store.get_preview(id).await.unwrap().unwrap();
    assert_eq!(preview.image_path.as_deref(), Some(thumb_rel));
}

#[tokio::test]
async fn skips_self_write_and_concealed_or_transient_markers() {
    let dir = TempDir::new().unwrap();
    let store = StoreEngine::open(dir.path()).unwrap();

    for marker in [
        SELF_WRITE_FORMAT,
        "org.nspasteboard.ConcealedType",
        "org.nspasteboard.TransientType",
        "ExcludeClipboardContentFromMonitorProcessing",
        "excludeclipboardcontentfrommonitorprocessing",
    ] {
        assert!(should_skip_formats(&[marker.to_owned()]));
        let mock = MockClipboard::new(MockSnapshot {
            formats: vec!["public.utf8-plain-text".into(), marker.to_owned()],
            text: Some("super-secret-password".into()),
            ..Default::default()
        });
        assert_eq!(
            capture_once(&mock, &store).unwrap(),
            CaptureOutcome::SkippedMarker
        );
    }

    let list = store
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(list.total, 0);
}

#[tokio::test]
async fn dedup_and_large_blob_storage() {
    let dir = TempDir::new().unwrap();
    let store = StoreEngine::open(dir.path()).unwrap();

    let large_text = "A".repeat(INLINE_BLOB_THRESHOLD + 2048);
    let mock = MockClipboard::new(MockSnapshot {
        formats: vec!["public.utf8-plain-text".into()],
        text: Some(large_text.clone()),
        ..Default::default()
    });

    let CaptureOutcome::Inserted(id1) = capture_once(&mock, &store).unwrap() else {
        panic!("expected insert");
    };
    let formats = store.get_formats(id1).await.unwrap();
    assert_eq!(formats.len(), 1);
    assert!(formats[0].blob_path.is_some());
    assert_eq!(formats[0].data, large_text.as_bytes());

    // Capturing the exact same content again deduplicates instead of inserting a new row
    assert_eq!(
        capture_once(&mock, &store).unwrap(),
        CaptureOutcome::Deduplicated(id1)
    );
    assert_eq!(store.usage().await.unwrap().count, 1);
}

#[tokio::test]
async fn image_thumbnail_generation_and_size_limit() {
    let dir = TempDir::new().unwrap();
    let store = StoreEngine::open(dir.path()).unwrap();

    let png = make_test_png(600, 300);
    let mock = MockClipboard::new(MockSnapshot {
        formats: vec!["public.png".into()],
        image_png: Some(png.clone()),
        ..Default::default()
    });

    let CaptureOutcome::Inserted(id) = capture_once(&mock, &store).unwrap() else {
        panic!("expected image insert");
    };
    let item = store.get_clip(id).await.unwrap().unwrap();
    let meta: serde_json::Value = serde_json::from_str(item.meta.as_deref().unwrap()).unwrap();
    assert_eq!(meta["width"], 600);
    assert_eq!(meta["height"], 300);
    let thumb_rel = meta["thumbPath"].as_str().unwrap();
    assert!(thumb_rel.starts_with("thumbs/") && thumb_rel.ends_with(".png"));

    let thumb_path = dir.path().join(thumb_rel);
    assert!(thumb_path.is_file());
    let thumb_img = image::open(&thumb_path).unwrap();
    assert!(thumb_img.width() <= THUMBNAIL_MAX_EDGE);
    assert!(thumb_img.height() <= THUMBNAIL_MAX_EDGE);
    assert_eq!(thumb_img.width(), THUMBNAIL_MAX_EDGE);
    assert_eq!(thumb_img.height(), THUMBNAIL_MAX_EDGE / 2);

    // Oversized image should be skipped before writing any thumbnail or DB row.
    store
        .set_limits(StoreLimits {
            max_image_bytes: (png.len() as u64) - 1,
            ..Default::default()
        })
        .await
        .unwrap();
    let big_png = make_test_png(640, 320);
    assert!(big_png.len() >= png.len());
    let big_sha = crate::store::types::sha256_hex(&big_png);
    mock.set(MockSnapshot {
        formats: vec!["public.png".into()],
        image_png: Some(big_png),
        ..Default::default()
    });
    assert_eq!(
        capture_once(&mock, &store).unwrap(),
        CaptureOutcome::SkippedOversized
    );
    assert!(!dir.path().join(format!("thumbs/{big_sha}.png")).exists());
}

#[tokio::test]
async fn debouncer_coalesces_burst_and_respects_pause_and_emits_change() {
    let dir = TempDir::new().unwrap();
    let store = Arc::new(StoreEngine::open(dir.path()).unwrap());
    let mut rx = store.subscribe_changes();

    let mock = MockClipboard::new(MockSnapshot {
        formats: vec!["public.utf8-plain-text".into()],
        text: Some("v1".into()),
        ..Default::default()
    });
    let mut debouncer = DebouncedCapturer::start(
        Arc::clone(&store),
        Box::new(mock.clone()),
        DEBOUNCE_DURATION,
    )
    .unwrap();

    // Burst 5 rapid updates within 20 ms -> should coalesce into 1 read of the final value ("v5")
    for idx in 1..=5 {
        mock.set(MockSnapshot {
            formats: vec!["public.utf8-plain-text".into()],
            text: Some(format!("v{idx}")),
            ..Default::default()
        });
        debouncer.notify_change();
        thread::sleep(Duration::from_millis(5));
    }

    let event = tokio::time::timeout(Duration::from_secs(1), rx.recv())
        .await
        .expect("change event emitted after debounce")
        .unwrap();
    assert_eq!(event.reason, StoreChangeReason::Upsert);
    assert_eq!(mock.read_count(), 1);

    let list = store
        .list(ClipListQuery {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(list.total, 1);
    assert_eq!(list.items[0].preview, "v5");

    // Pause toggle: notifications while paused must not read clipboard or insert
    store.set_paused(true);
    mock.set(MockSnapshot {
        formats: vec!["public.utf8-plain-text".into()],
        text: Some("ignored while paused".into()),
        ..Default::default()
    });
    debouncer.notify_change();
    thread::sleep(Duration::from_millis(120));
    assert_eq!(mock.read_count(), 1);
    assert_eq!(store.usage().await.unwrap().count, 1);

    // Resume: next notification is captured
    store.set_paused(false);
    mock.set(MockSnapshot {
        formats: vec!["public.utf8-plain-text".into()],
        text: Some("resumed clip".into()),
        ..Default::default()
    });
    debouncer.notify_change();

    let event2 = tokio::time::timeout(Duration::from_secs(1), rx.recv())
        .await
        .expect("change event after resume")
        .unwrap();
    assert_eq!(event2.reason, StoreChangeReason::Upsert);
    assert_eq!(store.usage().await.unwrap().count, 2);

    debouncer.stop();
}

#[test]
fn normalizes_file_urls_with_percent_encoding() {
    assert_eq!(
        normalize_file_path("file:///Users/test/My%20Doc%20%E4%B8%AD%E6%96%87.txt"),
        "/Users/test/My Doc 中文.txt"
    );
    assert_eq!(
        normalize_file_path("file://localhost/tmp/a%20b.png"),
        "/tmp/a b.png"
    );
    assert_eq!(normalize_file_path("/tmp/plain.txt"), "/tmp/plain.txt");
}

#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "writes to the real system pasteboard; run with `cargo test -- --ignored`"]
async fn live_macos_clipboard_watcher_end_to_end() {
    use clipboard_rs::{
        Clipboard, ClipboardContent, ClipboardContext, RustImageData, common::RustImage,
    };

    use super::CaptureService;

    let dir = TempDir::new().unwrap();
    let store = Arc::new(StoreEngine::open(dir.path()).unwrap());
    let mut rx = store.subscribe_changes();
    let ctx = ClipboardContext::new().expect("macos pasteboard context");

    // Ensure pasteboard changeCount is non-zero before starting watcher
    // (clipboard-rs skips the first transition when initial changeCount == 0).
    let _ = ctx.set_text("myclip-test-warmup".to_owned());

    let mut service = CaptureService::start(Arc::clone(&store)).expect("start capture service");
    // Give the watcher thread a moment to capture its baseline changeCount.
    thread::sleep(Duration::from_millis(50));

    // 1. Plain text
    let unique = format!("myclip-live-test-{}", std::process::id());
    ctx.set_text(unique.clone()).unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("plain text captured")
        .unwrap();
    assert_eq!(ev.reason, StoreChangeReason::Upsert);
    let text_id = ev.clip_id.unwrap();
    let item = store.get_clip(text_id).await.unwrap().unwrap();
    assert_eq!(item.kind, ClipKind::Text);
    assert_eq!(item.preview, unique);

    // 2. Self-write marked clip must be skipped
    ctx.set(vec![
        ClipboardContent::Text(format!("{unique}-self-write")),
        ClipboardContent::Other(SELF_WRITE_FORMAT.to_owned(), b"1".to_vec()),
    ])
    .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(450), rx.recv())
            .await
            .is_err(),
        "self-write should not trigger capture"
    );

    // 3. Rich text (HTML + plain)
    ctx.set(vec![
        ClipboardContent::Text("Rich Hello".to_owned()),
        ClipboardContent::Html("<b>Rich Hello</b>".to_owned()),
    ])
    .unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("rich text captured")
        .unwrap();
    let rich_item = store.get_clip(ev.clip_id.unwrap()).await.unwrap().unwrap();
    assert_eq!(rich_item.kind, ClipKind::Rich);

    // 4. Image -> stored with thumbnail
    let png = make_test_png(320, 160);
    let img_data = RustImageData::from_bytes(&png).unwrap();
    ctx.set_image(img_data).unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("image captured")
        .unwrap();
    let img_item = store.get_clip(ev.clip_id.unwrap()).await.unwrap().unwrap();
    assert_eq!(img_item.kind, ClipKind::Image);
    let meta: serde_json::Value = serde_json::from_str(img_item.meta.as_deref().unwrap()).unwrap();
    let thumb_rel = meta["thumbPath"].as_str().unwrap();
    assert!(dir.path().join(thumb_rel).is_file());

    // 5. Files
    let sample_file = dir.path().join("sample.md");
    fs::write(&sample_file, b"# sample").unwrap();
    ctx.set_files(vec![sample_file.to_string_lossy().into_owned()])
        .unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("files captured")
        .unwrap();
    let file_item = store.get_clip(ev.clip_id.unwrap()).await.unwrap().unwrap();
    assert_eq!(file_item.kind, ClipKind::Files);
    assert_eq!(file_item.preview, "sample.md");

    // 6. Repeat plain text -> deduplicates existing text_id
    ctx.set_text(unique).unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("dedup captured")
        .unwrap();
    assert_eq!(ev.clip_id, Some(text_id));
    assert_eq!(store.usage().await.unwrap().count, 4);

    service.stop();
}

#[test]
fn can_include_in_clipboard_history_respects_dword_value() {
    use super::processor::{WIN_CAN_INCLUDE_HISTORY_FORMAT, should_skip_can_include_history};

    assert!(should_skip_can_include_history(Some(&0u32.to_le_bytes())));
    assert!(should_skip_can_include_history(Some(&[])));
    assert!(!should_skip_can_include_history(Some(&1u32.to_le_bytes())));
    assert!(!should_skip_can_include_history(None));

    let dir = TempDir::new().unwrap();
    let store = StoreEngine::open(dir.path()).unwrap();

    // DWORD = 0 -> skip
    let mut blocked_snap = MockSnapshot {
        formats: vec![WIN_CAN_INCLUDE_HISTORY_FORMAT.to_owned()],
        text: Some("secret-from-win-app".to_owned()),
        ..Default::default()
    };
    blocked_snap.buffers.insert(
        WIN_CAN_INCLUDE_HISTORY_FORMAT.to_owned(),
        0u32.to_le_bytes().to_vec(),
    );
    let blocked = MockClipboard::new(blocked_snap);
    assert_eq!(
        capture_once(&blocked, &store).unwrap(),
        CaptureOutcome::SkippedMarker
    );

    // DWORD = 1 -> allow
    let mut allowed_snap = MockSnapshot {
        formats: vec![WIN_CAN_INCLUDE_HISTORY_FORMAT.to_owned()],
        text: Some("public-from-win-app".to_owned()),
        ..Default::default()
    };
    allowed_snap.buffers.insert(
        WIN_CAN_INCLUDE_HISTORY_FORMAT.to_owned(),
        1u32.to_le_bytes().to_vec(),
    );
    let allowed = MockClipboard::new(allowed_snap);
    assert!(matches!(
        capture_once(&allowed, &store).unwrap(),
        CaptureOutcome::Inserted(_)
    ));
}

#[test]
fn normalizes_windows_file_urls_and_c_hdrop_paths() {
    assert_eq!(
        normalize_file_path("file:///C:/Users/demo/hello%20world.txt"),
        "C:/Users/demo/hello world.txt"
    );
    assert_eq!(
        normalize_file_path("C:\\Users\\demo\\notes.md\0"),
        "C:\\Users\\demo\\notes.md"
    );
}
