//! Windows target capture: foreground HWND/process, DPI-scaled cursor position,
//! and caret lookup via `GetGUIThreadInfo` → UIA `TextPattern2.GetCaretRange` →
//! UIA `TextPattern.GetSelection` → cursor fallback.

use std::{
    ffi::OsString,
    os::windows::ffi::OsStringExt,
    path::Path,
    sync::{
        Once,
        atomic::{AtomicIsize, Ordering},
    },
};

use windows::{
    Win32::{
        Foundation::{CloseHandle, HWND, POINT, RPC_E_CHANGED_MODE, S_FALSE, S_OK},
        Graphics::Gdi::{ClientToScreen, MONITOR_DEFAULTTONEAREST, MonitorFromPoint},
        System::{
            Com::{
                CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
                CoUninitialize, SAFEARRAY,
            },
            Ole::{
                SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound,
                SafeArrayUnaccessData,
            },
            Threading::{
                OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                QueryFullProcessImageNameW,
            },
        },
        UI::{
            Accessibility::{
                CUIAutomation, IUIAutomation, IUIAutomationTextPattern, IUIAutomationTextPattern2,
                UIA_TextPattern2Id, UIA_TextPatternId,
            },
            HiDpi::{
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForMonitor, GetDpiForSystem,
                GetDpiForWindow, MDT_EFFECTIVE_DPI, SetProcessDpiAwarenessContext,
            },
            WindowsAndMessaging::{
                GUITHREADINFO, GetCursorPos, GetForegroundWindow, GetGUIThreadInfo,
                GetWindowThreadProcessId,
            },
        },
    },
    core::PWSTR,
};

use super::{
    CaptureTarget, ScreenPoint, ScreenRect, fallback_app_display_name, physical_point_to_logical,
    physical_rect_to_logical,
};

static DPI_INIT: Once = Once::new();

/// Last captured target foreground window handle (`HWND` as raw `isize`, 0 = none).
static LAST_TARGET_HWND: AtomicIsize = AtomicIsize::new(0);

/// Records the target foreground `HWND` to restore focus to during paste-back.
pub fn set_target_hwnd(hwnd: Option<isize>) {
    LAST_TARGET_HWND.store(hwnd.unwrap_or(0), Ordering::SeqCst);
}

/// Returns the last recorded target foreground `HWND`, if any.
pub fn last_target_hwnd() -> Option<isize> {
    let raw = LAST_TARGET_HWND.load(Ordering::SeqCst);
    if raw != 0 { Some(raw) } else { None }
}

/// Ensures Per-Monitor V2 DPI awareness is enabled once per process.
pub fn ensure_dpi_awareness() {
    DPI_INIT.call_once(|| {
        // Ignore errors if the host (e.g. NSH) already configured DPI awareness.
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    });
}

/// Captures the foreground window, text caret rect (or `None` when unavailable/degenerate),
/// and mouse cursor position in logical screen points.
pub fn capture_target() -> CaptureTarget {
    ensure_dpi_awareness();

    let fg_hwnd = unsafe { GetForegroundWindow() };
    let (tid, pid) = if !fg_hwnd.is_invalid() {
        let mut pid = 0u32;
        let tid = unsafe { GetWindowThreadProcessId(fg_hwnd, Some(&mut pid)) };
        (tid, pid)
    } else {
        (0, 0)
    };

    let own_pid = std::process::id();
    let app = if pid != 0 && pid != own_pid {
        set_target_hwnd(Some(fg_hwnd.0 as isize));
        crate::paste::set_target_pid(Some(pid as i32));
        query_process_exe_name(pid)
    } else {
        None
    };

    let cursor = query_cursor_logical();
    let caret = if !fg_hwnd.is_invalid() {
        query_caret_gui_thread_info(tid, fg_hwnd).or_else(|| query_caret_uia(fg_hwnd))
    } else {
        None
    };

    let app_name = app.as_deref().map(fallback_app_display_name);

    CaptureTarget {
        caret,
        focused_input: None,
        cursor,
        app,
        app_name,
    }
}

/// Returns the executable filename of the current foreground non-self Windows process.
pub fn frontmost_app_id() -> Option<String> {
    let fg_hwnd = unsafe { GetForegroundWindow() };
    if fg_hwnd.is_invalid() {
        return None;
    }
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(fg_hwnd, Some(&mut pid)) };
    if pid == 0 || pid == std::process::id() {
        return None;
    }
    query_process_exe_name(pid)
}

/// Resolves a Windows executable name into a display name.
pub fn resolve_app_info(app_id: &str) -> (Option<String>, Option<String>) {
    // shortcut: Windows app icon extraction not yet implemented, displays app name only.
    (Some(fallback_app_display_name(app_id)), None)
}

/// Returns the current mouse cursor position in logical screen points.
pub fn query_cursor_logical() -> ScreenPoint {
    ensure_dpi_awareness();
    let mut pt = POINT::default();
    if unsafe { GetCursorPos(&mut pt) }.is_err() {
        return ScreenPoint { x: 0.0, y: 0.0 };
    }
    let dpi = dpi_for_point(pt);
    physical_point_to_logical(f64::from(pt.x), f64::from(pt.y), dpi)
}

fn dpi_for_window(hwnd: HWND) -> u32 {
    if !hwnd.is_invalid() {
        let dpi = unsafe { GetDpiForWindow(hwnd) };
        if dpi > 0 {
            return dpi;
        }
    }
    let sys = unsafe { GetDpiForSystem() };
    if sys > 0 { sys } else { 96 }
}

fn dpi_for_point(pt: POINT) -> u32 {
    let monitor = unsafe { MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST) };
    if !monitor.is_invalid() {
        let mut dpi_x = 0u32;
        let mut dpi_y = 0u32;
        if unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) }.is_ok()
            && dpi_x > 0
        {
            return dpi_x;
        }
    }
    let sys = unsafe { GetDpiForSystem() };
    if sys > 0 { sys } else { 96 }
}

fn query_process_exe_name(pid: u32) -> Option<String> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buf = vec![0u16; 512];
    let mut len = buf.len() as u32;
    let res = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    };
    let _ = unsafe { CloseHandle(handle) };
    res.ok()?;
    let full = OsString::from_wide(&buf[..len as usize]);
    let full_str = full.to_string_lossy();
    Path::new(full_str.as_ref())
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_owned)
        .filter(|s| !s.is_empty())
}

fn query_caret_gui_thread_info(tid: u32, fg_hwnd: HWND) -> Option<ScreenRect> {
    if tid == 0 {
        return None;
    }
    let mut gti = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetGUIThreadInfo(tid, &mut gti) }.ok()?;
    if gti.hwndCaret.is_invalid() {
        return None;
    }

    let rc = gti.rcCaret;
    let phys_w = rc.right - rc.left;
    let phys_h = rc.bottom - rc.top;
    if phys_h <= 0 || phys_w < 0 {
        return None;
    }

    let mut top_left = POINT {
        x: rc.left,
        y: rc.top,
    };
    if !unsafe { ClientToScreen(gti.hwndCaret, &mut top_left) }.as_bool() {
        return None;
    }

    let dpi = dpi_for_window(gti.hwndCaret);
    let dpi = if dpi > 0 {
        dpi
    } else {
        dpi_for_window(fg_hwnd)
    };

    physical_rect_to_logical(
        f64::from(top_left.x),
        f64::from(top_left.y),
        f64::from(phys_w.max(1)),
        f64::from(phys_h),
        dpi,
    )
}

struct ComGuard {
    should_uninit: bool,
}

impl ComGuard {
    fn init() -> Option<Self> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Some(Self {
                should_uninit: true,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            Some(Self {
                should_uninit: false,
            })
        } else {
            None
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe { CoUninitialize() };
        }
    }
}

fn query_caret_uia(fg_hwnd: HWND) -> Option<ScreenRect> {
    let _com = ComGuard::init()?;
    let automation: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()?;
    let focused = unsafe { automation.GetFocusedElement() }.ok()?;
    let dpi = dpi_for_window(fg_hwnd);

    // 1. Prefer TextPattern2.GetCaretRange
    if let Ok(tp2) =
        unsafe { focused.GetCurrentPatternAs::<IUIAutomationTextPattern2>(UIA_TextPattern2Id) }
    {
        let mut is_active = windows::core::BOOL(0);
        if let Ok(range) = unsafe { tp2.GetCaretRange(&mut is_active) }
            && let Ok(sa) = unsafe { range.GetBoundingRectangles() }
            && let Some(rect) = extract_first_valid_rect_from_safearray(sa, dpi)
        {
            return Some(rect);
        }
    }

    // 2. Fall back to TextPattern.GetSelection
    if let Ok(tp) =
        unsafe { focused.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) }
        && let Ok(selection) = unsafe { tp.GetSelection() }
    {
        let len = unsafe { selection.Length() }.unwrap_or(0);
        if len > 0
            && let Ok(range) = unsafe { selection.GetElement(0) }
            && let Ok(sa) = unsafe { range.GetBoundingRectangles() }
            && let Some(rect) = extract_first_valid_rect_from_safearray(sa, dpi)
        {
            return Some(rect);
        }
    }

    None
}

fn extract_first_valid_rect_from_safearray(sa: *mut SAFEARRAY, dpi: u32) -> Option<ScreenRect> {
    if sa.is_null() {
        return None;
    }

    let result = (|| {
        let lbound = unsafe { SafeArrayGetLBound(sa, 1) }.ok()?;
        let ubound = unsafe { SafeArrayGetUBound(sa, 1) }.ok()?;
        let count = ubound.checked_sub(lbound)?.checked_add(1)?;
        if count < 4 {
            return None;
        }

        let mut data_ptr = std::ptr::null_mut();
        unsafe { SafeArrayAccessData(sa, &mut data_ptr) }.ok()?;
        let slice = unsafe { std::slice::from_raw_parts(data_ptr as *const f64, count as usize) };

        let mut found = None;
        for chunk in slice.as_chunks::<4>().0 {
            if let Some(rect) =
                physical_rect_to_logical(chunk[0], chunk[1], chunk[2], chunk[3], dpi)
            {
                found = Some(rect);
                break;
            }
        }
        let _ = unsafe { SafeArrayUnaccessData(sa) };
        found
    })();

    let _ = unsafe { SafeArrayDestroy(sa) };
    result
}
