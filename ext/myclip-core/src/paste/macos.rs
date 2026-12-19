//! macOS paste-back implementation: `clipboard-rs` multi-format write with self-write
//! marker, `AXIsProcessTrusted` Accessibility detection, `NSRunningApplication` focus
//! restoration (<= 300 ms), `CGEvent` Cmd+V synthesis, System Settings Accessibility
//! deep link, and `NSDraggingSource` `.app` icon drag-out (dispatched onto main queue).

use std::{
    cell::RefCell,
    ffi::c_void,
    path::{Path, PathBuf},
    ptr, thread,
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
    CGEvent, CGEventFlags, CGEventSource, CGEventSourceStateID, CGPreflightPostEventAccess,
};
use objc2_foundation::{
    MainThreadMarker, NSArray, NSBundle, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize,
    NSString, NSURL,
};

use crate::capture::SELF_WRITE_FORMAT;
use crate::platform::{ScreenRect, restore_focused_element};

use super::{AccessibilityStatus, ClipboardWritePayload, PasteBackend, PasteError, PasteTarget};

/// Deep-link URL for macOS System Settings -> Privacy & Security -> Accessibility.
pub const ACCESSIBILITY_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

/// Bundle identifier of macOS System Settings (formerly System Preferences).
const SYSTEM_SETTINGS_BUNDLE_ID: &str = "com.apple.systempreferences";

const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
const K_CF_NUMBER_SINT32_TYPE: isize = 3;
const MIN_SYSTEM_SETTINGS_WINDOW_SIZE: f64 = 200.0;

/// Drag preview icon dimension in points.
const DRAG_ICON_SIZE: f64 = 64.0;

/// macOS virtual keycode for `V` (`kVK_ANSI_V`).
const KVK_ANSI_V: u16 = 9;

/// Polling interval while waiting for a target application to become frontmost.
const FOCUS_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Brief delay between Cmd+V key-down and key-up `CGEvent`s.
const KEY_EVENT_GAP: Duration = Duration::from_millis(8);

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CfPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CfSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CfRect {
    origin: CfPoint,
    size: CfSize,
}

struct CfOwned(*const c_void);

impl Drop for CfOwned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `CfOwned` exclusively owns a retained CFTypeRef.
            unsafe { CFRelease(self.0) };
        }
    }
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    static kAXTrustedCheckOptionPrompt: *const c_void;
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    static kCFBooleanTrue: *const c_void;
    static kCFTypeDictionaryKeyCallBacks: u8;
    static kCFTypeDictionaryValueCallBacks: u8;
    fn CFDictionaryCreate(
        allocator: *const c_void,
        keys: *const *const c_void,
        values: *const *const c_void,
        num_values: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> *const c_void;
    fn CFDictionaryGetValue(dict: *const c_void, key: *const c_void) -> *const c_void;
    fn CFArrayGetCount(array: *const c_void) -> isize;
    fn CFArrayGetValueAtIndex(array: *const c_void, idx: isize) -> *const c_void;
    fn CFNumberGetValue(number: *const c_void, the_type: isize, value_ptr: *mut c_void) -> bool;
    fn CFRelease(cf: *const c_void);
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    static kCGWindowOwnerPID: *const c_void;
    static kCGWindowLayer: *const c_void;
    static kCGWindowBounds: *const c_void;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> *const c_void;
    fn CGRectMakeWithDictionaryRepresentation(dict: *const c_void, rect: *mut CfRect) -> bool;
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
        restore_focus_to_pid(target_pid, timeout)
    }

    fn send_paste_shortcut(&self, target: PasteTarget) -> Result<(), PasteError> {
        let target_pid = target
            .pid
            .ok_or_else(|| PasteError::Platform("no paste target was captured".into()))?;
        wait_for_picker_dismissal(super::FOCUS_RESTORE_TIMEOUT)?;
        if !restore_focus_to_pid(Some(target_pid), super::FOCUS_RESTORE_TIMEOUT)? {
            return Err(PasteError::Platform(
                "paste target did not return to the foreground".into(),
            ));
        }
        if !restore_focused_element(
            target_pid,
            target.focused_element,
            super::FOCUS_RESTORE_TIMEOUT,
        ) || capture_frontmost_app_pid() != Some(target_pid)
        {
            return Err(PasteError::Platform(
                "original paste target did not regain keyboard focus".into(),
            ));
        }
        send_cmd_v(target_pid)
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

/// NSH hides the picker and preview asynchronously; losing key status can precede dismissal.
fn wait_for_picker_dismissal(timeout: Duration) -> Result<(), PasteError> {
    let deadline = Instant::now() + timeout;
    while picker_panels_are_open() {
        if Instant::now() >= deadline {
            return Err(PasteError::Platform(
                "picker or preview did not close before paste".into(),
            ));
        }
        thread::sleep(FOCUS_POLL_INTERVAL);
    }
    Ok(())
}

fn picker_panels_are_open() -> bool {
    let mut open = false;
    DispatchQueue::main().exec_sync(|| {
        open = MainThreadMarker::new().is_some_and(|mtm| {
            NSApplication::sharedApplication(mtm)
                .windows()
                .iter()
                .any(|window| {
                    window
                        .styleMask()
                        .contains(NSWindowStyleMask::NonactivatingPanel)
                        && (window.isVisible() || window.isKeyWindow())
                })
        });
    });
    open
}

fn is_pid_frontmost(workspace: &NSWorkspace, pid: i32) -> bool {
    workspace
        .frontmostApplication()
        .is_some_and(|app| app.processIdentifier() == pid)
}

/// Sends Cmd+V directly to the captured app so WindowServer cannot route it to the picker.
fn send_cmd_v(target_pid: i32) -> Result<(), PasteError> {
    if !CGPreflightPostEventAccess() {
        return Err(PasteError::Platform(
            "macOS denied permission to post keyboard events".into(),
        ));
    }
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState);

    let key_down = CGEvent::new_keyboard_event(source.as_deref(), KVK_ANSI_V, true)
        .ok_or_else(|| PasteError::Platform("failed to create Cmd+V key-down CGEvent".into()))?;
    CGEvent::set_flags(Some(&key_down), CGEventFlags::MaskCommand);

    let key_up = CGEvent::new_keyboard_event(source.as_deref(), KVK_ANSI_V, false)
        .ok_or_else(|| PasteError::Platform("failed to create Cmd+V key-up CGEvent".into()))?;
    CGEvent::set_flags(Some(&key_up), CGEventFlags::MaskCommand);

    CGEvent::post_to_pid(target_pid, Some(&key_down));
    thread::sleep(KEY_EVENT_GAP);
    CGEvent::post_to_pid(target_pid, Some(&key_up));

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

/// Prompts macOS Accessibility trust when currently untrusted so the system
/// registers this app into the Accessibility list automatically.
fn prompt_accessibility_if_untrusted() {
    if is_accessibility_trusted() {
        return;
    }
    // SAFETY: `kAXTrustedCheckOptionPrompt` and `kCFBooleanTrue` are immutable
    // framework-owned CFTypeRef constants; `options` is owned and released by `CfOwned`.
    unsafe {
        let keys = [kAXTrustedCheckOptionPrompt];
        let values = [kCFBooleanTrue];
        let raw = CFDictionaryCreate(
            ptr::null(),
            keys.as_ptr(),
            values.as_ptr(),
            1,
            (&raw const kCFTypeDictionaryKeyCallBacks).cast(),
            (&raw const kCFTypeDictionaryValueCallBacks).cast(),
        );
        if !raw.is_null() {
            let options = CfOwned(raw);
            let _ = AXIsProcessTrustedWithOptions(options.0);
        }
    }
}

/// Opens macOS System Settings -> Privacy & Security -> Accessibility.
/// When Accessibility is not yet granted, also asks macOS to register this app
/// in the Accessibility list via `AXIsProcessTrustedWithOptions`.
pub fn open_accessibility_settings() -> Result<(), PasteError> {
    prompt_accessibility_if_untrusted();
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

fn cf_dict_i32(dict: *const c_void, key: *const c_void) -> Option<i32> {
    // SAFETY: `dict` is a valid CFDictionaryRef and `key` is a valid CFStringRef.
    let val = unsafe { CFDictionaryGetValue(dict, key) };
    if val.is_null() {
        return None;
    }
    let mut out: i32 = 0;
    // SAFETY: `val` is a CFNumberRef from `CGWindowListCopyWindowInfo`.
    let ok = unsafe {
        CFNumberGetValue(
            val,
            K_CF_NUMBER_SINT32_TYPE,
            (&raw mut out).cast::<c_void>(),
        )
    };
    ok.then_some(out)
}

/// Returns the on-screen bounds of the main macOS System Settings window in NSH screen
/// coordinates (top-left of primary display is `(0, 0)`, `y` down, points).
/// Uses `CGWindowListCopyWindowInfo`, which requires neither Accessibility nor Screen Recording.
pub fn system_settings_window_bounds() -> Option<ScreenRect> {
    let pids: Vec<i32> = autoreleasepool(|_| {
        let bundle_id = NSString::from_str(SYSTEM_SETTINGS_BUNDLE_ID);
        let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle_id);
        apps.iter()
            .filter(|app| !app.isTerminated())
            .map(|app| app.processIdentifier())
            .filter(|&pid| pid > 0)
            .collect()
    });
    if pids.is_empty() {
        return None;
    }

    // SAFETY: `CGWindowListCopyWindowInfo` returns an owned CFArrayRef (or null).
    let list_raw = unsafe {
        CGWindowListCopyWindowInfo(
            K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            0,
        )
    };
    if list_raw.is_null() {
        return None;
    }
    let list = CfOwned(list_raw);

    // SAFETY: `list.0` is a valid CFArrayRef of CFDictionaryRef window entries.
    let count = unsafe { CFArrayGetCount(list.0) };
    let mut best: Option<(f64, ScreenRect)> = None;

    for idx in 0..count {
        // SAFETY: `0 <= idx < count` for valid CFArrayRef `list.0`.
        let entry = unsafe { CFArrayGetValueAtIndex(list.0, idx) };
        if entry.is_null() {
            continue;
        }
        let pid = unsafe { cf_dict_i32(entry, kCGWindowOwnerPID) };
        if !pid.is_some_and(|p| pids.contains(&p)) {
            continue;
        }
        if unsafe { cf_dict_i32(entry, kCGWindowLayer) } != Some(0) {
            continue;
        }
        // SAFETY: `entry` is a valid CFDictionaryRef and `kCGWindowBounds` is a valid key.
        let bounds_dict = unsafe { CFDictionaryGetValue(entry, kCGWindowBounds) };
        if bounds_dict.is_null() {
            continue;
        }
        let mut rect = CfRect::default();
        // SAFETY: `bounds_dict` is a valid dictionary from `kCGWindowBounds`.
        let ok = unsafe { CGRectMakeWithDictionaryRepresentation(bounds_dict, &raw mut rect) };
        if !ok
            || !rect.origin.x.is_finite()
            || !rect.origin.y.is_finite()
            || rect.size.width < MIN_SYSTEM_SETTINGS_WINDOW_SIZE
            || rect.size.height < MIN_SYSTEM_SETTINGS_WINDOW_SIZE
        {
            continue;
        }
        let area = rect.size.width * rect.size.height;
        if best.is_none_or(|(best_area, _)| area > best_area) {
            best = Some((
                area,
                ScreenRect {
                    x: rect.origin.x,
                    y: rect.origin.y,
                    width: rect.size.width,
                    height: rect.size.height,
                },
            ));
        }
    }

    best.map(|(_, rect)| rect)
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
