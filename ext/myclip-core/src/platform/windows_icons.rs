//! Windows application and shell file icon extraction to cached PNG files.

use std::{
    collections::HashSet,
    fs,
    io::Cursor,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use image::{DynamicImage, ImageFormat, RgbaImage};
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, S_OK, WPARAM},
        Graphics::Gdi::{
            BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, DIB_RGB_COLORS,
            DeleteDC, DeleteObject, GetDIBits, GetObjectW, HBITMAP, HDC,
        },
        Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL},
        System::Com::COINIT_APARTMENTTHREADED,
        UI::{
            Shell::{
                ExtractIconExW, SHDefExtractIconW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON,
                SHGFI_USEFILEATTRIBUTES, SHGetFileInfoW,
            },
            WindowsAndMessaging::{
                DestroyIcon, GCLP_HICON, GCLP_HICONSM, GET_CLASS_LONG_INDEX, GetIconInfo,
                GetWindowThreadProcessId, HICON, ICON_BIG, ICON_SMALL2, ICONINFO, IsWindowVisible,
                SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_GETICON,
            },
        },
    },
    core::PCWSTR,
};

use super::{
    windows_caret::ComGuard,
    windows_target::{
        enum_windows, lookup_cached_exe_path, query_process_exe_path, record_exe_path,
    },
};

const APP_ICON_SIZE: u32 = 48;
static ICON_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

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

pub(crate) fn extract_and_cache_app_icon(app_id: &str, dest_path: &Path) -> bool {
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
    if !pixels.as_chunks::<4>().0.iter().any(|px| px[3] != 0) {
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
                for (px, m) in pixels
                    .as_chunks_mut::<4>()
                    .0
                    .iter_mut()
                    .zip(mask.as_chunks::<4>().0)
                {
                    px[3] = if m[0] == 0 { 255 } else { 0 };
                }
                applied_mask = true;
            }
        }
        if !applied_mask {
            for px in pixels.as_chunks_mut::<4>().0 {
                px[3] = 255;
            }
        }
    }

    for px in pixels.as_chunks_mut::<4>().0 {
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
