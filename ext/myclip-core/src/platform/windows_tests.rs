//! Live Windows E2E tests for clipboard watcher (`WM_CLIPBOARDUPDATE`), 4-format
//! write-back with self-write marker, `ExcludeClipboardContentFromMonitorProcessing` &
//! `CanIncludeInClipboardHistory` skip, `CF_HDROP`, `GetGUIThreadInfo` caret +
//! `SetForegroundWindow` + `SendInput` Ctrl+V in Notepad, and `WH_KEYBOARD_LL` Win+V +
//! browse-key capture + scan-code-preserving replay.

use std::{
    ffi::OsString,
    fs,
    io::Cursor,
    os::windows::ffi::OsStringExt,
    process::Command,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use clipboard_rs::{Clipboard, ClipboardContent, ClipboardContext};
use image::{ImageBuffer, ImageFormat, Rgba};
use tempfile::TempDir;
use tokio::sync::Mutex;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        System::{
            DataExchange::{
                CloseClipboard, IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW,
            },
            Threading::{AttachThreadInput, GetCurrentThreadId},
        },
        UI::{
            Input::KeyboardAndMouse::{
                INPUT, INPUT_0, INPUT_KEYBOARD, KEYBD_EVENT_FLAGS, KEYBDINPUT, KEYEVENTF_KEYUP,
                MAPVK_VK_TO_VSC, MapVirtualKeyW, SendInput, VIRTUAL_KEY, VK_DOWN, VK_LWIN, VK_V,
            },
            WindowsAndMessaging::{
                BringWindowToTop, FindWindowExW, GetForegroundWindow, GetWindowThreadProcessId,
                IsWindowVisible, SW_RESTORE, SendMessageW, SetForegroundWindow, ShowWindow,
                WM_GETTEXT, WM_GETTEXTLENGTH,
            },
        },
    },
    core::{PCWSTR, w},
};

use crate::{
    capture::{
        CaptureOutcome, CaptureService, SELF_WRITE_FORMAT, SystemClipboard,
        WIN_CAN_INCLUDE_HISTORY_FORMAT, capture_once,
    },
    hotkey::{
        CapturedKeyKind, parse_shortcut,
        windows::{set_key_capture_enabled, set_system_shortcut, shutdown_hooks},
    },
    paste::{
        ClipboardWritePayload, FOCUS_RESTORE_TIMEOUT, PasteBackend,
        windows::{
            WindowsPasteBackend, register_clipboard_format, restore_focus_windows, send_ctrl_v,
            set_clipboard_bytes,
        },
    },
    platform::windows_target::{capture_target, enum_windows, last_target_hwnd},
    store::{ClipKind, StoreChangeReason, db::StoreEngine},
};

#[test]
fn live_windows_resolves_cached_shell_file_icons() {
    let dir = TempDir::new().unwrap();
    let data_dir = dir.path().join("data");
    let exe = std::env::current_exe().unwrap();
    let exe = exe.to_string_lossy();

    for (path, is_dir) in [
        (r"C:\not-there\notes.TXT", false),
        (r"C:\not-there\folder", true),
        (exe.as_ref(), false),
    ] {
        let rel = crate::platform::resolve_file_icon(path, is_dir, &data_dir)
            .unwrap_or_else(|| panic!("no shell icon for {path}"));
        assert!(rel.starts_with("file-icons/"));
        let png = image::open(data_dir.join(&rel)).unwrap();
        assert!(png.width() >= 16 && png.width() <= 48);
        assert_eq!(
            crate::platform::resolve_file_icon(path, is_dir, &data_dir),
            Some(rel)
        );
    }
}

static WINDOWS_DESKTOP_LOCK: Mutex<()> = Mutex::const_new(());

fn make_test_png(width: u32, height: u32) -> Vec<u8> {
    let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_fn(width, height, |x, y| {
        Rgba([(x % 255) as u8, (y % 255) as u8, 128, 255])
    });
    let mut bytes = Vec::new();
    img.write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
        .unwrap();
    bytes
}

fn append_win_format(name: &str, data: &[u8]) {
    let fmt = register_clipboard_format(name).unwrap();
    for _ in 0..10 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            set_clipboard_bytes(fmt, data).unwrap();
            let _ = unsafe { CloseClipboard() };
            return;
        }
        thread::sleep(Duration::from_millis(5));
    }
    panic!("OpenClipboard failed when appending {name}");
}

fn is_win_format_present(name: &str) -> bool {
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    let fmt = unsafe { RegisterClipboardFormatW(PCWSTR(wide.as_ptr())) };
    fmt != 0 && unsafe { IsClipboardFormatAvailable(fmt) }.is_ok()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_windows_clipboard_watcher_skip_markers_and_4format_writeback() {
    let _guard = WINDOWS_DESKTOP_LOCK.lock().await;

    let dir = TempDir::new().unwrap();
    let store = Arc::new(StoreEngine::open(dir.path()).unwrap());
    let mut rx = store.subscribe_changes();
    let ctx = ClipboardContext::new().expect("windows clipboard context");

    let mut service =
        CaptureService::start_with_debounce(Arc::clone(&store), Duration::from_millis(30))
            .expect("start Windows clipboard capture service");
    // Give `clipboard-rs` watcher thread a moment to register its `Monitor` listener.
    tokio::time::sleep(Duration::from_millis(50)).await;

    // 1. Plain text via WM_CLIPBOARDUPDATE
    let unique = format!("myclip-win-e2e-{}", std::process::id());
    ctx.set_text(unique.clone()).unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("WM_CLIPBOARDUPDATE should capture plain text")
        .unwrap();
    assert_eq!(ev.reason, StoreChangeReason::Upsert);
    let text_id = ev.clip_id.unwrap();
    let item = store.get_clip(text_id).await.unwrap().unwrap();
    assert_eq!(item.kind, ClipKind::Text);
    assert_eq!(item.preview, unique);

    // 2. ExcludeClipboardContentFromMonitorProcessing must be skipped
    ctx.set_text(format!("{unique}-excluded")).unwrap();
    append_win_format("ExcludeClipboardContentFromMonitorProcessing", b"1");
    assert!(
        tokio::time::timeout(Duration::from_millis(250), rx.recv())
            .await
            .is_err(),
        "ExcludeClipboardContentFromMonitorProcessing should not be stored"
    );

    // 3. CanIncludeInClipboardHistory = 0 must be skipped
    ctx.set_text(format!("{unique}-history-0")).unwrap();
    append_win_format(WIN_CAN_INCLUDE_HISTORY_FORMAT, &0u32.to_le_bytes());
    assert!(
        tokio::time::timeout(Duration::from_millis(250), rx.recv())
            .await
            .is_err(),
        "CanIncludeInClipboardHistory=0 should not be stored"
    );

    // 4. CanIncludeInClipboardHistory = 1 is allowed
    let allowed_text = format!("{unique}-history-1");
    ctx.set_text(allowed_text.clone()).unwrap();
    append_win_format(WIN_CAN_INCLUDE_HISTORY_FORMAT, &1u32.to_le_bytes());
    let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("CanIncludeInClipboardHistory=1 should be captured")
        .unwrap();
    let allowed_item = store.get_clip(ev.clip_id.unwrap()).await.unwrap().unwrap();
    assert_eq!(allowed_item.preview, allowed_text);

    // 5. CF_HDROP files capture
    let sample_file = dir.path().join("win_sample.txt");
    fs::write(&sample_file, b"hello windows hdrop").unwrap();
    let sample_path = sample_file.to_string_lossy().into_owned();
    ctx.set_files(vec![sample_path.clone()]).unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("CF_HDROP files should be captured")
        .unwrap();
    let files_item = store.get_clip(ev.clip_id.unwrap()).await.unwrap().unwrap();
    assert_eq!(files_item.kind, ClipKind::Files);
    assert_eq!(files_item.preview, "win_sample.txt");

    // 6. 4-format write-back via WindowsPasteBackend: each carries SELF_WRITE_FORMAT
    //    without clearing payload formats and is skipped by capture_once (no feedback loop).
    let backend = WindowsPasteBackend;
    let source = SystemClipboard::new().unwrap();

    // 6a. Plain text
    backend
        .write_payload(&ClipboardWritePayload::RichOrText {
            plain: Some("win-writeback-text".to_owned()),
            html: None,
            rtf: None,
        })
        .unwrap();
    assert!(is_win_format_present(SELF_WRITE_FORMAT));
    assert_eq!(ctx.get_text().unwrap(), "win-writeback-text");
    assert_eq!(
        capture_once(&source, &store).unwrap(),
        CaptureOutcome::SkippedMarker
    );

    // 6b. Rich (plain + HTML + RTF)
    backend
        .write_payload(&ClipboardWritePayload::RichOrText {
            plain: Some("Rich Win".to_owned()),
            html: Some("<b>Rich Win</b>".to_owned()),
            rtf: Some(r"{\rtf1\ansi {\b Rich Win}}".to_owned()),
        })
        .unwrap();
    assert!(is_win_format_present(SELF_WRITE_FORMAT));
    assert_eq!(ctx.get_text().unwrap(), "Rich Win");
    assert!(ctx.get_html().unwrap().contains("Rich Win"));
    assert!(ctx.get_rich_text().unwrap().contains("Rich Win"));
    assert_eq!(
        capture_once(&source, &store).unwrap(),
        CaptureOutcome::SkippedMarker
    );

    // 6c. Image PNG
    let png = make_test_png(64, 64);
    backend
        .write_payload(&ClipboardWritePayload::ImagePng(png))
        .unwrap();
    assert!(is_win_format_present(SELF_WRITE_FORMAT));
    assert!(ctx.has(clipboard_rs::ContentFormat::Image));
    assert_eq!(
        capture_once(&source, &store).unwrap(),
        CaptureOutcome::SkippedMarker
    );

    // 6d. CF_HDROP Files
    backend
        .write_payload(&ClipboardWritePayload::Files(vec![sample_path.clone()]))
        .unwrap();
    assert!(is_win_format_present(SELF_WRITE_FORMAT));
    let roundtrip_files = ctx.get_files().unwrap();
    assert_eq!(roundtrip_files, vec![sample_path]);
    assert_eq!(
        capture_once(&source, &store).unwrap(),
        CaptureOutcome::SkippedMarker
    );

    // Ensure none of the 4 self-writes triggered a store event.
    assert!(
        tokio::time::timeout(Duration::from_millis(200), rx.recv())
            .await
            .is_err(),
        "self-written payloads must not trigger watcher feedback loop"
    );

    // Clean up clipboard marker before exiting
    let _ = ctx.set(vec![ClipboardContent::Text("myclip-test-done".to_owned())]);
    service.stop();
}

fn find_visible_window_for_pid(target_pid: u32) -> Option<HWND> {
    let mut found = HWND::default();
    enum_windows(|hwnd| {
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            return true;
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == target_pid {
            found = hwnd;
            return false;
        }
        true
    });
    (!found.is_invalid()).then_some(found)
}

fn force_foreground_for_test(target: HWND) -> bool {
    let fg = unsafe { GetForegroundWindow() };
    if fg == target {
        return true;
    }
    let fg_tid = if !fg.is_invalid() {
        unsafe { GetWindowThreadProcessId(fg, None) }
    } else {
        0
    };
    let cur_tid = unsafe { GetCurrentThreadId() };
    let attached = fg_tid != 0
        && fg_tid != cur_tid
        && unsafe { AttachThreadInput(cur_tid, fg_tid, true) }.as_bool();
    let _ = unsafe { ShowWindow(target, SW_RESTORE) };
    let _ = unsafe { BringWindowToTop(target) };
    let _ = unsafe { SetForegroundWindow(target) };
    if attached {
        let _ = unsafe { AttachThreadInput(cur_tid, fg_tid, false) };
    }
    unsafe { GetForegroundWindow() == target }
}

#[test]
#[ignore = "needs classic Win32 Notepad; Windows 11 Notepad runs in another process. Run with --ignored"]
fn live_windows_notepad_caret_and_ctrl_v_paste() {
    let _guard = WINDOWS_DESKTOP_LOCK.blocking_lock();

    let mut child = Command::new("notepad.exe")
        .spawn()
        .expect("spawn notepad.exe");
    let notepad_pid = child.id();

    // Locate Notepad's visible top-level window and bring it to foreground.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut notepad_hwnd = HWND::default();
    while Instant::now() < deadline {
        if let Some(hwnd) = find_visible_window_for_pid(notepad_pid) {
            notepad_hwnd = hwnd;
            if force_foreground_for_test(hwnd) {
                break;
            }
        }
        thread::sleep(Duration::from_millis(50));
    }

    let result = std::panic::catch_unwind(|| {
        assert!(
            !notepad_hwnd.is_invalid(),
            "notepad.exe did not become foreground window in time"
        );
        // Let Edit control finish focusing its caret.
        thread::sleep(Duration::from_millis(150));

        let target = capture_target();
        assert!(
            target
                .app
                .as_deref()
                .is_some_and(|a| a.eq_ignore_ascii_case("notepad.exe")),
            "expected notepad.exe target app, got {:?}",
            target.app
        );
        assert!(
            target.caret.is_some_and(|r| r.height > 0.0),
            "expected valid GetGUIThreadInfo caret rect in Notepad, got {:?}",
            target.caret
        );
        assert_eq!(last_target_hwnd(), Some(notepad_hwnd.0 as isize));

        // Write unique payload with self-write marker and paste into Notepad.
        let payload_text = format!("MYCLIP_WIN_PASTE_E2E_{}", std::process::id());
        WindowsPasteBackend
            .write_payload(&ClipboardWritePayload::RichOrText {
                plain: Some(payload_text.clone()),
                html: None,
                rtf: None,
            })
            .unwrap();

        let restored = restore_focus_windows(
            last_target_hwnd(),
            Some(notepad_pid as i32),
            FOCUS_RESTORE_TIMEOUT,
        )
        .unwrap();
        assert!(restored, "expected focus restoration to notepad.exe");

        send_ctrl_v().unwrap();

        // Read text from Notepad's Edit child control (poll up to 1 s for WM_PASTE).
        let edit_hwnd = unsafe { FindWindowExW(Some(notepad_hwnd), None, w!("Edit"), None) }
            .expect("Notepad Edit control");
        let paste_deadline = Instant::now() + Duration::from_secs(1);
        let mut text = String::new();
        while Instant::now() < paste_deadline {
            let len = unsafe { SendMessageW(edit_hwnd, WM_GETTEXTLENGTH, None, None) }.0 as usize;
            let mut buf = vec![0u16; len + 1];
            let copied = unsafe {
                SendMessageW(
                    edit_hwnd,
                    WM_GETTEXT,
                    Some(WPARAM(buf.len())),
                    Some(LPARAM(buf.as_mut_ptr() as isize)),
                )
            }
            .0 as usize;
            text = OsString::from_wide(&buf[..copied])
                .to_string_lossy()
                .into_owned();
            if text.contains(&payload_text) {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(
            text.contains(&payload_text),
            "expected Notepad Edit text to contain {payload_text:?}, got {text:?}"
        );
    });

    let _ = child.kill();
    let _ = child.wait();

    if let Err(payload) = result {
        std::panic::resume_unwind(payload);
    }
}

fn send_raw_key(vk: VIRTUAL_KEY, scan: u16, up: bool) {
    let flags = if up {
        KEYEVENTF_KEYUP
    } else {
        KEYBD_EVENT_FLAGS(0)
    };
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_windows_wh_keyboard_ll_win_v_and_browse_capture() {
    let _guard = WINDOWS_DESKTOP_LOCK.lock().await;

    let parsed = parse_shortcut("win+v").unwrap();
    let mut shortcut_rx =
        set_system_shortcut(Some(("win+v".to_owned(), parsed))).expect("install Win+V hook");
    thread::sleep(Duration::from_millis(50));

    // 1. Trigger Win+V (with a simulated auto-repeat keydown before keyup) and verify our
    //    hook intercepts it once (and injects VK 0xFF mask key-up).
    let lwin_scan = (unsafe { MapVirtualKeyW(u32::from(VK_LWIN.0), MAPVK_VK_TO_VSC) }) as u16;
    let v_scan = (unsafe { MapVirtualKeyW(u32::from(VK_V.0), MAPVK_VK_TO_VSC) }) as u16;
    send_raw_key(VK_LWIN, lwin_scan, false);
    thread::sleep(Duration::from_millis(15));
    send_raw_key(VK_V, v_scan, false);
    thread::sleep(Duration::from_millis(15));
    // Simulated key-repeat while Win+V is held must not re-fire the shortcut event.
    send_raw_key(VK_V, v_scan, false);
    thread::sleep(Duration::from_millis(15));
    send_raw_key(VK_V, v_scan, true);
    send_raw_key(VK_LWIN, lwin_scan, true);

    let ev = tokio::time::timeout(Duration::from_secs(2), shortcut_rx.recv())
        .await
        .expect("Win+V should be intercepted by WH_KEYBOARD_LL")
        .unwrap();
    assert_eq!(ev.shortcut, "win+v");
    assert!(
        tokio::time::timeout(Duration::from_millis(120), shortcut_rx.recv())
            .await
            .is_err(),
        "Win+V auto-repeat must not emit duplicate shortcut events"
    );

    // 2. Enable browse-mode key capture and verify navigation + first printable character queueing.
    let mut key_rx = set_key_capture_enabled(true).expect("enable browse key capture");
    thread::sleep(Duration::from_millis(30));

    let down_scan = (unsafe { MapVirtualKeyW(u32::from(VK_DOWN.0), MAPVK_VK_TO_VSC) }) as u16;
    send_raw_key(VK_DOWN, down_scan, false);
    send_raw_key(VK_DOWN, down_scan, true);

    let nav_ev = tokio::time::timeout(Duration::from_secs(2), key_rx.recv())
        .await
        .expect("ArrowDown should be captured in browse mode")
        .unwrap();
    assert_eq!(nav_ev.kind, CapturedKeyKind::Navigation);
    assert_eq!(nav_ev.key, "ArrowDown");

    // Press printable 'H' with hardware scan code 0x23
    let h_vk = VIRTUAL_KEY(u16::from(b'H'));
    let h_scan = (unsafe { MapVirtualKeyW(u32::from(h_vk.0), MAPVK_VK_TO_VSC) }) as u16;
    send_raw_key(h_vk, h_scan, false);
    send_raw_key(h_vk, h_scan, true);

    let print_ev = tokio::time::timeout(Duration::from_secs(2), key_rx.recv())
        .await
        .expect("first printable 'h' should be captured in browse mode")
        .unwrap();
    assert_eq!(print_ev.kind, CapturedKeyKind::Printable);
    assert_eq!(print_ev.key, "h");
    assert_eq!(print_ev.scan_code, u32::from(h_scan));

    // Keep foreground neutral if anything changed, then tear down hooks cleanly.
    let _ = unsafe { SetForegroundWindow(GetForegroundWindow()) };
    shutdown_hooks();
}
