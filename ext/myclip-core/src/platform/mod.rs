//! Platform-specific target capture and native `Paste` module bindings.

#[cfg(target_os = "macos")]
mod macos_target;

use nsh_core::prelude::*;

/// Maximum plausible text caret height in points (Stage 0 V4 validation rule).
const MAX_CARET_HEIGHT: f64 = 200.0;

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
    /// Current mouse cursor position in screen coordinates.
    pub cursor: ScreenPoint,
    /// Frontmost application identifier (macOS bundle ID / Windows exe name), or `null`.
    pub app: Option<String>,
}

/// Validates a raw caret rectangle against Stage 0 V4 filtering rules:
/// - All coordinates must be finite and `width >= 0`.
/// - `height` must be in `(0, 200)` (rejects bogus `(0, screenH, 0, 0)` rects and oversized boxes).
/// - When `display_bounds` is non-empty, the caret origin must fall within at least one active display.
pub fn validate_caret_rect(rect: ScreenRect, display_bounds: &[ScreenRect]) -> Option<ScreenRect> {
    if !rect.x.is_finite()
        || !rect.y.is_finite()
        || !rect.width.is_finite()
        || !rect.height.is_finite()
    {
        return None;
    }
    if rect.width < 0.0 || rect.height <= 0.0 || rect.height >= MAX_CARET_HEIGHT {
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

/// Captures the frontmost app, mouse cursor position, and focused text caret rect.
pub fn capture_target() -> CaptureTarget {
    #[cfg(target_os = "macos")]
    {
        macos_target::capture_target()
    }
    #[cfg(not(target_os = "macos"))]
    {
        CaptureTarget {
            caret: None,
            cursor: ScreenPoint { x: 0.0, y: 0.0 },
            app: None,
        }
    }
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
}
