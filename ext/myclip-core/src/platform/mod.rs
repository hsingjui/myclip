//! Platform-specific target window, caret, and cursor capture utilities.

#[cfg(target_os = "macos")]
mod macos_target;
#[cfg(target_os = "macos")]
pub(crate) use macos_target::{FocusedElement, restore_focused_element};

#[cfg(target_os = "windows")]
mod windows_caret;
#[cfg(target_os = "windows")]
mod windows_icons;
#[cfg(target_os = "windows")]
pub mod windows_target;

#[cfg(all(test, target_os = "windows"))]
mod windows_tests;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};

use nsh_core::prelude::*;

type AppInfoCache = HashMap<(PathBuf, String), (Option<String>, Option<String>)>;

static APP_INFO_CACHE: OnceLock<RwLock<AppInfoCache>> = OnceLock::new();

/// Maximum plausible text caret height in logical points (Stage 0 V4 validation rule).
pub const MAX_CARET_HEIGHT: f64 = 200.0;

/// A 2D point in NSH screen coordinates (top-left of primary display is `(0, 0)`, `y` down, points).
#[derive(Debug, Clone, Copy, PartialEq, JsObject)]
pub struct ScreenPoint {
    /// Horizontal coordinate in points.
    pub x: f64,
    /// Vertical coordinate in points.
    pub y: f64,
}

/// A rectangle in NSH screen coordinates (top-left of primary display is `(0, 0)`, `y` down, points).
#[derive(Debug, Clone, Copy, PartialEq, JsObject)]
pub struct ScreenRect {
    /// Left edge in points.
    pub x: f64,
    /// Top edge in points.
    pub y: f64,
    /// Width in points.
    pub width: f64,
    /// Height in points.
    pub height: f64,
}

/// Target context captured right before showing the picker window.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct CaptureTarget {
    /// Focused text caret rectangle in screen coordinates, or `null` when unavailable.
    pub caret: Option<ScreenRect>,
    /// Focused text input bounds when the text caret is unavailable.
    pub focused_input: Option<ScreenRect>,
    /// Current mouse cursor position in screen coordinates.
    pub cursor: ScreenPoint,
    /// Frontmost application identifier (macOS bundle ID / Windows exe name), or `null`.
    pub app: Option<String>,
    /// Human-readable display name of the frontmost application (e.g. `"Pilo"`), or `null`.
    pub app_name: Option<String>,
}

/// Returns `true` when `rect` represents a plausible, non-degenerate text caret rectangle.
///
/// Rejects zero/negative height, non-finite values, Chrome `<textarea>` degenerate `(0, 0, 1, 0)`
/// rects, origin-pinned `1x1` rects, and oversized container rects (`height >= 200`).
pub fn is_valid_caret_rect(rect: &ScreenRect) -> bool {
    if !rect.x.is_finite()
        || !rect.y.is_finite()
        || !rect.width.is_finite()
        || !rect.height.is_finite()
    {
        return false;
    }
    if rect.width < 0.0 || rect.height <= 0.0 || rect.height >= MAX_CARET_HEIGHT {
        return false;
    }
    // Reject degenerate origin-pinned 0/1px rects reported by some webviews/controls.
    if rect.x == 0.0 && rect.y == 0.0 && rect.width <= 1.0 && rect.height <= 1.0 {
        return false;
    }
    true
}

/// Validates a raw caret rectangle against Stage 0 V4 filtering rules:
/// - All coordinates must be finite and `width >= 0`.
/// - `height` must be in `(0, 200)` (rejects bogus `(0, screenH, 0, 0)` rects and oversized boxes).
/// - When `display_bounds` is non-empty, the caret origin must fall within at least one active display.
pub fn validate_caret_rect(rect: ScreenRect, display_bounds: &[ScreenRect]) -> Option<ScreenRect> {
    if !is_valid_caret_rect(&rect) {
        return None;
    }
    if !display_bounds.is_empty() {
        let on_any_display = display_bounds.iter().any(|d| {
            rect.x >= d.x && rect.x <= d.x + d.width && rect.y >= d.y && rect.y < d.y + d.height
        });
        if !on_any_display {
            return None;
        }
    }
    Some(rect)
}

/// Converts a physical-pixel rectangle to logical screen points using `dpi` (defaulting to 96)
/// and returns `None` if the resulting rectangle fails [`is_valid_caret_rect`].
pub fn physical_rect_to_logical(
    left: f64,
    top: f64,
    width: f64,
    height: f64,
    dpi: u32,
) -> Option<ScreenRect> {
    let scale = dpi_scale(dpi);
    let rect = ScreenRect {
        x: left / scale,
        y: top / scale,
        width: width / scale,
        height: height / scale,
    };
    is_valid_caret_rect(&rect).then_some(rect)
}

/// Converts a physical-pixel point to logical screen points using `dpi` (defaulting to 96).
pub fn physical_point_to_logical(x: f64, y: f64, dpi: u32) -> ScreenPoint {
    let scale = dpi_scale(dpi);
    ScreenPoint {
        x: x / scale,
        y: y / scale,
    }
}

/// Returns the display scale factor for `dpi` (96 DPI = 1.0).
pub fn dpi_scale(dpi: u32) -> f64 {
    if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 }
}

/// Captures the frontmost app, mouse cursor position, and focused text caret rect.
pub fn capture_target() -> CaptureTarget {
    capture_target_with_options(true)
}

/// Captures the frontmost app and cursor position, querying Accessibility caret bounds only
/// when `need_caret` is `true`.
pub fn capture_target_with_options(need_caret: bool) -> CaptureTarget {
    #[cfg(target_os = "macos")]
    {
        macos_target::capture_target_with_options(need_caret)
    }
    #[cfg(target_os = "windows")]
    {
        let _ = need_caret;
        windows_target::capture_target()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = need_caret;
        CaptureTarget {
            caret: None,
            focused_input: None,
            cursor: ScreenPoint { x: 0.0, y: 0.0 },
            app: None,
            app_name: None,
        }
    }
}

/// Returns the identifier of the current frontmost non-self application
/// (bundle ID on macOS, executable name on Windows), or `None`.
pub fn frontmost_app_id() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        macos_target::frontmost_app_id()
    }
    #[cfg(target_os = "windows")]
    {
        windows_target::frontmost_app_id()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

/// Resolves an application identifier (`source_app`) into `(display_name, cached_icon_rel_path)`
/// where any extracted icon is cached under `data_dir/app-icons/`.
pub fn resolve_app_info(app_id: &str, data_dir: &Path) -> (Option<String>, Option<String>) {
    let trimmed = app_id.trim();
    if trimmed.is_empty() {
        return (None, None);
    }

    let cache = APP_INFO_CACHE.get_or_init(|| RwLock::new(HashMap::new()));
    let key = (data_dir.to_path_buf(), trimmed.to_owned());
    if let Ok(guard) = cache.read()
        && let Some(cached) = guard.get(&key)
    {
        return cached.clone();
    }

    let resolved = {
        #[cfg(target_os = "macos")]
        {
            macos_target::resolve_app_info(trimmed, data_dir)
        }
        #[cfg(target_os = "windows")]
        {
            windows_target::resolve_app_info(trimmed, data_dir)
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = data_dir;
            (Some(fallback_app_display_name(trimmed)), None)
        }
    };

    // Cache only complete results so a transient name/icon lookup failure is retried next time.
    if resolved.0.is_some()
        && resolved.1.is_some()
        && let Ok(mut guard) = cache.write()
    {
        // Bound cache size against synthetic/unbounded app IDs.
        if guard.len() >= 512 {
            guard.clear();
        }
        guard.insert(key, resolved.clone());
    }
    resolved
}

/// Extensions whose shell icon is specific to each file rather than shared by the type.
const PER_FILE_ICON_EXTENSIONS: &[&str] = &[
    "app",
    "appref-ms",
    "cpl",
    "exe",
    "icns",
    "ico",
    "lnk",
    "msc",
    "scr",
    "url",
];

/// Returns the icon cache key for a file reference and whether its icon must be read
/// from the file itself (`true`) instead of being shared by its type.
fn file_icon_cache_key(path: &str, is_dir: bool) -> (String, bool) {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if PER_FILE_ICON_EXTENSIONS.contains(&ext.as_str()) {
        let hash = crate::store::types::sha256_hex(path.as_bytes());
        return (format!("file-{hash}"), true);
    }
    let key = if is_dir {
        "folder".to_owned()
    } else if ext.is_empty() {
        "ext-none".to_owned()
    } else if ext.len() <= 16 && ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        format!("ext-{ext}")
    } else {
        format!("ext-{}", crate::store::types::sha256_hex(ext.as_bytes()))
    };
    (key, false)
}

/// Resolves the system shell icon for a file reference into a cached PNG under
/// `data_dir/file-icons/`, returning its relative path.
pub fn resolve_file_icon(path: &str, is_dir: bool, data_dir: &Path) -> Option<String> {
    let (key, per_file) = file_icon_cache_key(path, is_dir);
    let rel = format!("file-icons/{key}.png");
    let full = data_dir.join(&rel);
    if full.exists() {
        return Some(rel);
    }

    #[cfg(target_os = "macos")]
    let extracted = {
        let _ = per_file;
        macos_target::extract_file_icon(path, &full)
    };
    #[cfg(target_os = "windows")]
    let extracted = windows_target::extract_file_icon(path, is_dir, per_file, &full);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let extracted = {
        let _ = per_file;
        false
    };
    extracted.then_some(rel)
}

/// Best-effort human-readable fallback name when OS app metadata is unavailable.
pub fn fallback_app_display_name(app_id: &str) -> String {
    let trimmed = app_id.trim();
    if let Some(stem) = trimmed
        .strip_suffix(".exe")
        .or_else(|| trimmed.strip_suffix(".EXE"))
        .filter(|s| !s.is_empty())
    {
        return stem.to_owned();
    }
    if trimmed.contains('.')
        && let Some(last) = trimmed.rsplit('.').next().filter(|s| !s.is_empty())
    {
        return last.to_owned();
    }
    trimmed.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn primary_display() -> ScreenRect {
        ScreenRect {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1200.0,
        }
    }

    #[test]
    fn accepts_valid_macos_caret_rects() {
        let displays = [primary_display()];
        // TextEdit AXTextArea
        let textedit = ScreenRect {
            x: 319.0,
            y: 201.0,
            width: 0.0,
            height: 14.0,
        };
        assert_eq!(validate_caret_rect(textedit, &displays), Some(textedit));

        // Safari address bar AXTextField
        let safari = ScreenRect {
            x: 558.0,
            y: 123.0,
            width: 855.9,
            height: 16.0,
        };
        assert_eq!(validate_caret_rect(safari, &displays), Some(safari));
    }

    #[test]
    fn rejects_bogus_zero_height_and_bottom_edge_rects() {
        let displays = [primary_display()];
        // Terminal.app / Chrome address bar bogus rect from Stage 0 V4
        let bogus = ScreenRect {
            x: 0.0,
            y: 1200.0,
            width: 0.0,
            height: 0.0,
        };
        assert_eq!(validate_caret_rect(bogus, &displays), None);

        // Zero height at valid position
        let zero_h = ScreenRect {
            x: 100.0,
            y: 100.0,
            width: 1.0,
            height: 0.0,
        };
        assert_eq!(validate_caret_rect(zero_h, &displays), None);

        // Exactly at y == screenH (outside display)
        let bottom_edge = ScreenRect {
            x: 0.0,
            y: 1200.0,
            width: 0.0,
            height: 16.0,
        };
        assert_eq!(validate_caret_rect(bottom_edge, &displays), None);
    }

    #[test]
    fn rejects_oversized_negative_and_non_finite_rects() {
        let displays = [primary_display()];
        assert_eq!(
            validate_caret_rect(
                ScreenRect {
                    x: 100.0,
                    y: 100.0,
                    width: 10.0,
                    height: 200.0,
                },
                &displays
            ),
            None
        );
        assert_eq!(
            validate_caret_rect(
                ScreenRect {
                    x: 100.0,
                    y: 100.0,
                    width: -1.0,
                    height: 16.0,
                },
                &displays
            ),
            None
        );
        assert_eq!(
            validate_caret_rect(
                ScreenRect {
                    x: f64::NAN,
                    y: 100.0,
                    width: 0.0,
                    height: 16.0,
                },
                &displays
            ),
            None
        );
    }

    #[test]
    fn accepts_secondary_display_with_negative_coordinates() {
        let displays = [
            primary_display(),
            ScreenRect {
                x: -1440.0,
                y: 0.0,
                width: 1440.0,
                height: 900.0,
            },
        ];
        let left_screen_caret = ScreenRect {
            x: -500.0,
            y: 300.0,
            width: 0.0,
            height: 18.0,
        };
        assert_eq!(
            validate_caret_rect(left_screen_caret, &displays),
            Some(left_screen_caret)
        );

        let offscreen = ScreenRect {
            x: -2000.0,
            y: 300.0,
            width: 0.0,
            height: 18.0,
        };
        assert_eq!(validate_caret_rect(offscreen, &displays), None);
    }

    #[test]
    fn rejects_degenerate_windows_caret_rects() {
        // Chrome <textarea> degenerate rect (0, 0, 1, 0)
        assert!(!is_valid_caret_rect(&ScreenRect {
            x: 0.0,
            y: 0.0,
            width: 1.0,
            height: 0.0,
        }));
        // Degenerate origin 1x1
        assert!(!is_valid_caret_rect(&ScreenRect {
            x: 0.0,
            y: 0.0,
            width: 1.0,
            height: 1.0,
        }));
    }

    #[test]
    fn accepts_valid_caret_and_scales_dpi() {
        let rect = physical_rect_to_logical(300.0, 450.0, 3.0, 30.0, 144)
            .expect("valid 150% DPI caret rect");
        assert!((rect.x - 200.0).abs() < 1e-6);
        assert!((rect.y - 300.0).abs() < 1e-6);
        assert!((rect.width - 2.0).abs() < 1e-6);
        assert!((rect.height - 20.0).abs() < 1e-6);

        let pt = physical_point_to_logical(384.0, 192.0, 192);
        assert!((pt.x - 192.0).abs() < 1e-6);
        assert!((pt.y - 96.0).abs() < 1e-6);

        // Zero DPI safely defaults to 1.0
        assert_eq!(dpi_scale(0), 1.0);
    }

    #[test]
    fn file_icon_cache_key_shares_type_icons_and_isolates_per_file_icons() {
        assert_eq!(
            file_icon_cache_key("/tmp/a/Report.PDF", false),
            ("ext-pdf".to_owned(), false)
        );
        assert_eq!(
            file_icon_cache_key("/tmp/b/report.pdf", false),
            ("ext-pdf".to_owned(), false)
        );
        assert_eq!(
            file_icon_cache_key("/tmp/Makefile", false),
            ("ext-none".to_owned(), false)
        );
        assert_eq!(
            file_icon_cache_key("/tmp/folder", true),
            ("folder".to_owned(), false)
        );

        let (a, a_per_file) = file_icon_cache_key("/tmp/a/tool.exe", false);
        let (b, _) = file_icon_cache_key("/tmp/b/tool.exe", false);
        assert!(a_per_file);
        assert!(a.starts_with("file-"));
        assert_ne!(a, b);

        let (odd, _) = file_icon_cache_key("/tmp/x.we ird", false);
        assert!(odd.starts_with("ext-") && !odd.contains(' '));
    }
}
