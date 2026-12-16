//! macOS paste-back implementation: `NSPasteboard` multi-format write with self-write
//! marker, `AXIsProcessTrusted` Accessibility detection, `NSRunningApplication` focus
//! restoration (<= 300 ms), and `CGEvent` Cmd+V synthesis.

use std::{
    ffi::c_void,
    thread,
    time::{Duration, Instant},
};

use objc2::{rc::autoreleasepool, runtime::ProtocolObject};
use objc2_app_kit::{
    NSApplicationActivationOptions, NSPasteboard, NSPasteboardItem, NSPasteboardTypeFileURL,
    NSPasteboardTypeHTML, NSPasteboardTypePNG, NSPasteboardTypeRTF, NSPasteboardTypeString,
    NSRunningApplication, NSWorkspace,
};
use objc2_core_graphics::{
    CGEvent, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation,
};
use objc2_foundation::{NSArray, NSData, NSString, NSURL};

use crate::capture::SELF_WRITE_FORMAT;

use super::{
    AccessibilityStatus, ClipboardWritePayload, PasteBackend, PasteError, last_target_pid,
};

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

/// Live macOS paste backend backed by AppKit `NSPasteboard`, `NSWorkspace`,
/// `ApplicationServices` Accessibility, and `CoreGraphics` `CGEvent`.
#[derive(Debug, Default, Clone, Copy)]
pub struct MacosPasteBackend;

impl PasteBackend for MacosPasteBackend {
    fn write_payload(&self, payload: &ClipboardWritePayload) -> Result<(), PasteError> {
        let pasteboard = NSPasteboard::generalPasteboard();
        write_payload_to_pasteboard(&pasteboard, payload)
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

        let deadline = Instant::now() + timeout;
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

/// Writes `payload` together with `SELF_WRITE_FORMAT` onto `pasteboard` in a single
/// `clearContents()` + `writeObjects()` transaction.
pub(crate) fn write_payload_to_pasteboard(
    pasteboard: &NSPasteboard,
    payload: &ClipboardWritePayload,
) -> Result<(), PasteError> {
    autoreleasepool(|_| {
        pasteboard.clearContents();
        let marker_type = NSString::from_str(SELF_WRITE_FORMAT);
        let marker_data = bytes_to_nsdata(b"1");

        match payload {
            ClipboardWritePayload::RichOrText { plain, html, rtf } => {
                let item = NSPasteboardItem::new();
                let mut wrote_any = false;

                if let Some(text) = plain {
                    // SAFETY: `NSPasteboardTypeString` is a constant AppKit pasteboard type.
                    let ok = item.setString_forType(&NSString::from_str(text), unsafe {
                        NSPasteboardTypeString
                    });
                    wrote_any |= ok;
                }
                if let Some(html_src) = html {
                    // SAFETY: `NSPasteboardTypeHTML` is a constant AppKit pasteboard type.
                    let ok = item.setString_forType(&NSString::from_str(html_src), unsafe {
                        NSPasteboardTypeHTML
                    });
                    wrote_any |= ok;
                }
                if let Some(rtf_src) = rtf {
                    let rtf_data = bytes_to_nsdata(rtf_src.as_bytes());
                    // SAFETY: `NSPasteboardTypeRTF` is a constant AppKit pasteboard type.
                    let ok = item.setData_forType(&rtf_data, unsafe { NSPasteboardTypeRTF });
                    wrote_any |= ok;
                }

                if !wrote_any {
                    return Err(PasteError::EmptyPayload);
                }

                item.setData_forType(&marker_data, &marker_type);
                let objects = NSArray::from_retained_slice(&[ProtocolObject::from_retained(item)]);
                if !pasteboard.writeObjects(&objects) {
                    return Err(PasteError::Platform(
                        "NSPasteboard::writeObjects failed for text/rich payload".into(),
                    ));
                }
                Ok(())
            }
            ClipboardWritePayload::ImagePng(png_bytes) => {
                if png_bytes.is_empty() {
                    return Err(PasteError::EmptyPayload);
                }
                let item = NSPasteboardItem::new();
                let png_data = bytes_to_nsdata(png_bytes);
                // SAFETY: `NSPasteboardTypePNG` is a constant AppKit pasteboard type.
                item.setData_forType(&png_data, unsafe { NSPasteboardTypePNG });
                item.setData_forType(&marker_data, &marker_type);

                let objects = NSArray::from_retained_slice(&[ProtocolObject::from_retained(item)]);
                if !pasteboard.writeObjects(&objects) {
                    return Err(PasteError::Platform(
                        "NSPasteboard::writeObjects failed for image payload".into(),
                    ));
                }
                Ok(())
            }
            ClipboardWritePayload::Files(paths) => {
                if paths.is_empty() {
                    return Err(PasteError::AllFilesMissing);
                }

                let mut items = Vec::with_capacity(paths.len());
                for (index, path) in paths.iter().enumerate() {
                    let url = NSURL::fileURLWithPath(&NSString::from_str(path));
                    let Some(url_str) = url.absoluteString() else {
                        continue;
                    };
                    let item = NSPasteboardItem::new();
                    // SAFETY: `NSPasteboardTypeFileURL` is a constant AppKit pasteboard type.
                    item.setString_forType(&url_str, unsafe { NSPasteboardTypeFileURL });
                    if index == 0 {
                        item.setData_forType(&marker_data, &marker_type);
                    }
                    items.push(ProtocolObject::from_retained(item));
                }

                if items.is_empty() {
                    return Err(PasteError::AllFilesMissing);
                }

                let objects = NSArray::from_retained_slice(&items);
                if !pasteboard.writeObjects(&objects) {
                    return Err(PasteError::Platform(
                        "NSPasteboard::writeObjects failed for files payload".into(),
                    ));
                }
                Ok(())
            }
        }
    })
}

fn bytes_to_nsdata(bytes: &[u8]) -> objc2::rc::Retained<NSData> {
    // SAFETY: `bytes.as_ptr()` is valid for `bytes.len()` bytes; `dataWithBytes:length:` copies.
    unsafe { NSData::dataWithBytes_length(bytes.as_ptr().cast::<c_void>(), bytes.len()) }
}
