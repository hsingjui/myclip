//! macOS paste-back implementation: `clipboard-rs` multi-format write with self-write
//! marker, `AXIsProcessTrusted` Accessibility detection, `NSRunningApplication` focus
//! restoration (<= 300 ms), `CGEvent` Cmd+V synthesis, System Settings Accessibility
//! deep link, and `NSDraggingSource` `.app` icon drag-out (dispatched onto main queue).

use std::{
    cell::RefCell,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use clipboard_rs::{Clipboard, ClipboardContent, ClipboardContext};
use dispatch2::DispatchQueue;
use objc2::{
    AnyThread, MainThreadOnly, define_class, msg_send,
    rc::{Retained, autoreleasepool},
    runtime::ProtocolObject,
};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationOptions, NSDragOperation, NSDraggingContext,
    NSDraggingItem, NSDraggingSession, NSDraggingSource, NSEvent, NSEventModifierFlags,
    NSEventType, NSRunningApplication, NSWindow, NSWindowStyleMask, NSWorkspace,
};
use objc2_core_graphics::{
    CGEvent, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation,
};
use objc2_foundation::{
    MainThreadMarker, NSArray, NSBundle, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize,
    NSString, NSURL,
};

use crate::capture::SELF_WRITE_FORMAT;

use super::{
    AccessibilityStatus, ClipboardWritePayload, PasteBackend, PasteError, last_target_pid,
};

/// Deep-link URL for macOS System Settings -> Privacy & Security -> Accessibility.
pub const ACCESSIBILITY_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

/// Drag preview icon dimension in points.
const DRAG_ICON_SIZE: f64 = 64.0;

/// macOS virtual keycode for `V` (`kVK_ANSI_V`).
const KVK_ANSI_V: u16 = 9;

/// Polling interval while waiting for a target application to become frontmost.
const FOCUS_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Brief delay between Cmd+V key-down and key-up `CGEvent`s.
const KEY_EVENT_GAP: Duration = Duration::from_millis(8);

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

/// Live macOS paste backend backed by `clipboard-rs`, `NSWorkspace`,
/// `ApplicationServices` Accessibility, and `CoreGraphics` `CGEvent`.
#[derive(Debug, Default, Clone, Copy)]
pub struct MacosPasteBackend;

impl PasteBackend for MacosPasteBackend {
    fn write_payload(&self, payload: &ClipboardWritePayload) -> Result<(), PasteError> {
        write_payload_macos(payload)
    }

    fn accessibility_status(&self) -> AccessibilityStatus {
        if is_accessibility_trusted() {
            AccessibilityStatus::Granted
        } else {
            AccessibilityStatus::Denied
        }
    }

    fn restore_focus(
        &self,
        target_pid: Option<i32>,
        timeout: Duration,
    ) -> Result<bool, PasteError> {
        restore_focus_to_pid(target_pid.or_else(last_target_pid), timeout)
    }

    fn send_paste_shortcut(&self) -> Result<(), PasteError> {
        wait_for_panel_key_release(super::FOCUS_RESTORE_TIMEOUT);
        send_cmd_v()
    }
}

/// Returns whether the current process is trusted for macOS Accessibility APIs.
pub fn is_accessibility_trusted() -> bool {
    // SAFETY: `AXIsProcessTrusted` takes no arguments and is safe to call from any thread.
    unsafe { AXIsProcessTrusted() }
}

/// Returns the PID of the current frontmost macOS application if it is not this process.
pub fn capture_frontmost_app_pid() -> Option<i32> {
    autoreleasepool(|_| {
        let workspace = NSWorkspace::sharedWorkspace();
        let app = workspace.frontmostApplication()?;
        let pid = app.processIdentifier();
        if pid <= 0 || pid == std::process::id() as i32 {
            None
        } else {
            Some(pid)
        }
    })
}

/// Activates the application identified by `target_pid` and polls until it is frontmost
/// or `timeout` elapses (capped at 300 ms by callers).
pub fn restore_focus_to_pid(
    target_pid: Option<i32>,
    timeout: Duration,
) -> Result<bool, PasteError> {
    let Some(pid) = target_pid else {
        return Ok(false);
    };
    if pid <= 0 || pid == std::process::id() as i32 {
        return Ok(false);
    }

    autoreleasepool(|_| {
        let workspace = NSWorkspace::sharedWorkspace();
        if is_pid_frontmost(&workspace, pid) {
            return Ok(true);
        }

        let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else {
            return Ok(false);
        };
        if app.isTerminated() {
            return Ok(false);
        }

        // `activateWithOptions` with empty options is the modern non-deprecated AppKit call.
        let _ = app.activateWithOptions(NSApplicationActivationOptions::empty());

        let deadline = Instant::now() + timeout.min(super::FOCUS_RESTORE_TIMEOUT);
        loop {
            if is_pid_frontmost(&workspace, pid) {
                return Ok(true);
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(false);
            }
            let remaining = deadline.saturating_duration_since(now);
            thread::sleep(FOCUS_POLL_INTERVAL.min(remaining));
        }
    })
}

/// Waits (up to `timeout`) until this app's non-activating picker panel gives up key status.
///
/// NSH `Window.hide()` is applied asynchronously on the main queue, so a `Cmd+V` posted
/// right after `hidePicker()` can reach the still-key picker panel instead of the target app.
fn wait_for_panel_key_release(timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while panel_holds_key() && Instant::now() < deadline {
        thread::sleep(FOCUS_POLL_INTERVAL);
    }
}

/// Whether the key window is still a visible non-activating panel of this app.
///
/// `NSApp.isActive` cannot be used here: AppKit reports the app active while one of its
/// non-activating panels is key, even though another app stays frontmost.
fn panel_holds_key() -> bool {
    let mut holds = false;
    DispatchQueue::main().exec_sync(|| {
        holds = MainThreadMarker::new().is_some_and(|mtm| {
            NSApplication::sharedApplication(mtm)
                .keyWindow()
                .is_some_and(|window| {
                    window.isVisible()
                        && window
                            .styleMask()
                            .contains(NSWindowStyleMask::NonactivatingPanel)
                })
        });
    });
    holds
}

fn is_pid_frontmost(workspace: &NSWorkspace, pid: i32) -> bool {
    workspace
        .frontmostApplication()
        .is_some_and(|app| app.processIdentifier() == pid)
}

/// Synthesizes a macOS `Cmd+V` keypress (`kVK_ANSI_V = 9` + `.maskCommand`) posted to
/// `CGEventTapLocation::HIDEventTap`.
pub fn send_cmd_v() -> Result<(), PasteError> {
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState);

    let key_down = CGEvent::new_keyboard_event(source.as_deref(), KVK_ANSI_V, true)
        .ok_or_else(|| PasteError::Platform("failed to create Cmd+V key-down CGEvent".into()))?;
    CGEvent::set_flags(Some(&key_down), CGEventFlags::MaskCommand);

    let key_up = CGEvent::new_keyboard_event(source.as_deref(), KVK_ANSI_V, false)
        .ok_or_else(|| PasteError::Platform("failed to create Cmd+V key-up CGEvent".into()))?;
    CGEvent::set_flags(Some(&key_up), CGEventFlags::MaskCommand);

    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&key_down));
    thread::sleep(KEY_EVENT_GAP);
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&key_up));

    Ok(())
}

/// Builds the `clipboard-rs` content entries (including `SELF_WRITE_FORMAT`) for `payload`.
pub(crate) fn build_clipboard_contents(
    payload: &ClipboardWritePayload,
) -> Result<Vec<ClipboardContent>, PasteError> {
    let mut contents = Vec::new();
    match payload {
        ClipboardWritePayload::RichOrText { plain, html, rtf } => {
            if let Some(text) = plain {
                contents.push(ClipboardContent::Text(text.clone()));
            }
            if let Some(html_src) = html {
                contents.push(ClipboardContent::Html(html_src.clone()));
            }
            if let Some(rtf_src) = rtf {
                contents.push(ClipboardContent::Rtf(rtf_src.clone()));
            }
            if contents.is_empty() {
                return Err(PasteError::EmptyPayload);
            }
        }
        ClipboardWritePayload::ImagePng(png_bytes) => {
            if png_bytes.is_empty() {
                return Err(PasteError::EmptyPayload);
            }
            // Write raw PNG bytes directly to `public.png` (`NSPasteboardTypePNG`)
            // without decoding and re-encoding via `RustImageData`.
            contents.push(ClipboardContent::Other(
                "public.png".to_owned(),
                png_bytes.clone(),
            ));
        }
        ClipboardWritePayload::Files(paths) => {
            // `clipboard-rs` ignores `set_files` errors in `set()`, so validate upfront.
            let existing: Vec<String> = paths
                .iter()
                .filter(|p| Path::new(p).exists())
                .cloned()
                .collect();
            if existing.is_empty() {
                return Err(PasteError::AllFilesMissing);
            }
            contents.push(ClipboardContent::Files(existing));
        }
    }

    contents.push(ClipboardContent::Other(
        SELF_WRITE_FORMAT.to_owned(),
        b"1".to_vec(),
    ));
    Ok(contents)
}

/// Writes `payload` together with `SELF_WRITE_FORMAT` onto the macOS general pasteboard
/// via `clipboard-rs`.
pub(crate) fn write_payload_macos(payload: &ClipboardWritePayload) -> Result<(), PasteError> {
    let contents = build_clipboard_contents(payload)?;
    let ctx = ClipboardContext::new().map_err(|err| PasteError::Platform(err.to_string()))?;
    ctx.set(contents)
        .map_err(|err| PasteError::Platform(err.to_string()))
}

/// Opens macOS System Settings -> Privacy & Security -> Accessibility.
pub fn open_accessibility_settings() -> Result<(), PasteError> {
    autoreleasepool(|_| {
        let url_str = NSString::from_str(ACCESSIBILITY_SETTINGS_URL);
        let url = NSURL::URLWithString(&url_str).ok_or_else(|| {
            PasteError::Platform("failed to construct Accessibility Settings URL".into())
        })?;
        let workspace = NSWorkspace::sharedWorkspace();
        if workspace.openURL(&url) {
            Ok(())
        } else {
            Err(PasteError::Platform(
                "NSWorkspace::openURL failed for Accessibility Settings".into(),
            ))
        }
    })
}

/// Walks `path` and its ancestors to find the enclosing `.app` bundle directory, if any.
pub fn resolve_app_bundle_path(path: &Path) -> Option<PathBuf> {
    for ancestor in path.ancestors() {
        if let Some(ext) = ancestor.extension().and_then(|e| e.to_str())
            && ext.eq_ignore_ascii_case("app")
        {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

/// Resolves the running `.app` bundle path (falling back to the main bundle path in dev).
pub fn resolve_current_app_bundle_path() -> Option<PathBuf> {
    autoreleasepool(|_| {
        let main_bundle_path = PathBuf::from(NSBundle::mainBundle().bundlePath().to_string());
        if let Some(app_path) = resolve_app_bundle_path(&main_bundle_path) {
            return Some(app_path);
        }
        if let Ok(exe) = std::env::current_exe()
            && let Some(app_path) = resolve_app_bundle_path(&exe)
        {
            return Some(app_path);
        }
        if main_bundle_path.exists() {
            Some(main_bundle_path)
        } else {
            None
        }
    })
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "MyClipAppIconDraggingSource"]
    struct AppIconDraggingSource;

    unsafe impl NSObjectProtocol for AppIconDraggingSource {}

    unsafe impl NSDraggingSource for AppIconDraggingSource {
        #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
        fn dragging_session_source_operation_mask(
            &self,
            _session: &NSDraggingSession,
            _context: NSDraggingContext,
        ) -> NSDragOperation {
            NSDragOperation::Copy | NSDragOperation::Link | NSDragOperation::Generic
        }
    }
);

impl AppIconDraggingSource {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = mtm.alloc::<Self>();
        // SAFETY: `AppIconDraggingSource` inherits directly from `NSObject` with no ivars.
        unsafe { msg_send![this, init] }
    }
}

thread_local! {
    /// Retains the active `NSDraggingSource` on the main thread across the drag session.
    static ACTIVE_DRAG_SOURCE: RefCell<Option<Retained<AppIconDraggingSource>>> =
        const { RefCell::new(None) };
}

/// Starts an AppKit `NSDraggingSource` file-URL drag of the running `.app` bundle.
///
/// Per Stage 0 V5, NSH JS `onPressDown` callbacks run on a background thread, so all
/// AppKit calls are dispatched asynchronously onto the main queue.
pub fn begin_app_icon_drag() {
    DispatchQueue::main().exec_async(|| {
        autoreleasepool(|_| {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let _ = start_app_icon_drag_on_main_thread(mtm);
        });
    });
}

fn find_drag_window(
    app: &NSApplication,
    current_event: Option<&NSEvent>,
) -> Option<Retained<NSWindow>> {
    if let Some(ev) = current_event {
        let mtm = MainThreadMarker::new()?;
        if let Some(win) = ev.window(mtm) {
            return Some(win);
        }
    }
    if let Some(win) = app.keyWindow() {
        return Some(win);
    }
    if let Some(win) = app.mainWindow() {
        return Some(win);
    }
    app.windows().iter().find(|win| win.isVisible())
}

fn start_app_icon_drag_on_main_thread(mtm: MainThreadMarker) -> Option<()> {
    let bundle_path = resolve_current_app_bundle_path()?;
    let path_str = bundle_path.to_str()?;
    let ns_path = NSString::from_str(path_str);
    let bundle_url = NSURL::fileURLWithPath(&ns_path);

    let app = NSApplication::sharedApplication(mtm);
    let current_event = app.currentEvent();
    let window = find_drag_window(&app, current_event.as_deref())?;
    let content_view = window.contentView()?;

    let event = match current_event {
        Some(ev)
            if matches!(
                ev.r#type(),
                NSEventType::LeftMouseDown | NSEventType::LeftMouseDragged
            ) =>
        {
            ev
        }
        _ => {
            let screen_pt = NSEvent::mouseLocation();
            let win_pt = window.convertPointFromScreen(screen_pt);
            NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                NSEventType::LeftMouseDown,
                win_pt,
                NSEventModifierFlags::empty(),
                0.0,
                window.windowNumber(),
                None,
                0,
                1,
                1.0,
            )?
        }
    };

    let view_pt = content_view.convertPoint_fromView(event.locationInWindow(), None);
    let frame = NSRect::new(
        NSPoint::new(
            view_pt.x - DRAG_ICON_SIZE / 2.0,
            view_pt.y - DRAG_ICON_SIZE / 2.0,
        ),
        NSSize::new(DRAG_ICON_SIZE, DRAG_ICON_SIZE),
    );

    let icon = NSWorkspace::sharedWorkspace().iconForFile(&ns_path);
    icon.setSize(NSSize::new(DRAG_ICON_SIZE, DRAG_ICON_SIZE));

    let dragging_item = NSDraggingItem::initWithPasteboardWriter(
        NSDraggingItem::alloc(),
        ProtocolObject::from_ref(&*bundle_url),
    );
    // SAFETY: `icon` is a valid `NSImage` (`AnyObject`) passed as the dragging image contents.
    unsafe {
        dragging_item.setDraggingFrame_contents(frame, Some(&*icon));
    }

    let items = NSArray::from_retained_slice(&[dragging_item]);
    let source = AppIconDraggingSource::new(mtm);
    let _session = content_view.beginDraggingSessionWithItems_event_source(
        &items,
        &event,
        ProtocolObject::from_ref(&*source),
    );
    ACTIVE_DRAG_SOURCE.with(|slot| {
        *slot.borrow_mut() = Some(source);
    });
    Some(())
}
