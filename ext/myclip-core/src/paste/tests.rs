//! Unit and macOS pasteboard integration tests for the paste-back service.

use std::{fs, path::Path, sync::Mutex, time::Duration};

use tempfile::TempDir;

use crate::store::{
    ClipKind, NewClip, NewClipFile, NewClipFormat, UpsertOutcome,
    db::StoreEngine,
    types::{hash_files, hash_rich},
};
#[cfg(target_os = "macos")]
use crate::{
    capture::should_skip_formats,
    store::types::{hash_image, hash_text},
};

use super::{
    AccessibilityStatus, ClipboardWritePayload, CopyOptions, FOCUS_RESTORE_TIMEOUT, PasteBackend,
    PasteError, PasteOptions, PasteOutcome, PasteTarget, check_files_for_ids, evaluate_clip_files,
    execute_copy, execute_paste, prepare_payload, set_target_pid,
};

#[derive(Debug, Clone, PartialEq, Eq)]
enum MockCall {
    Write(ClipboardWritePayload),
    RestoreFocus {
        target_pid: Option<i32>,
        timeout: Duration,
    },
    SendShortcut,
}

struct MockPasteBackend {
    accessibility: AccessibilityStatus,
    shortcut_error: Option<String>,
    calls: Mutex<Vec<MockCall>>,
}

impl MockPasteBackend {
    fn new(accessibility: AccessibilityStatus) -> Self {
        Self {
            accessibility,
            shortcut_error: None,
            calls: Mutex::new(Vec::new()),
        }
    }

    fn with_shortcut_error(mut self, msg: &str) -> Self {
        self.shortcut_error = Some(msg.to_owned());
        self
    }

    fn calls(&self) -> Vec<MockCall> {
        self.calls.lock().unwrap().clone()
    }
}

impl PasteBackend for MockPasteBackend {
    fn write_payload(&self, payload: &ClipboardWritePayload) -> Result<(), PasteError> {
        self.calls
            .lock()
            .unwrap()
            .push(MockCall::Write(payload.clone()));
        Ok(())
    }

    fn accessibility_status(&self) -> AccessibilityStatus {
        self.accessibility
    }

    fn restore_focus(
        &self,
        target_pid: Option<i32>,
        timeout: Duration,
    ) -> Result<bool, PasteError> {
        self.calls.lock().unwrap().push(MockCall::RestoreFocus {
            target_pid,
            timeout,
        });
        Ok(true)
    }

    fn send_paste_shortcut(&self, _target: PasteTarget) -> Result<(), PasteError> {
        self.calls.lock().unwrap().push(MockCall::SendShortcut);
        if let Some(ref msg) = self.shortcut_error {
            return Err(PasteError::Platform(msg.clone()));
        }
        Ok(())
    }
}

async fn insert_clip(store: &StoreEngine, clip: NewClip) -> i64 {
    match store.upsert_clip(clip).await.unwrap() {
        UpsertOutcome::Inserted(id) | UpsertOutcome::Deduplicated(id) => id,
        UpsertOutcome::Skipped => panic!("unexpected skip in test"),
    }
}

#[test]
fn prepare_payload_handles_text_rich_image_and_plain_modes() {
    // Rich clip: full mode writes plain + HTML + RTF; plain mode writes only plain text.
    let rich_formats = vec![
        crate::store::StoredClipFormat {
            format: "text/plain".into(),
            data: b"Hello World".to_vec(),
            blob_path: None,
            size: 11,
        },
        crate::store::StoredClipFormat {
            format: "text/html".into(),
            data: b"<b>Hello World</b>".to_vec(),
            blob_path: None,
            size: 18,
        },
        crate::store::StoredClipFormat {
            format: "text/rtf".into(),
            data: b"{\\rtf1 Hello World}".to_vec(),
            blob_path: None,
            size: 19,
        },
    ];

    let full = prepare_payload(
        ClipKind::Rich,
        "Hello World",
        &rich_formats,
        &[],
        false,
        |_| true,
    )
    .unwrap();
    assert_eq!(
        full,
        ClipboardWritePayload::RichOrText {
            plain: Some("Hello World".into()),
            html: Some("<b>Hello World</b>".into()),
            rtf: Some("{\\rtf1 Hello World}".into()),
        }
    );

    let plain = prepare_payload(
        ClipKind::Rich,
        "Hello World",
        &rich_formats,
        &[],
        true,
        |_| true,
    )
    .unwrap();
    assert_eq!(
        plain,
        ClipboardWritePayload::RichOrText {
            plain: Some("Hello World".into()),
            html: None,
            rtf: None,
        }
    );

    // Rich clip without text/plain falls back to stripped HTML in plain mode.
    let html_only = vec![crate::store::StoredClipFormat {
        format: "text/html".into(),
        data: b"<p>Hello <b>MyClip</b></p>".to_vec(),
        blob_path: None,
        size: 26,
    }];
    let stripped =
        prepare_payload(ClipKind::Rich, "fallback", &html_only, &[], true, |_| true).unwrap();
    assert_eq!(
        stripped,
        ClipboardWritePayload::RichOrText {
            plain: Some("Hello MyClip".into()),
            html: None,
            rtf: None,
        }
    );

    // Rich clip with tag-only HTML falls back to preview in plain mode instead of empty string.
    let tag_only_html = vec![crate::store::StoredClipFormat {
        format: "text/html".into(),
        data: b"<div>  <br/> </div>".to_vec(),
        blob_path: None,
        size: 19,
    }];
    let tag_only_fallback = prepare_payload(
        ClipKind::Rich,
        "preview fallback",
        &tag_only_html,
        &[],
        true,
        |_| true,
    )
    .unwrap();
    assert_eq!(
        tag_only_fallback,
        ClipboardWritePayload::RichOrText {
            plain: Some("preview fallback".into()),
            html: None,
            rtf: None,
        }
    );

    // Image clip writes PNG bytes.
    let png_formats = vec![crate::store::StoredClipFormat {
        format: "image/png".into(),
        data: vec![0x89, b'P', b'N', b'G'],
        blob_path: None,
        size: 4,
    }];
    let img = prepare_payload(ClipKind::Image, "4x4", &png_formats, &[], false, |_| true).unwrap();
    assert_eq!(
        img,
        ClipboardWritePayload::ImagePng(vec![0x89, b'P', b'N', b'G'])
    );
}

#[test]
fn prepare_payload_validates_missing_files_and_supports_plain_paths() {
    let files = vec![
        crate::store::StoredClipFile {
            idx: 0,
            path: "/tmp/exists-1.txt".into(),
            name: "exists-1.txt".into(),
            is_dir: false,
            size: Some(10),
            mtime: None,
        },
        crate::store::StoredClipFile {
            idx: 1,
            path: "/tmp/missing.txt".into(),
            name: "missing.txt".into(),
            is_dir: false,
            size: Some(20),
            mtime: None,
        },
        crate::store::StoredClipFile {
            idx: 2,
            path: "/tmp/exists-2.txt".into(),
            name: "exists-2.txt".into(),
            is_dir: false,
            size: Some(30),
            mtime: None,
        },
    ];

    let exists_some = |p: &Path| p != Path::new("/tmp/missing.txt");

    // Full mode keeps only existing paths in original order.
    let partial = prepare_payload(
        ClipKind::Files,
        "exists-1.txt",
        &[],
        &files,
        false,
        exists_some,
    )
    .unwrap();
    assert_eq!(
        partial,
        ClipboardWritePayload::Files(vec!["/tmp/exists-1.txt".into(), "/tmp/exists-2.txt".into(),])
    );

    // Plain mode joins existing paths with newlines.
    let plain_paths = prepare_payload(
        ClipKind::Files,
        "exists-1.txt",
        &[],
        &files,
        true,
        exists_some,
    )
    .unwrap();
    assert_eq!(
        plain_paths,
        ClipboardWritePayload::RichOrText {
            plain: Some("/tmp/exists-1.txt\n/tmp/exists-2.txt".into()),
            html: None,
            rtf: None,
        }
    );

    // All missing -> PasteError::AllFilesMissing (forbids paste).
    let err = prepare_payload(ClipKind::Files, "exists-1.txt", &[], &files, false, |_| {
        false
    })
    .unwrap_err();
    assert!(matches!(err, PasteError::AllFilesMissing));

    let status = evaluate_clip_files(42, &files, exists_some);
    assert_eq!(status.clip_id, 42);
    assert_eq!(status.total, 3);
    assert_eq!(status.existing, 2);
    assert_eq!(status.missing, 1);
    assert!(!status.all_missing);
    assert!(status.files[0].exists);
    assert!(!status.files[1].exists);
    assert!(status.files[2].exists);

    let all_gone = evaluate_clip_files(42, &files, |_| false);
    assert!(all_gone.all_missing);
    assert_eq!(all_gone.existing, 0);
    assert_eq!(all_gone.missing, 3);
}

#[tokio::test]
async fn execute_paste_handles_accessibility_focus_restore_and_usage_stats() {
    let dir = TempDir::new().unwrap();
    let store = StoreEngine::open(dir.path()).unwrap();

    let id = insert_clip(
        &store,
        NewClip {
            kind: ClipKind::Rich,
            hash: hash_rich("hello", "<b>hello</b>"),
            preview: "hello".into(),
            search_text: "hello".into(),
            meta: None,
            source_app: None,
            timestamp_ms: Some(1_000),
            formats: vec![
                NewClipFormat {
                    format: "text/plain".into(),
                    data: b"hello".to_vec(),
                },
                NewClipFormat {
                    format: "text/html".into(),
                    data: b"<b>hello</b>".to_vec(),
                },
            ],
            files: Vec::new(),
        },
    )
    .await;

    // 1. Accessibility granted, restore_focus = true -> restores focus (<= 300ms) then sends shortcut.
    set_target_pid(Some(4321));
    let granted = MockPasteBackend::new(AccessibilityStatus::Granted);
    let outcome = execute_paste(
        &store,
        &granted,
        id,
        PasteOptions {
            plain: Some(false),
            restore_focus: Some(true),
        },
    )
    .await
    .unwrap();
    assert_eq!(outcome, PasteOutcome::Pasted);
    assert_eq!(
        granted.calls(),
        vec![
            MockCall::Write(ClipboardWritePayload::RichOrText {
                plain: Some("hello".into()),
                html: Some("<b>hello</b>".into()),
                rtf: None,
            }),
            MockCall::RestoreFocus {
                target_pid: Some(4321),
                timeout: FOCUS_RESTORE_TIMEOUT,
            },
            MockCall::SendShortcut,
        ]
    );
    let after = store.get_clip(id).await.unwrap().unwrap();
    assert_eq!(after.use_count, 1);
    assert!(after.last_used_at > 1_000);
    set_target_pid(None);

    // 2. Accessibility denied -> degrades to CopiedOnly without restoring focus or sending shortcut.
    let denied = MockPasteBackend::new(AccessibilityStatus::Denied);
    let outcome_denied = execute_paste(
        &store,
        &denied,
        id,
        PasteOptions {
            plain: Some(true),
            restore_focus: Some(true),
        },
    )
    .await
    .unwrap();
    assert_eq!(outcome_denied, PasteOutcome::CopiedOnly);
    assert_eq!(
        denied.calls(),
        vec![MockCall::Write(ClipboardWritePayload::RichOrText {
            plain: Some("hello".into()),
            html: None,
            rtf: None,
        })]
    );

    // 3. Shortcut synthesis failure -> degrades gracefully to CopiedOnly.
    let failing =
        MockPasteBackend::new(AccessibilityStatus::Granted).with_shortcut_error("CGEvent failed");
    let outcome_fail = execute_paste(&store, &failing, id, PasteOptions::default())
        .await
        .unwrap();
    assert_eq!(outcome_fail, PasteOutcome::CopiedOnly);

    // 4. Copy writes payload without sending shortcut or incrementing use_count.
    let before_copy_count = store.get_clip(id).await.unwrap().unwrap().use_count;
    let copy_backend = MockPasteBackend::new(AccessibilityStatus::Granted);
    execute_copy(
        &store,
        &copy_backend,
        id,
        CopyOptions { plain: Some(false) },
    )
    .await
    .unwrap();
    assert_eq!(
        copy_backend.calls(),
        vec![MockCall::Write(ClipboardWritePayload::RichOrText {
            plain: Some("hello".into()),
            html: Some("<b>hello</b>".into()),
            rtf: None,
        })]
    );
    assert_eq!(
        store.get_clip(id).await.unwrap().unwrap().use_count,
        before_copy_count
    );

    // 5. Missing clip id returns ClipNotFound.
    let err = execute_paste(&store, &granted, 999_999, PasteOptions::default())
        .await
        .unwrap_err();
    assert!(matches!(err, PasteError::ClipNotFound(999_999)));
}

#[tokio::test]
async fn check_files_for_ids_and_stale_file_paste_rejection() {
    let dir = TempDir::new().unwrap();
    let store = StoreEngine::open(dir.path()).unwrap();

    let kept = dir.path().join("kept.txt");
    let deleted = dir.path().join("deleted.txt");
    fs::write(&kept, b"ok").unwrap();
    fs::write(&deleted, b"bye").unwrap();

    let kept_path = kept.to_string_lossy().into_owned();
    let deleted_path = deleted.to_string_lossy().into_owned();

    let id = insert_clip(
        &store,
        NewClip {
            kind: ClipKind::Files,
            hash: hash_files(&[kept_path.clone(), deleted_path.clone()]),
            preview: "kept.txt 等 2 项".into(),
            search_text: format!("{kept_path}\n{deleted_path}"),
            meta: None,
            source_app: None,
            timestamp_ms: None,
            formats: Vec::new(),
            files: vec![
                NewClipFile {
                    path: kept_path.clone(),
                    name: "kept.txt".into(),
                    is_dir: false,
                    size: Some(2),
                    mtime: None,
                },
                NewClipFile {
                    path: deleted_path.clone(),
                    name: "deleted.txt".into(),
                    is_dir: false,
                    size: Some(3),
                    mtime: None,
                },
            ],
        },
    )
    .await;

    // Delete one file -> check_files reports 1 existing / 1 missing, paste writes only kept.txt.
    fs::remove_file(&deleted).unwrap();
    let statuses = check_files_for_ids(&store, vec![id]).await.unwrap();
    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0].total, 2);
    assert_eq!(statuses[0].existing, 1);
    assert_eq!(statuses[0].missing, 1);
    assert!(!statuses[0].all_missing);

    let backend = MockPasteBackend::new(AccessibilityStatus::Granted);
    execute_paste(&store, &backend, id, PasteOptions::default())
        .await
        .unwrap();
    assert_eq!(
        backend.calls()[0],
        MockCall::Write(ClipboardWritePayload::Files(vec![kept_path.clone()]))
    );

    // Delete remaining file -> check_files reports all_missing = true, paste is rejected.
    fs::remove_file(&kept).unwrap();
    let statuses_gone = check_files_for_ids(&store, vec![id]).await.unwrap();
    assert!(statuses_gone[0].all_missing);

    let backend2 = MockPasteBackend::new(AccessibilityStatus::Granted);
    let err = execute_paste(&store, &backend2, id, PasteOptions::default())
        .await
        .unwrap_err();
    assert!(matches!(err, PasteError::AllFilesMissing));
    assert!(backend2.calls().is_empty());
}

#[cfg(target_os = "macos")]
#[test]
fn macos_clipboard_contents_all_formats_with_self_write_marker() {
    use clipboard_rs::ClipboardContent;

    use super::macos::{
        build_clipboard_contents, capture_frontmost_app_pid, is_accessibility_trusted,
        restore_focus_to_pid,
    };

    let custom_formats = |contents: &[ClipboardContent]| -> Vec<String> {
        contents
            .iter()
            .filter_map(|c| match c {
                ClipboardContent::Other(fmt, _) => Some(fmt.clone()),
                _ => None,
            })
            .collect()
    };

    // 1. Plain text
    let plain = build_clipboard_contents(&ClipboardWritePayload::RichOrText {
        plain: Some("MYCLIP_T4_你好".into()),
        html: None,
        rtf: None,
    })
    .unwrap();
    assert!(should_skip_formats(&custom_formats(&plain)));
    assert!(matches!(
        plain.first(),
        Some(ClipboardContent::Text(s)) if s == "MYCLIP_T4_你好"
    ));

    // 2. Rich text (plain + HTML + RTF)
    let rich = build_clipboard_contents(&ClipboardWritePayload::RichOrText {
        plain: Some("Styled".into()),
        html: Some("<b>Styled</b>".into()),
        rtf: Some("{\\rtf1\\ansi \\b Styled\\b0}".into()),
    })
    .unwrap();
    assert!(should_skip_formats(&custom_formats(&rich)));
    assert!(
        rich.iter()
            .any(|c| matches!(c, ClipboardContent::Text(s) if s == "Styled"))
    );
    assert!(
        rich.iter()
            .any(|c| matches!(c, ClipboardContent::Html(s) if s == "<b>Styled</b>"))
    );
    assert!(
        rich.iter()
            .any(|c| matches!(c, ClipboardContent::Rtf(s) if s.contains("Styled")))
    );

    // 3. Image (PNG)
    let png_bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    let img =
        build_clipboard_contents(&ClipboardWritePayload::ImagePng(png_bytes.clone())).unwrap();
    assert!(should_skip_formats(&custom_formats(&img)));
    assert!(img.iter().any(
        |c| matches!(c, ClipboardContent::Other(fmt, bytes) if fmt == "public.png" && bytes == &png_bytes)
    ));

    // 4. Files (existing paths + self-write marker)
    let dir = TempDir::new().unwrap();
    let f1 = dir.path().join("alpha file.txt");
    let f2 = dir.path().join("beta.md");
    fs::write(&f1, b"a").unwrap();
    fs::write(&f2, b"b").unwrap();
    let p1 = f1.to_string_lossy().into_owned();
    let p2 = f2.to_string_lossy().into_owned();

    let files =
        build_clipboard_contents(&ClipboardWritePayload::Files(vec![p1.clone(), p2.clone()]))
            .unwrap();
    assert!(should_skip_formats(&custom_formats(&files)));
    assert!(files.iter().any(
        |c| matches!(c, ClipboardContent::Files(paths) if paths == &vec![p1.clone(), p2.clone()])
    ));

    // Sanity check: invalid or missing payloads fail before touching the clipboard.
    assert!(matches!(
        build_clipboard_contents(&ClipboardWritePayload::RichOrText {
            plain: None,
            html: None,
            rtf: None,
        }),
        Err(PasteError::EmptyPayload)
    ));
    assert!(matches!(
        build_clipboard_contents(&ClipboardWritePayload::ImagePng(Vec::new())),
        Err(PasteError::EmptyPayload)
    ));
    assert!(matches!(
        build_clipboard_contents(&ClipboardWritePayload::Files(Vec::new())),
        Err(PasteError::AllFilesMissing)
    ));
    assert!(matches!(
        build_clipboard_contents(&ClipboardWritePayload::Files(vec![
            dir.path()
                .join("missing.txt")
                .to_string_lossy()
                .into_owned()
        ])),
        Err(PasteError::AllFilesMissing)
    ));

    // Sanity check macOS helper calls do not panic and non-target restore returns immediately.
    let _ = is_accessibility_trusted();
    let _ = capture_frontmost_app_pid();
    assert!(!restore_focus_to_pid(None, FOCUS_RESTORE_TIMEOUT).unwrap());
    assert!(!restore_focus_to_pid(Some(std::process::id() as i32), FOCUS_RESTORE_TIMEOUT).unwrap());

    // Verify `.app` bundle path resolution for packaged executables vs non-bundle paths.
    use super::macos::{resolve_app_bundle_path, resolve_current_app_bundle_path};
    assert_eq!(
        resolve_app_bundle_path(Path::new("/Applications/MyClip.app/Contents/MacOS/MyClip")),
        Some(Path::new("/Applications/MyClip.app").to_path_buf())
    );
    assert_eq!(
        resolve_app_bundle_path(Path::new("/Applications/MyClip.app")),
        Some(Path::new("/Applications/MyClip.app").to_path_buf())
    );
    assert_eq!(
        resolve_app_bundle_path(Path::new("/usr/local/bin/myclip")),
        None
    );
    let _ = resolve_current_app_bundle_path();

    // Silence unused helper warnings from store imports on non-macos vs macos.
    let _ = hash_text("x");
    let _ = hash_image(&[1, 2, 3]);
}

#[test]
fn apply_text_transforms_trims_and_strips_tracking_params() {
    use super::{apply_text_transforms, strip_tracking_params_in_text};

    assert_eq!(
        strip_tracking_params_in_text(
            "Check https://example.com/item?id=42&utm_source=x&fbclid=abc#top, ok?"
        ),
        "Check https://example.com/item?id=42#top, ok?"
    );
    assert_eq!(
        strip_tracking_params_in_text("https://example.com/page?utm_medium=social&si=123"),
        "https://example.com/page"
    );
    assert_eq!(
        strip_tracking_params_in_text("plain text without url ?utm_source=1"),
        "plain text without url ?utm_source=1"
    );

    // Modifying a rich payload clears stale HTML/RTF so the cleaned plain text is pasted.
    let modified = apply_text_transforms(
        ClipboardWritePayload::RichOrText {
            plain: Some("  https://example.com/?a=1&utm_campaign=test  ".into()),
            html: Some("<a href='https://example.com/?a=1&utm_campaign=test'>link</a>".into()),
            rtf: Some("{\\rtf1 link}".into()),
        },
        true,
        true,
    );
    assert_eq!(
        modified,
        ClipboardWritePayload::RichOrText {
            plain: Some("https://example.com/?a=1".into()),
            html: None,
            rtf: None,
        }
    );

    // Unchanged rich payload preserves HTML and RTF.
    let preserved = apply_text_transforms(
        ClipboardWritePayload::RichOrText {
            plain: Some("clean text".into()),
            html: Some("<b>clean text</b>".into()),
            rtf: Some("{\\rtf1 clean text}".into()),
        },
        true,
        true,
    );
    assert_eq!(
        preserved,
        ClipboardWritePayload::RichOrText {
            plain: Some("clean text".into()),
            html: Some("<b>clean text</b>".into()),
            rtf: Some("{\\rtf1 clean text}".into()),
        }
    );
}
