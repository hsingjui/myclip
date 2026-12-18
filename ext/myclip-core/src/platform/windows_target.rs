//! Windows target capture: foreground HWND/process, DPI-scaled cursor position,
//! and caret lookup via `GetGUIThreadInfo` → UIA `TextPattern2.GetCaretRange` →
//! UIA `TextPattern.GetSelection` → focused input bounds → cursor fallback.

use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs,
    io::Cursor,
    os::windows::ffi::{OsStrExt, OsStringExt},
    path::{Path, PathBuf},
    sync::{
        LazyLock, Mutex, Once,
        atomic::{AtomicU64, Ordering},
    },
};

use image::{DynamicImage, ImageFormat, RgbaImage};
use windows::{
    Win32::{
        Foundation::{CloseHandle, HWND, LPARAM, POINT, RPC_E_CHANGED_MODE, S_FALSE, S_OK, WPARAM},
        Graphics::Gdi::{
            BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, ClientToScreen, CreateCompatibleDC,
            DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDIBits, GetObjectW, HBITMAP, HDC,
            MONITOR_DEFAULTTONEAREST, MonitorFromPoint,
        },
        Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL},
        System::{
            Com::{
                CLSCTX_INPROC_SERVER, COINIT, COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED,
                CoCreateInstance, CoInitializeEx, CoUninitialize, SAFEARRAY,
            },
            Ole::{
                SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetDim, SafeArrayGetElemsize,
                SafeArrayGetLBound, SafeArrayGetUBound, SafeArrayUnaccessData,
            },
            Threading::{
                OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                QueryFullProcessImageNameW,
            },
        },
        UI::{
            Accessibility::{
                CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTextPattern,
                IUIAutomationTextPattern2, IUIAutomationTextRange, TextPatternRangeEndpoint_End,
                TextPatternRangeEndpoint_Start, TextUnit_Character, UIA_DocumentControlTypeId,
                UIA_EditControlTypeId, UIA_TextPattern2Id, UIA_TextPatternId,
            },
            HiDpi::{
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForMonitor, GetDpiForSystem,
                GetDpiForWindow, MDT_EFFECTIVE_DPI, SetProcessDpiAwarenessContext,
            },
            Shell::{
                ExtractIconExW, SHDefExtractIconW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON,
                SHGFI_USEFILEATTRIBUTES, SHGetFileInfoW,
            },
            WindowsAndMessaging::{
                DestroyIcon, EnumWindows, GA_ROOT, GCLP_HICON, GCLP_HICONSM, GET_CLASS_LONG_INDEX,
                GUITHREADINFO, GetAncestor, GetCursorPos, GetForegroundWindow, GetGUIThreadInfo,
                GetIconInfo, GetWindowThreadProcessId, HICON, ICON_BIG, ICON_SMALL2, ICONINFO,
                IsWindowVisible, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_GETICON,
            },
        },
    },
    core::{AgileReference, BOOL, PCWSTR, PWSTR},
};

use super::{
    CaptureTarget, ScreenPoint, ScreenRect, dpi_scale, fallback_app_display_name,
    is_valid_caret_rect, physical_point_to_logical, physical_rect_to_logical,
};

static DPI_INIT: Once = Once::new();
const APP_ICON_SIZE: u32 = 48;
static APP_EXE_PATHS: LazyLock<Mutex<HashMap<String, PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ICON_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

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
    let resolved_icon = if icon_full.exists() {
        Some(icon_rel)
    } else if extract_and_cache_app_icon(app_id, &icon_full) {
        Some(icon_rel)
    } else {
        None
    };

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

fn query_process_exe_path(pid: u32) -> Option<PathBuf> {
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

fn record_exe_path(app_id: &str, path: PathBuf) {
    if let Ok(mut map) = APP_EXE_PATHS.lock() {
        map.insert(app_id.to_ascii_lowercase(), path);
    }
}

fn lookup_cached_exe_path(app_id: &str) -> Option<PathBuf> {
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

struct OwnedIcon(HICON);
impl Drop for OwnedIcon {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { DestroyIcon(self.0) };
        }
    }
}

struct BitmapGuard(HBITMAP);
impl Drop for BitmapGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { DeleteObject(self.0.into()) };
        }
    }
}

struct DcGuard(HDC);
impl Drop for DcGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { DeleteDC(self.0) };
        }
    }
}

fn extract_and_cache_app_icon(app_id: &str, dest_path: &Path) -> bool {
    let mut exe_path = lookup_cached_exe_path(app_id).or_else(|| {
        let p = PathBuf::from(app_id);
        p.is_file().then_some(p)
    });
    let mut hwnd = None;

    // shortcut: closed apps without a cached PNG cannot be resolved from exe name alone; upgrade by storing exe path if needed.
    if exe_path.is_none() {
        let (found_path, found_hwnd) = find_running_app_window(app_id);
        if let Some(ref path) = found_path {
            record_exe_path(app_id, path.clone());
        }
        exe_path = found_path;
        hwnd = found_hwnd;
    }

    let png_bytes = exe_path
        .as_deref()
        .and_then(extract_icon_from_exe)
        .and_then(|icon| hicon_to_png(icon.0))
        .or_else(|| {
            let target_hwnd = hwnd.or_else(|| find_running_app_window(app_id).1)?;
            let icon = window_icon(target_hwnd)?;
            hicon_to_png(icon)
        });

    let Some(bytes) = png_bytes else {
        return false;
    };
    write_icon_png(dest_path, &bytes)
}

/// Extracts the shell icon Explorer shows for `path` and caches it as PNG at `dest_path`.
/// Type icons (`per_file == false`) are looked up by name only, without touching the file.
pub(crate) fn extract_file_icon(
    path: &str,
    is_dir: bool,
    per_file: bool,
    dest_path: &Path,
) -> bool {
    let _com = ComGuard::init_with(COINIT_APARTMENTTHREADED);
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let attrs = if is_dir {
        FILE_ATTRIBUTE_DIRECTORY
    } else {
        FILE_ATTRIBUTE_NORMAL
    };
    let mut flags = SHGFI_ICON | SHGFI_LARGEICON;
    if !per_file {
        flags |= SHGFI_USEFILEATTRIBUTES;
    }
    let mut info = SHFILEINFOW::default();
    let found = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            attrs,
            Some(&mut info),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            flags,
        )
    };
    let icon = OwnedIcon(info.hIcon);
    if found == 0 || icon.0.is_invalid() {
        return false;
    }
    hicon_to_png(icon.0).is_some_and(|bytes| write_icon_png(dest_path, &bytes))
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

fn find_running_app_window(app_id: &str) -> (Option<PathBuf>, Option<HWND>) {
    let mut seen_pids = HashSet::new();
    let mut matched_pid = None;
    let mut exe_path = None;
    let mut found_hwnd = None;

    enum_windows(|hwnd| {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == 0 || pid == std::process::id() {
            return true;
        }

        let is_visible = unsafe { IsWindowVisible(hwnd) }.as_bool();
        if matched_pid == Some(pid) {
            if is_visible {
                found_hwnd = Some(hwnd);
                return false;
            }
            return true;
        }
        if !seen_pids.insert(pid) {
            return true;
        }

        let Some(path) = query_process_exe_path(pid) else {
            return true;
        };
        let matches = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(app_id));
        if matches {
            matched_pid = Some(pid);
            exe_path = Some(path);
            found_hwnd = Some(hwnd);
            if is_visible {
                return false;
            }
        }
        true
    });

    (exe_path, found_hwnd)
}

fn extract_icon_from_exe(exe_path: &Path) -> Option<OwnedIcon> {
    let wide: Vec<u16> = exe_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut large = HICON::default();
    let hr = unsafe {
        SHDefExtractIconW(
            PCWSTR(wide.as_ptr()),
            0,
            0,
            Some(&mut large),
            None,
            APP_ICON_SIZE,
        )
    };
    let large = OwnedIcon(large);
    if hr == S_OK && !large.0.is_invalid() {
        return Some(large);
    }
    drop(large);

    let mut fallback = HICON::default();
    let count = unsafe { ExtractIconExW(PCWSTR(wide.as_ptr()), 0, Some(&mut fallback), None, 1) };
    let fallback = OwnedIcon(fallback);
    if count > 0 && count != u32::MAX && !fallback.0.is_invalid() {
        return Some(fallback);
    }
    None
}

fn window_icon(hwnd: HWND) -> Option<HICON> {
    for kind in [ICON_BIG, ICON_SMALL2] {
        let mut raw = 0usize;
        let sent = unsafe {
            SendMessageTimeoutW(
                hwnd,
                WM_GETICON,
                WPARAM(kind as usize),
                LPARAM(0),
                SMTO_ABORTIFHUNG,
                100,
                Some(&mut raw),
            )
        };
        if sent.0 != 0 && raw != 0 {
            let hicon = HICON(raw as _);
            if !hicon.is_invalid() {
                return Some(hicon);
            }
        }
    }
    class_icon(hwnd, GCLP_HICON).or_else(|| class_icon(hwnd, GCLP_HICONSM))
}

fn class_icon(hwnd: HWND, index: GET_CLASS_LONG_INDEX) -> Option<HICON> {
    #[cfg(any(
        target_arch = "aarch64",
        target_arch = "arm64ec",
        target_arch = "x86_64"
    ))]
    let raw = unsafe { windows::Win32::UI::WindowsAndMessaging::GetClassLongPtrW(hwnd, index) };
    #[cfg(not(any(
        target_arch = "aarch64",
        target_arch = "arm64ec",
        target_arch = "x86_64"
    )))]
    let raw =
        unsafe { windows::Win32::UI::WindowsAndMessaging::GetClassLongW(hwnd, index) as usize };
    let hicon = HICON(raw as _);
    (!hicon.is_invalid()).then_some(hicon)
}

fn hicon_to_png(hicon: HICON) -> Option<Vec<u8>> {
    if hicon.is_invalid() {
        return None;
    }

    let mut info = ICONINFO::default();
    unsafe { GetIconInfo(hicon, &mut info) }.ok()?;
    let _color_guard = BitmapGuard(info.hbmColor);
    let _mask_guard = BitmapGuard(info.hbmMask);

    if info.hbmColor.is_invalid() {
        return None;
    }

    let mut bm = BITMAP::default();
    let got = unsafe {
        GetObjectW(
            info.hbmColor.into(),
            std::mem::size_of::<BITMAP>() as i32,
            Some((&mut bm as *mut BITMAP).cast()),
        )
    };
    if got == 0 || bm.bmWidth <= 0 || bm.bmHeight <= 0 {
        return None;
    }

    let width = u32::try_from(bm.bmWidth).ok()?;
    let height = u32::try_from(bm.bmHeight).ok()?;
    if width > 1024 || height > 1024 {
        return None;
    }

    let hdc = unsafe { CreateCompatibleDC(None) };
    if hdc.is_invalid() {
        return None;
    }
    let _dc_guard = DcGuard(hdc);

    let byte_len = (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)?;
    let mut pixels = vec![0u8; byte_len];
    let make_bmi = || BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: bm.bmWidth,
            // Negative height requests a top-down DIB matching `RgbaImage` row order.
            biHeight: -bm.bmHeight,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bmi = make_bmi();
    let scanlines = unsafe {
        GetDIBits(
            hdc,
            info.hbmColor,
            0,
            height,
            Some(pixels.as_mut_ptr().cast()),
            &mut bmi,
            DIB_RGB_COLORS,
        )
    };
    if scanlines == 0 {
        return None;
    }

    // Legacy 24-bit/indexed icons leave the alpha byte zeroed; derive alpha from `hbmMask`.
    if !pixels.chunks_exact(4).any(|px| px[3] != 0) {
        let mut applied_mask = false;
        if !info.hbmMask.is_invalid() {
            let mut mask = vec![0u8; byte_len];
            let mut mask_bmi = make_bmi();
            let mask_lines = unsafe {
                GetDIBits(
                    hdc,
                    info.hbmMask,
                    0,
                    height,
                    Some(mask.as_mut_ptr().cast()),
                    &mut mask_bmi,
                    DIB_RGB_COLORS,
                )
            };
            if mask_lines > 0 {
                for (px, m) in pixels.chunks_exact_mut(4).zip(mask.chunks_exact(4)) {
                    px[3] = if m[0] == 0 { 255 } else { 0 };
                }
                applied_mask = true;
            }
        }
        if !applied_mask {
            for px in pixels.chunks_exact_mut(4) {
                px[3] = 255;
            }
        }
    }

    for px in pixels.chunks_exact_mut(4) {
        px.swap(0, 2);
    }

    let rgba = RgbaImage::from_raw(width, height, pixels)?;
    let img = if width > APP_ICON_SIZE || height > APP_ICON_SIZE {
        DynamicImage::ImageRgba8(rgba).thumbnail(APP_ICON_SIZE, APP_ICON_SIZE)
    } else {
        DynamicImage::ImageRgba8(rgba)
    };

    let mut out = Vec::new();
    img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .ok()?;
    Some(out)
}

fn write_icon_png(dest_path: &Path, bytes: &[u8]) -> bool {
    if let Some(parent) = dest_path.parent()
        && fs::create_dir_all(parent).is_err()
    {
        return false;
    }
    let seq = ICON_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = dest_path.with_extension(format!("png.tmp.{}.{seq}", std::process::id()));
    if fs::write(&tmp_path, bytes).is_err() {
        return false;
    }
    if fs::rename(&tmp_path, dest_path).is_ok() {
        return true;
    }
    let _ = fs::remove_file(&tmp_path);
    dest_path.exists()
}

pub(crate) fn gui_thread_info(tid: u32) -> Option<GUITHREADINFO> {
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetGUIThreadInfo(tid, &mut info) }.ok()?;
    Some(info)
}

fn query_caret_gui_thread_info(gti: &GUITHREADINFO, fg_hwnd: HWND) -> Option<ScreenRect> {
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
        Self::init_with(COINIT_MULTITHREADED)
    }

    fn init_with(mode: COINIT) -> Option<Self> {
        let hr = unsafe { CoInitializeEx(None, mode) };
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

enum TextAnchor {
    Caret(ScreenRect),
    Input(ScreenRect),
}

fn query_uia_focus() -> Option<IUIAutomationElement> {
    let automation: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()?;
    unsafe { automation.GetFocusedElement() }.ok()
}

fn is_uia_editor(element: &IUIAutomationElement) -> bool {
    unsafe { element.CurrentControlType() }
        .is_ok_and(|kind| kind == UIA_EditControlTypeId || kind == UIA_DocumentControlTypeId)
        && unsafe { element.CurrentHasKeyboardFocus() }.is_ok_and(|focused| focused.as_bool())
}

fn query_uia_anchor(focused: &IUIAutomationElement, fg_hwnd: HWND) -> Option<TextAnchor> {
    let dpi = dpi_for_window(fg_hwnd);

    // 1. Prefer TextPattern2.GetCaretRange
    if let Ok(tp2) =
        unsafe { focused.GetCurrentPatternAs::<IUIAutomationTextPattern2>(UIA_TextPattern2Id) }
    {
        let mut is_active = windows::core::BOOL(0);
        if let Ok(range) = unsafe { tp2.GetCaretRange(&mut is_active) }
            && is_active.as_bool()
            && let Some(rect) = uia_caret_rect(&range, dpi)
        {
            return Some(TextAnchor::Caret(rect));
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
            && let Some(rect) = uia_caret_rect(&range, dpi)
        {
            return Some(TextAnchor::Caret(rect));
        }
    }

    uia_focused_edit_anchor(focused)
}

fn uia_focused_edit_anchor(focused: &IUIAutomationElement) -> Option<TextAnchor> {
    if unsafe { focused.CurrentControlType() }.ok()? != UIA_EditControlTypeId
        || !unsafe { focused.CurrentHasKeyboardFocus() }.ok()?.as_bool()
        || unsafe { focused.CurrentIsOffscreen() }.ok()?.as_bool()
    {
        return None;
    }

    let bounds = unsafe { focused.CurrentBoundingRectangle() }.ok()?;
    let scale = dpi_scale(dpi_for_point(POINT {
        x: bounds.left,
        y: bounds.top,
    }));
    let rect = ScreenRect {
        x: f64::from(bounds.left) / scale,
        y: f64::from(bounds.top) / scale,
        width: (f64::from(bounds.right) - f64::from(bounds.left)) / scale,
        height: (f64::from(bounds.bottom) - f64::from(bounds.top)) / scale,
    };
    if rect.width > 0.0 && rect.height > 0.0 {
        return Some(TextAnchor::Input(rect));
    }

    // NSH rich editors expose a zero-width keyboard sink placed at the insertion point.
    (rect.width == 0.0
        && is_valid_caret_rect(&rect)
        && unsafe { focused.CurrentFrameworkId() }.ok()?.to_string() == "nsh")
        .then_some(TextAnchor::Caret(rect))
}

fn uia_caret_rect(range: &IUIAutomationTextRange, dpi: u32) -> Option<ScreenRect> {
    let bounds = |range: &IUIAutomationTextRange| {
        let sa = unsafe { range.GetBoundingRectangles() }.ok()?;
        extract_first_valid_rect_from_safearray(sa, dpi)
    };
    if let Some(rect) = bounds(range) {
        return Some(rect);
    }

    // UIA can return no bounds for a collapsed range, even when the caret is visible.
    let start = TextPatternRangeEndpoint_Start;
    let end = TextPatternRangeEndpoint_End;
    if unsafe { range.CompareEndpoints(start, range, end) }.ok()? != 0 {
        return None;
    }

    [(end, 1), (start, -1)]
        .into_iter()
        .find_map(|(endpoint, step)| {
            let adjacent = unsafe { range.Clone() }.ok()?;
            let moved =
                unsafe { adjacent.MoveEndpointByUnit(endpoint, TextUnit_Character, step) }.ok()?;
            if moved != step {
                return None;
            }
            let mut rect = bounds(&adjacent)?;
            // shortcut: glyph edges approximate the caret in bidirectional text; prefer UIA bounds.
            if step < 0 {
                rect.x += rect.width;
            }
            rect.width = 0.0;
            Some(rect)
        })
}

struct SafeArrayGuard(*mut SAFEARRAY);
impl Drop for SafeArrayGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            let _ = unsafe { SafeArrayDestroy(self.0) };
        }
    }
}

struct SafeArrayDataGuard(*mut SAFEARRAY);
impl Drop for SafeArrayDataGuard {
    fn drop(&mut self) {
        let _ = unsafe { SafeArrayUnaccessData(self.0) };
    }
}

fn extract_first_valid_rect_from_safearray(sa: *mut SAFEARRAY, dpi: u32) -> Option<ScreenRect> {
    if sa.is_null() {
        return None;
    }
    let _array_guard = SafeArrayGuard(sa);

    if unsafe { SafeArrayGetDim(sa) } != 1
        || unsafe { SafeArrayGetElemsize(sa) } as usize != std::mem::size_of::<f64>()
    {
        return None;
    }

    let lbound = unsafe { SafeArrayGetLBound(sa, 1) }.ok()?;
    let ubound = unsafe { SafeArrayGetUBound(sa, 1) }.ok()?;
    let count = usize::try_from(ubound.checked_sub(lbound)?.checked_add(1)?).ok()?;
    if count < 4 {
        return None;
    }
    let byte_len = count.checked_mul(std::mem::size_of::<f64>())?;
    if byte_len > isize::MAX as usize {
        return None;
    }

    let mut data_ptr = std::ptr::null_mut();
    unsafe { SafeArrayAccessData(sa, &mut data_ptr) }.ok()?;
    let _data_guard = SafeArrayDataGuard(sa);
    if data_ptr.is_null() {
        return None;
    }

    // SAFETY: `SafeArrayAccessData` succeeded with a non-null pointer to `count` contiguous
    // `f64`-sized elements locked for `_data_guard`; reading as `u8` avoids alignment requirements.
    let bytes = unsafe { std::slice::from_raw_parts(data_ptr.cast::<u8>(), byte_len) };
    for rect_bytes in bytes.as_chunks::<32>().0 {
        let (coords, _) = rect_bytes.as_chunks::<8>();
        if let Some(rect) = physical_rect_to_logical(
            f64::from_ne_bytes(coords[0]),
            f64::from_ne_bytes(coords[1]),
            f64::from_ne_bytes(coords[2]),
            f64::from_ne_bytes(coords[3]),
            dpi,
        ) {
            return Some(rect);
        }
    }
    None
}
