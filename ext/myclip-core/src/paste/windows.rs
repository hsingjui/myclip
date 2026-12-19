//! Windows paste-back implementation: 4-format clipboard write-back with
//! `RegisterClipboardFormatW` self-write marker (appended without `EmptyClipboard`),
//! `SetForegroundWindow` target focus restoration (<= 300 ms), UIPI elevation check,
//! Win-key release wait, and `SendInput` Ctrl+V synthesis.

use std::{
    ffi::c_void,
    ptr,
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use clipboard_rs::{
    Clipboard, ClipboardContent, ClipboardContext, RustImageData, common::RustImage,
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, ERROR_ACCESS_DENIED, GlobalFree, HANDLE, HGLOBAL, HWND},
        Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation},
        System::{
            DataExchange::{
                CloseClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
            },
            Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock},
            Threading::{
                AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, OpenProcess,
                OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
        UI::{
            Input::KeyboardAndMouse::{
                GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBD_EVENT_FLAGS, KEYBDINPUT,
                KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC, MapVirtualKeyW, SendInput, SetFocus, VIRTUAL_KEY,
                VK_CONTROL, VK_LWIN, VK_RWIN, VK_V,
            },
            WindowsAndMessaging::{
                GA_ROOT, GetAncestor, GetForegroundWindow, GetWindowThreadProcessId, IsWindow, MSG,
                PM_NOREMOVE, PeekMessageW, SetForegroundWindow,
            },
        },
    },
    core::PCWSTR,
};

use crate::{
    capture::SELF_WRITE_FORMAT,
    platform::windows_target::{TargetWindows, gui_thread_info, last_target_windows},
};

use super::{
    AccessibilityStatus, ClipboardWritePayload, FOCUS_RESTORE_TIMEOUT, PasteBackend, PasteError,
    PasteTarget, last_target_pid,
};

/// `dwExtraInfo` tag stamped onto synthetic `SendInput` events produced by MyClip so
/// our own `WH_KEYBOARD_LL` hook recognizes and ignores them.
pub const MYCLIP_SYNTHETIC_EXTRA_INFO: usize = 0x4D59_434C; // "MYCL"

/// Polling interval while waiting for focus restoration or modifier key release.
const POLL_INTERVAL: Duration = Duration::from_millis(10);

// shortcut: Win32 focus can precede editor readiness; prefer a readiness signal if this delay isn't enough.
const FOCUS_SETTLE_DELAY: Duration = Duration::from_millis(120);
static LAST_FOCUS_HANDOFF: Mutex<Option<Instant>> = Mutex::new(None);

/// Maximum time to wait for `LWin`/`RWin` release before sending `Ctrl+V`.
const WIN_KEY_RELEASE_TIMEOUT: Duration = Duration::from_millis(500);

/// Maximum attempts to open the Win32 clipboard if momentarily locked by another app.
const CLIPBOARD_OPEN_RETRIES: usize = 10;

/// Live Windows paste backend backed by `clipboard-rs`, Win32 clipboard APIs,
/// `SetForegroundWindow`, and `SendInput`.
#[derive(Debug, Default, Clone, Copy)]
pub struct WindowsPasteBackend;

impl PasteBackend for WindowsPasteBackend {
    fn write_payload(&self, payload: &ClipboardWritePayload) -> Result<(), PasteError> {
        write_payload_windows(payload)
    }

    fn accessibility_status(&self) -> AccessibilityStatus {
        AccessibilityStatus::NotNeeded
    }

    fn restore_focus(
        &self,
        target_pid: Option<i32>,
        timeout: Duration,
    ) -> Result<bool, PasteError> {
        restore_focus_windows(
            last_target_windows().map(|target| target.hwnd),
            target_pid.or_else(last_target_pid),
            timeout,
        )
    }

    fn send_paste_shortcut(&self, _target: PasteTarget) -> Result<(), PasteError> {
        if is_foreground_blocked_by_uipi() {
            return Err(PasteError::Platform(
                "UIPI: foreground window is elevated while MyClip is not".into(),
            ));
        }
        let target = last_target_windows();
        wait_for_win_keys_released(WIN_KEY_RELEASE_TIMEOUT);
        let handoff = LAST_FOCUS_HANDOFF
            .lock()
            .ok()
            .and_then(|mut stamp| stamp.take());
        if let Some(remaining) =
            handoff.and_then(|stamp| FOCUS_SETTLE_DELAY.checked_sub(stamp.elapsed()))
        {
            thread::sleep(remaining);
        }
        if !target
            .as_ref()
            .is_some_and(|target| is_target_focused(HWND(target.hwnd as *mut c_void), Some(target)))
        {
            return Err(PasteError::Platform(
                "paste target no longer has keyboard focus".into(),
            ));
        }
        send_ctrl_v()
    }
}

/// Writes `payload` via `clipboard-rs` batch `set()` and appends the Win32
/// `SELF_WRITE_FORMAT` marker via `OpenClipboard` + `SetClipboardData` without
/// calling `EmptyClipboard`.
pub fn write_payload_windows(payload: &ClipboardWritePayload) -> Result<(), PasteError> {
    let ctx = ClipboardContext::new().map_err(|err| PasteError::Platform(err.to_string()))?;
    let mut contents = Vec::new();
    let mut raw_png: Option<&[u8]> = None;

    match payload {
        ClipboardWritePayload::RichOrText { plain, html, rtf } => {
            if let Some(text) = plain {
                contents.push(ClipboardContent::Text(text.clone()));
            }
            if let Some(html_src) = html {
                let content = match encode_cf_html_context(html_src) {
                    Some(bytes) => ClipboardContent::Other("HTML Format".to_owned(), bytes),
                    None => ClipboardContent::Html(html_src.clone()),
                };
                contents.push(content);
            }
            if let Some(rtf_src) = rtf {
                contents.push(ClipboardContent::Rtf(rtf_src.clone()));
            }
        }
        ClipboardWritePayload::ImagePng(png_bytes) => {
            if png_bytes.is_empty() {
                return Err(PasteError::EmptyPayload);
            }
            let image = RustImageData::from_bytes(png_bytes)
                .map_err(|err| PasteError::Platform(err.to_string()))?;
            contents.push(ClipboardContent::Image(image));
            raw_png = Some(png_bytes.as_slice());
        }
        ClipboardWritePayload::Files(paths) => {
            if paths.is_empty() {
                return Err(PasteError::AllFilesMissing);
            }
            contents.push(ClipboardContent::Files(paths.clone()));
        }
    }

    if contents.is_empty() {
        return Err(PasteError::EmptyPayload);
    }

    ctx.set(contents)
        .map_err(|err| PasteError::Platform(err.to_string()))?;

    append_custom_clipboard_formats(raw_png)
}

/// Rebuilds CF_HTML offsets without treating the surrounding HTML as selected content.
fn encode_cf_html_context(html: &str) -> Option<Vec<u8>> {
    let html = html.trim_end_matches('\0');
    // shortcut: history stores HTML context, not the original offsets. Retain raw CF_HTML if markerless sources need exact round-trips.
    let (_, after_start) = html.split_once("<!--StartFragment")?;
    let fragment_and_suffix = after_start
        .strip_prefix("-->")
        .or_else(|| after_start.strip_prefix(" -->"))?;
    let (fragment, after_end) = fragment_and_suffix.split_once("<!--EndFragment")?;
    if !after_end.starts_with("-->") && !after_end.starts_with(" -->") {
        return None;
    }

    let header = |start_html, end_html, start_fragment, end_fragment| {
        format!(
            "Version:0.9\r\nStartHTML:{start_html:010}\r\nEndHTML:{end_html:010}\r\nStartFragment:{start_fragment:010}\r\nEndFragment:{end_fragment:010}\r\n"
        )
    };
    let start_html = header(0, 0, 0, 0).len();
    let start_fragment = start_html + html.len() - fragment_and_suffix.len();
    let mut bytes = header(
        start_html,
        start_html + html.len(),
        start_fragment,
        start_fragment + fragment.len(),
    )
    .into_bytes();
    debug_assert_eq!(bytes.len(), start_html);
    bytes.extend_from_slice(html.as_bytes());
    bytes.push(0);
    Some(bytes)
}

/// Appends the `SELF_WRITE_FORMAT` marker (and optional raw `"PNG"` bytes) to the
/// existing Win32 clipboard without emptying it.
fn append_custom_clipboard_formats(raw_png: Option<&[u8]>) -> Result<(), PasteError> {
    let marker_fmt = register_clipboard_format(SELF_WRITE_FORMAT)?;
    let png_fmt = if raw_png.is_some() {
        Some(register_clipboard_format("PNG")?)
    } else {
        None
    };

    let _guard = ClipboardOpenGuard::open()?;
    set_clipboard_bytes(marker_fmt, b"1")?;
    if let (Some(fmt), Some(bytes)) = (png_fmt, raw_png) {
        let _ = set_clipboard_bytes(fmt, bytes);
    }
    Ok(())
}

/// Registers a named Win32 clipboard format (e.g. `SELF_WRITE_FORMAT`,
/// `ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory`).
pub fn register_clipboard_format(name: &str) -> Result<u32, PasteError> {
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    let fmt = unsafe { RegisterClipboardFormatW(PCWSTR(wide.as_ptr())) };
    if fmt == 0 {
        Err(PasteError::Platform(format!(
            "RegisterClipboardFormatW({name}) failed"
        )))
    } else {
        Ok(fmt)
    }
}

/// Writes `bytes` into an already-open Win32 clipboard under format id `format`.
pub fn set_clipboard_bytes(format: u32, bytes: &[u8]) -> Result<(), PasteError> {
    let alloc_len = bytes.len().max(1);
    let hmem: HGLOBAL = unsafe { GlobalAlloc(GMEM_MOVEABLE, alloc_len) }
        .map_err(|err| PasteError::Platform(format!("GlobalAlloc failed: {err}")))?;
    let locked = unsafe { GlobalLock(hmem) };
    if locked.is_null() {
        let _ = unsafe { GlobalFree(Some(hmem)) };
        return Err(PasteError::Platform("GlobalLock returned null".into()));
    }
    if !bytes.is_empty() {
        // SAFETY: `locked` points to `alloc_len >= bytes.len()` writable bytes.
        unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), locked.cast::<u8>(), bytes.len()) };
    } else {
        unsafe { *locked.cast::<u8>() = 0 };
    }
    let _ = unsafe { GlobalUnlock(hmem) };

    // SAFETY: Clipboard is open by `ClipboardOpenGuard`; on success, Windows takes ownership of `hmem`.
    match unsafe { SetClipboardData(format, Some(HANDLE(hmem.0))) } {
        Ok(_) => Ok(()),
        Err(err) => {
            let _ = unsafe { GlobalFree(Some(hmem)) };
            Err(PasteError::Platform(format!(
                "SetClipboardData({format}) failed: {err}"
            )))
        }
    }
}

struct ClipboardOpenGuard;

impl ClipboardOpenGuard {
    fn open() -> Result<Self, PasteError> {
        for attempt in 0..CLIPBOARD_OPEN_RETRIES {
            if unsafe { OpenClipboard(None) }.is_ok() {
                return Ok(Self);
            }
            if attempt + 1 < CLIPBOARD_OPEN_RETRIES {
                thread::sleep(Duration::from_millis(5));
            }
        }
        Err(PasteError::Platform(
            "OpenClipboard failed after retries".into(),
        ))
    }
}

impl Drop for ClipboardOpenGuard {
    fn drop(&mut self) {
        let _ = unsafe { CloseClipboard() };
    }
}

/// Restores the recorded window and its focused control. Call before `picker.hide()`
/// while MyClip still has foreground privileges. Polls up to `timeout` (capped at 300 ms).
pub fn restore_focus_windows(
    target_hwnd_raw: Option<isize>,
    target_pid: Option<i32>,
    timeout: Duration,
) -> Result<bool, PasteError> {
    let Some(hwnd_raw) = target_hwnd_raw else {
        return Ok(false);
    };
    if hwnd_raw == 0 {
        return Ok(false);
    }

    let target_hwnd = HWND(hwnd_raw as *mut c_void);
    if !unsafe { IsWindow(Some(target_hwnd)) }.as_bool() {
        return Ok(false);
    }

    let mut hwnd_pid = 0u32;
    unsafe { GetWindowThreadProcessId(target_hwnd, Some(&mut hwnd_pid)) };
    if hwnd_pid == 0 || hwnd_pid == std::process::id() {
        return Ok(false);
    }
    if let Some(expected_pid) = target_pid
        && expected_pid > 0
        && hwnd_pid != expected_pid as u32
    {
        return Ok(false);
    }

    let target = last_target_windows().filter(|target| target.hwnd == hwnd_raw);
    if is_target_focused(target_hwnd, target.as_ref()) {
        return Ok(true);
    }

    if unsafe { GetForegroundWindow() } != target_hwnd {
        let _ = unsafe { SetForegroundWindow(target_hwnd) };
    }

    let deadline = Instant::now() + timeout.min(FOCUS_RESTORE_TIMEOUT);
    let mut focus_to_restore = target.as_ref();
    loop {
        if is_target_focused(target_hwnd, target.as_ref()) {
            if let Ok(mut handoff) = LAST_FOCUS_HANDOFF.lock() {
                *handoff = Some(Instant::now());
            }
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        if unsafe { GetForegroundWindow() } == target_hwnd
            && let Some(target) = focus_to_restore.take()
        {
            if let Some(hwnd) = target.native_control() {
                restore_control_focus(target_hwnd, hwnd);
            } else {
                target.restore_editor_focus();
            }
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        thread::sleep(POLL_INTERVAL.min(remaining));
    }
}

fn is_target_focused(target_hwnd: HWND, target: Option<&TargetWindows>) -> bool {
    let focused_hwnd = target.and_then(TargetWindows::native_control);
    // Foreground activation can precede restoration of keyboard focus in the target thread.
    gui_thread_info(0).is_some_and(|info| {
        info.hwndActive == target_hwnd
            && !info.hwndFocus.is_invalid()
            && focused_hwnd.is_none_or(|hwnd| info.hwndFocus == hwnd)
    }) && target.is_none_or(TargetWindows::editor_has_focus)
        && unsafe { GetForegroundWindow() } == target_hwnd
}

fn restore_control_focus(target_hwnd: HWND, focused_hwnd: HWND) {
    if unsafe { GetAncestor(focused_hwnd, GA_ROOT) } != target_hwnd {
        return;
    }
    let focus_tid = unsafe { GetWindowThreadProcessId(focused_hwnd, None) };
    let current_tid = unsafe { GetCurrentThreadId() };
    if focus_tid == 0 {
        return;
    }
    let attached = current_tid != focus_tid && {
        // The paste worker may not have a message queue yet. SetFocus needs a shared queue.
        let _ = unsafe { PeekMessageW(&mut MSG::default(), None, 0, 0, PM_NOREMOVE) };
        unsafe { AttachThreadInput(current_tid, focus_tid, true) }.as_bool()
    };
    if (current_tid == focus_tid || attached) && unsafe { GetForegroundWindow() } == target_hwnd {
        let _ = unsafe { SetFocus(Some(focused_hwnd)) };
    }
    if attached {
        let _ = unsafe { AttachThreadInput(current_tid, focus_tid, false) };
    }
}

/// Returns `true` when this process is non-elevated and the current foreground window
/// belongs to an elevated process (meaning `SendInput` would be blocked by UIPI).
pub fn is_foreground_blocked_by_uipi() -> bool {
    // If MyClip itself is elevated, UIPI does not block sending input to standard/elevated apps.
    if is_current_process_elevated().unwrap_or(false) {
        return false;
    }
    let fg = unsafe { GetForegroundWindow() };
    if fg.is_invalid() {
        return false;
    }
    let mut fg_pid = 0u32;
    unsafe { GetWindowThreadProcessId(fg, Some(&mut fg_pid)) };
    if fg_pid == 0 || fg_pid == std::process::id() {
        return false;
    }
    is_pid_elevated(fg_pid).unwrap_or(false)
}

fn is_current_process_elevated() -> Option<bool> {
    let proc_handle = unsafe { GetCurrentProcess() };
    query_handle_elevation(proc_handle)
}

fn is_pid_elevated(pid: u32) -> Option<bool> {
    let handle = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(h) => h,
        Err(err) if err.code() == ERROR_ACCESS_DENIED.to_hresult() => return Some(true),
        Err(_) => return None,
    };
    let result = query_handle_elevation(handle);
    let _ = unsafe { CloseHandle(handle) };
    result
}

fn query_handle_elevation(process_handle: HANDLE) -> Option<bool> {
    let mut token = HANDLE::default();
    if let Err(err) = unsafe { OpenProcessToken(process_handle, TOKEN_QUERY, &mut token) } {
        if err.code() == ERROR_ACCESS_DENIED.to_hresult() {
            return Some(true);
        }
        return None;
    }

    let mut elevation = TOKEN_ELEVATION::default();
    let mut returned = 0u32;
    let res = unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            Some((&mut elevation as *mut TOKEN_ELEVATION).cast::<c_void>()),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        )
    };
    let _ = unsafe { CloseHandle(token) };
    res.ok().map(|()| elevation.TokenIsElevated != 0)
}

/// Waits until both `LWin` and `RWin` keys are released (up to `timeout`) so a `Win+V`
/// trigger does not turn synthetic `Ctrl+V` into `Win+Ctrl+V`.
pub fn wait_for_win_keys_released(timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        let lwin_down = (unsafe { GetAsyncKeyState(i32::from(VK_LWIN.0)) } as u16 & 0x8000) != 0;
        let rwin_down = (unsafe { GetAsyncKeyState(i32::from(VK_RWIN.0)) } as u16 & 0x8000) != 0;
        if !lwin_down && !rwin_down {
            return;
        }
        let now = Instant::now();
        if now >= deadline {
            return;
        }
        let remaining = deadline.saturating_duration_since(now);
        thread::sleep(POLL_INTERVAL.min(remaining));
    }
}

/// Synthesizes `Ctrl+V` via Win32 `SendInput` with hardware scan codes and
/// [`MYCLIP_SYNTHETIC_EXTRA_INFO`] so our own keyboard hook ignores it.
pub fn send_ctrl_v() -> Result<(), PasteError> {
    let ctrl_scan = unsafe { MapVirtualKeyW(u32::from(VK_CONTROL.0), MAPVK_VK_TO_VSC) } as u16;
    let v_scan = unsafe { MapVirtualKeyW(u32::from(VK_V.0), MAPVK_VK_TO_VSC) } as u16;

    let inputs = [
        kbd_input(VK_CONTROL, ctrl_scan, KEYBD_EVENT_FLAGS(0)),
        kbd_input(VK_V, v_scan, KEYBD_EVENT_FLAGS(0)),
        kbd_input(VK_V, v_scan, KEYEVENTF_KEYUP),
        kbd_input(VK_CONTROL, ctrl_scan, KEYEVENTF_KEYUP),
    ];

    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(PasteError::Platform(format!(
            "SendInput sent {sent}/{} events (possibly blocked by UIPI)",
            inputs.len()
        )));
    }
    Ok(())
}

fn kbd_input(vk: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: MYCLIP_SYNTHETIC_EXTRA_INFO,
            },
        },
    }
}
