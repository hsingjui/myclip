//! Cross-platform target window, caret, and cursor capture utilities.

#[cfg(target_os = "windows")]
pub mod windows_target;

#[cfg(all(test, target_os = "windows"))]
mod windows_tests;

use nsh_core::prelude::*;

/// Logical screen point (origin at primary display top-left, units in logical points).
#[derive(Debug, Clone, Copy, PartialEq, JsObject)]
pub struct TargetPoint {
    /// Horizontal coordinate in logical screen points.
    pub x: f64,
    /// Vertical coordinate in logical screen points.
    pub y: f64,
}

/// Logical screen rectangle (origin at primary display top-left, units in logical points).
#[derive(Debug, Clone, Copy, PartialEq, JsObject)]
pub struct TargetRect {
    /// Left coordinate in logical screen points.
    pub x: f64,
    /// Top coordinate in logical screen points.
    pub y: f64,
    /// Width in logical screen points.
    pub width: f64,
    /// Height in logical screen points.
    pub height: f64,
}

/// Snapshot of the active target application, text caret, and mouse cursor captured
/// immediately before showing the picker window.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct CapturedTarget {
    /// Active text caret bounding rectangle in logical screen points, or `None` when unavailable.
    pub caret: Option<TargetRect>,
    /// Current mouse cursor position in logical screen points.
    pub cursor: TargetPoint,
    /// Foreground application identifier (executable name on Windows, bundle/app name on macOS).
    pub app: Option<String>,
}

/// Maximum reasonable single-line caret height in logical points; larger rects are treated as
/// container bounds rather than a caret and rejected.
pub const MAX_CARET_HEIGHT_PT: f64 = 200.0;

/// Returns `true` when `rect` represents a plausible, non-degenerate text caret rectangle.
///
/// Rejects zero/negative height, non-finite values, Chrome `<textarea>` degenerate `(0, 0, 1, 0)`
/// rects, and oversized container rects (`height > 200`).
pub fn is_valid_caret_rect(rect: &TargetRect) -> bool {
    if !rect.x.is_finite()
        || !rect.y.is_finite()
        || !rect.width.is_finite()
        || !rect.height.is_finite()
    {
        return false;
    }
    if rect.height <= 0.0 || rect.height > MAX_CARET_HEIGHT_PT || rect.width < 0.0 {
        return false;
    }
    // Reject degenerate origin-pinned 0/1px rects reported by some webviews/controls.
    if rect.x == 0.0 && rect.y == 0.0 && rect.width <= 1.0 && rect.height <= 1.0 {
        return false;
    }
    true
}

/// Converts a physical-pixel rectangle to logical screen points using `dpi` (defaulting to 96)
/// and returns `None` if the resulting rectangle fails [`is_valid_caret_rect`].
pub fn physical_rect_to_logical(
    left: f64,
    top: f64,
    width: f64,
    height: f64,
    dpi: u32,
) -> Option<TargetRect> {
    let scale = dpi_scale(dpi);
    let rect = TargetRect {
        x: left / scale,
        y: top / scale,
        width: width / scale,
        height: height / scale,
    };
    is_valid_caret_rect(&rect).then_some(rect)
}

/// Converts a physical-pixel point to logical screen points using `dpi` (defaulting to 96).
pub fn physical_point_to_logical(x: f64, y: f64, dpi: u32) -> TargetPoint {
    let scale = dpi_scale(dpi);
    TargetPoint {
        x: x / scale,
        y: y / scale,
    }
}

/// Returns the display scale factor for `dpi` (96 DPI = 1.0).
pub fn dpi_scale(dpi: u32) -> f64 {
    if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 }
}

/// Captures the current foreground target window, text caret (if available), and cursor position,
/// recording the foreground target for subsequent `Paste.paste(..., { restoreFocus: true })`.
pub fn capture_target() -> CapturedTarget {
    #[cfg(target_os = "windows")]
    {
        windows_target::capture_target()
    }
    #[cfg(not(target_os = "windows"))]
    {
        #[cfg(target_os = "macos")]
        {
            let pid = crate::paste::macos::capture_frontmost_app_pid();
            crate::paste::set_target_pid(pid);
        }
        CapturedTarget {
            caret: None,
            cursor: TargetPoint { x: 0.0, y: 0.0 },
            app: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_degenerate_and_invalid_caret_rects() {
        // Chrome <textarea> degenerate rect (0, 0, 1, 0)
        assert!(!is_valid_caret_rect(&TargetRect {
            x: 0.0,
            y: 0.0,
            width: 1.0,
            height: 0.0,
        }));
        // Negative height
        assert!(!is_valid_caret_rect(&TargetRect {
            x: 100.0,
            y: 200.0,
            width: 2.0,
            height: -5.0,
        }));
        // Oversized container rect
        assert!(!is_valid_caret_rect(&TargetRect {
            x: 10.0,
            y: 10.0,
            width: 400.0,
            height: 250.0,
        }));
        // Degenerate origin 1x1
        assert!(!is_valid_caret_rect(&TargetRect {
            x: 0.0,
            y: 0.0,
            width: 1.0,
            height: 1.0,
        }));
        // NaN
        assert!(!is_valid_caret_rect(&TargetRect {
            x: f64::NAN,
            y: 10.0,
            width: 2.0,
            height: 18.0,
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
}
