//! Windows target capture: foreground HWND/process, DPI-scaled cursor position,
//! and caret lookup via `GetGUIThreadInfo` → UIA `TextPattern2.GetCaretRange` →
//! UIA `TextPattern.GetSelection` → focused input bounds → cursor fallback.

use std::{
    collections::HashMap,
    ffi::OsString,
    os::windows::ffi::OsStringExt,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex, Once},
};

use windows::{
    Win32::{
        Foundation::{CloseHandle, HWND, LPARAM, POINT},
        Graphics::Gdi::{MONITOR_DEFAULTTONEAREST, MonitorFromPoint},
        System::Threading::{
            OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        },
        UI::{
            Accessibility::IUIAutomationElement,
            HiDpi::{
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForMonitor, GetDpiForSystem,
                GetDpiForWindow, MDT_EFFECTIVE_DPI, SetProcessDpiAwarenessContext,
            },
            WindowsAndMessaging::{
                EnumWindows, GA_ROOT, GetAncestor, GetCursorPos, GetForegroundWindow,
                GetWindowThreadProcessId,
            },
        },
    },
    core::{AgileReference, BOOL, PWSTR},
};

pub(crate) use super::windows_caret::gui_thread_info;
pub(crate) use super::windows_icons::extract_file_icon;
use super::{
    CaptureTarget, ScreenPoint, fallback_app_display_name, physical_point_to_logical,
    windows_caret::{
        ComGuard, TextAnchor, is_uia_editor, query_caret_gui_thread_info, query_uia_anchor,
        query_uia_focus,
    },
    windows_icons::extract_and_cache_app_icon,
};

static DPI_INIT: Once = Once::new();
static APP_EXE_PATHS: LazyLock<Mutex<HashMap<String, PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Clone)]
pub(crate) struct TargetWindows {
    pub(crate) hwnd: isize,
    control: Option<isize>,
    // The paste worker does not share the capture thread's COM apartment.
    editor: Option<AgileReference<IUIAutomationElement>>,
}

impl TargetWindows {
    pub(crate) fn native_control(&self) -> Option<HWND> {
        // A virtual editor identifies the input more precisely than its hosting HWND.
        self.control
            .filter(|_| self.editor.is_none())
            .map(|raw| HWND(raw as _))
    }

    pub(crate) fn editor_has_focus(&self) -> bool {
        self.editor.is_none()
            || self
                .with_editor(|editor| {
                    unsafe { editor.CurrentHasKeyboardFocus() }
                        .is_ok_and(|focused| focused.as_bool())
                })
                .unwrap_or(false)
    }

    pub(crate) fn restore_editor_focus(&self) {
        let _ = self.with_editor(|editor| {
            if unsafe { GetForegroundWindow() } == HWND(self.hwnd as _) {
                let _ = unsafe { editor.SetFocus() };
            }
        });
    }

    fn with_editor<T>(&self, f: impl FnOnce(&IUIAutomationElement) -> T) -> Option<T> {
        let editor = self.editor.as_ref()?;
        let _com = ComGuard::init()?;
        Some(f(&editor.resolve().ok()?))
    }
}

static LAST_TARGET_WINDOWS: Mutex<Option<TargetWindows>> = Mutex::new(None);

pub(crate) fn last_target_windows() -> Option<TargetWindows> {
    LAST_TARGET_WINDOWS.lock().ok()?.clone()
}

#[cfg(test)]
pub fn last_target_hwnd() -> Option<isize> {
    last_target_windows().map(|target| target.hwnd)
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

    let info = (tid != 0).then(|| gui_thread_info(tid)).flatten();
    let native_caret = info
        .as_ref()
        .and_then(|info| query_caret_gui_thread_info(info, fg_hwnd));
    let control = info
        .as_ref()
        .filter(|info| info.hwndActive == fg_hwnd && !info.hwndFocus.is_invalid())
        .map(|info| info.hwndFocus)
        .filter(|hwnd| unsafe { GetAncestor(*hwnd, GA_ROOT) } == fg_hwnd);
    let external = pid != 0 && pid != std::process::id();
    let find_editor =
        external && (native_caret.is_none() || control.is_none_or(|hwnd| hwnd == fg_hwnd));
    let _com = if !fg_hwnd.is_invalid() && (find_editor || native_caret.is_none()) {
        ComGuard::init()
    } else {
        None
    };
    let focused = _com.as_ref().and_then(|_| query_uia_focus());
    let app = if external {
        let editor = focused
            .as_ref()
            .filter(|element| {
                find_editor && is_uia_editor(element) && unsafe { GetForegroundWindow() } == fg_hwnd
            })
            .and_then(|element| AgileReference::new(element).ok());
        if let Ok(mut target) = LAST_TARGET_WINDOWS.lock() {
            *target = Some(TargetWindows {
                hwnd: fg_hwnd.0 as isize,
                control: control.map(|hwnd| hwnd.0 as isize),
                editor,
            });
        }
        crate::paste::set_target_pid(Some(pid as i32));
        query_process_exe_name(pid)
    } else {
        // Drop the previous summon's target so a later paste never acts on a stale window.
        if let Ok(mut target) = LAST_TARGET_WINDOWS.lock() {
            *target = None;
        }
        crate::paste::set_target_pid(None);
        None
    };

    let cursor = query_cursor_logical();
    let anchor = native_caret.map(TextAnchor::Caret).or_else(|| {
        focused
            .as_ref()
            .and_then(|element| query_uia_anchor(element, fg_hwnd))
    });
    let (caret, focused_input) = match anchor {
        Some(TextAnchor::Caret(rect)) => (Some(rect), None),
        Some(TextAnchor::Input(rect)) => (None, Some(rect)),
        None => (None, None),
    };

    let app_name = app.as_deref().map(fallback_app_display_name);

    CaptureTarget {
        caret,
        focused_input,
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

/// Resolves a Windows executable name into `(display_name, cached_icon_rel_path)`.
pub fn resolve_app_info(app_id: &str, data_dir: &Path) -> (Option<String>, Option<String>) {
    let icon_rel = format!(
        "app-icons/{}.png",
        crate::store::types::sha256_hex(app_id.as_bytes())
    );
    let icon_full = data_dir.join(&icon_rel);
    let resolved_icon =
        (icon_full.exists() || extract_and_cache_app_icon(app_id, &icon_full)).then_some(icon_rel);

    (Some(fallback_app_display_name(app_id)), resolved_icon)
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

pub(crate) fn dpi_for_window(hwnd: HWND) -> u32 {
    if !hwnd.is_invalid() {
        let dpi = unsafe { GetDpiForWindow(hwnd) };
        if dpi > 0 {
            return dpi;
        }
    }
    let sys = unsafe { GetDpiForSystem() };
    if sys > 0 { sys } else { 96 }
}

pub(crate) fn dpi_for_point(pt: POINT) -> u32 {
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

pub(crate) fn query_process_exe_path(pid: u32) -> Option<PathBuf> {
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
    if len == 0 {
        return None;
    }
    Some(PathBuf::from(OsString::from_wide(&buf[..len as usize])))
}

pub(crate) fn record_exe_path(app_id: &str, path: PathBuf) {
    if let Ok(mut map) = APP_EXE_PATHS.lock() {
        map.insert(app_id.to_ascii_lowercase(), path);
    }
}

pub(crate) fn lookup_cached_exe_path(app_id: &str) -> Option<PathBuf> {
    APP_EXE_PATHS
        .lock()
        .ok()?
        .get(&app_id.to_ascii_lowercase())
        .cloned()
}

fn query_process_exe_name(pid: u32) -> Option<String> {
    let path = query_process_exe_path(pid)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_owned)
        .filter(|s| !s.is_empty())?;
    record_exe_path(&name, path);
    Some(name)
}

/// Enumerates top-level windows until `cb` returns `false`.
pub(crate) fn enum_windows<F: FnMut(HWND) -> bool>(mut cb: F) {
    unsafe extern "system" fn trampoline<F: FnMut(HWND) -> bool>(
        hwnd: HWND,
        lparam: LPARAM,
    ) -> BOOL {
        // SAFETY: `lparam` points to the live stack-allocated closure in `enum_windows`,
        // which stays valid and exclusively borrowed for the synchronous `EnumWindows` call.
        let cb = unsafe { &mut *(lparam.0 as *mut F) };
        if cb(hwnd) { BOOL(1) } else { BOOL(0) }
    }

    let _ = unsafe {
        EnumWindows(
            Some(trampoline::<F>),
            LPARAM(std::ptr::from_mut(&mut cb) as isize),
        )
    };
}
