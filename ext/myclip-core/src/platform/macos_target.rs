//! macOS target capture: frontmost application, mouse cursor, and focused text caret
//! via `AXUIElementCreateApplication(frontmostPid)` (Stage 0 V4).

use std::ffi::{CStr, c_char, c_void};
use std::ptr;

use super::{CaptureTarget, ScreenPoint, ScreenRect, validate_caret_rect};

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const K_AX_ERROR_SUCCESS: i32 = 0;
const K_AX_VALUE_TYPE_CG_RECT: u32 = 3;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CGSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

impl From<CGRect> for ScreenRect {
    fn from(r: CGRect) -> Self {
        Self {
            x: r.origin.x,
            y: r.origin.y,
            width: r.size.width,
            height: r.size.height,
        }
    }
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFRelease(cf: *const c_void);
    fn CFStringCreateWithCString(
        alloc: *const c_void,
        c_str: *const c_char,
        encoding: u32,
    ) -> *const c_void;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventCreate(source: *const c_void) -> *mut c_void;
    fn CGEventGetLocation(event: *const c_void) -> CGPoint;
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut u32,
        display_count: *mut u32,
    ) -> i32;
    fn CGDisplayBounds(display: u32) -> CGRect;
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementCreateApplication(pid: i32) -> *const c_void;
    fn AXUIElementCopyAttributeValue(
        element: *const c_void,
        attribute: *const c_void,
        value: *mut *const c_void,
    ) -> i32;
    fn AXUIElementCopyParameterizedAttributeValue(
        element: *const c_void,
        parameterized_attribute: *const c_void,
        parameter: *const c_void,
        result: *mut *const c_void,
    ) -> i32;
    fn AXValueGetValue(value: *const c_void, value_type: u32, value_ptr: *mut c_void) -> u8;
}

#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}

#[link(name = "objc")]
unsafe extern "C" {
    fn objc_getClass(name: *const c_char) -> *mut c_void;
    fn sel_registerName(name: *const c_char) -> *mut c_void;
    fn objc_msgSend();
    fn objc_autoreleasePoolPush() -> *mut c_void;
    fn objc_autoreleasePoolPop(pool: *mut c_void);
}

/// RAII guard for a retained CoreFoundation / AXUIElement object.
struct CfGuard(*const c_void);

impl CfGuard {
    fn new(ptr: *const c_void) -> Option<Self> {
        if ptr.is_null() { None } else { Some(Self(ptr)) }
    }

    fn as_ptr(&self) -> *const c_void {
        self.0
    }
}

impl Drop for CfGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `self.0` is a non-null owned CFTypeRef.
            unsafe { CFRelease(self.0) };
        }
    }
}

/// RAII guard for an Objective-C autorelease pool.
struct AutoreleasePool(*mut c_void);

impl AutoreleasePool {
    fn new() -> Self {
        // SAFETY: `objc_autoreleasePoolPush` is always valid to call on macOS.
        Self(unsafe { objc_autoreleasePoolPush() })
    }
}

impl Drop for AutoreleasePool {
    fn drop(&mut self) {
        // SAFETY: `self.0` was returned by `objc_autoreleasePoolPush`.
        unsafe { objc_autoreleasePoolPop(self.0) };
    }
}

fn cf_string(s: &CStr) -> Option<CfGuard> {
    // SAFETY: `s` is a valid NUL-terminated UTF-8 string.
    let raw =
        unsafe { CFStringCreateWithCString(ptr::null(), s.as_ptr(), K_CF_STRING_ENCODING_UTF8) };
    CfGuard::new(raw)
}

unsafe fn msg_send_ptr(receiver: *mut c_void, sel: *mut c_void) -> *mut c_void {
    let f: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
        unsafe { std::mem::transmute(objc_msgSend as *const ()) };
    unsafe { f(receiver, sel) }
}

unsafe fn msg_send_i32(receiver: *mut c_void, sel: *mut c_void) -> i32 {
    let f: unsafe extern "C" fn(*mut c_void, *mut c_void) -> i32 =
        unsafe { std::mem::transmute(objc_msgSend as *const ()) };
    unsafe { f(receiver, sel) }
}

unsafe fn msg_send_cstr(receiver: *mut c_void, sel: *mut c_void) -> *const c_char {
    let f: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *const c_char =
        unsafe { std::mem::transmute(objc_msgSend as *const ()) };
    unsafe { f(receiver, sel) }
}

/// Returns `(pid, bundle_id)` of the current frontmost macOS application.
fn frontmost_application() -> Option<(i32, Option<String>)> {
    let _pool = AutoreleasePool::new();
    // SAFETY: Standard AppKit `NSWorkspace.sharedWorkspace.frontmostApplication` calls.
    unsafe {
        let cls = objc_getClass(c"NSWorkspace".as_ptr());
        if cls.is_null() {
            return None;
        }
        let shared_sel = sel_registerName(c"sharedWorkspace".as_ptr());
        let ws = msg_send_ptr(cls, shared_sel);
        if ws.is_null() {
            return None;
        }
        let front_sel = sel_registerName(c"frontmostApplication".as_ptr());
        let app = msg_send_ptr(ws, front_sel);
        if app.is_null() {
            return None;
        }

        let pid_sel = sel_registerName(c"processIdentifier".as_ptr());
        let pid = msg_send_i32(app, pid_sel);
        if pid <= 0 {
            return None;
        }

        let bundle_sel = sel_registerName(c"bundleIdentifier".as_ptr());
        let bundle_ns = msg_send_ptr(app, bundle_sel);
        let bundle_id = if bundle_ns.is_null() {
            None
        } else {
            let utf8_sel = sel_registerName(c"UTF8String".as_ptr());
            let cstr = msg_send_cstr(bundle_ns, utf8_sel);
            if cstr.is_null() {
                None
            } else {
                Some(CStr::from_ptr(cstr).to_string_lossy().into_owned())
            }
        };

        Some((pid, bundle_id))
    }
}

/// Returns the current mouse cursor location in NSH screen coordinates
/// (top-left of primary display is `(0, 0)`, `y` grows down, in points).
fn mouse_cursor_position() -> ScreenPoint {
    // SAFETY: `CGEventCreate(NULL)` creates a synthetic event stamped with current cursor location.
    let event = unsafe { CGEventCreate(ptr::null()) };
    let Some(guard) = CfGuard::new(event.cast_const()) else {
        return ScreenPoint { x: 0.0, y: 0.0 };
    };
    // SAFETY: `guard.as_ptr()` is a valid CGEventRef.
    let loc = unsafe { CGEventGetLocation(guard.as_ptr()) };
    ScreenPoint {
        x: if loc.x.is_finite() { loc.x } else { 0.0 },
        y: if loc.y.is_finite() { loc.y } else { 0.0 },
    }
}

/// Returns bounds of all active displays in NSH screen coordinates (top-left origin, points).
pub(crate) fn active_display_bounds() -> Vec<ScreenRect> {
    let mut ids = [0u32; 32];
    let mut count: u32 = 0;
    // SAFETY: `ids` has capacity 32 and `count` is a valid out-pointer.
    let status = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if status != 0 || count == 0 {
        return Vec::new();
    }
    let len = (count as usize).min(ids.len());
    ids[..len]
        .iter()
        .map(|&id| {
            // SAFETY: `id` is an active CGDirectDisplayID returned by `CGGetActiveDisplayList`.
            ScreenRect::from(unsafe { CGDisplayBounds(id) })
        })
        .collect()
}

/// Reads the focused text caret rectangle for `pid` using `AXUIElementCreateApplication(pid)`.
///
/// Per Stage 0 macOS V4 findings, `AXUIElementCreateSystemWide()` fails with `-25204`,
/// so we query the frontmost application directly and validate the returned rect against
/// bogus zero-height / off-screen rects such as `(0, screenH, 0, 0)`.
fn focused_caret_rect(pid: i32, display_bounds: &[ScreenRect]) -> Option<ScreenRect> {
    // SAFETY: `AXIsProcessTrusted` has no preconditions.
    if !unsafe { AXIsProcessTrusted() } {
        return None;
    }

    // SAFETY: `pid` is a positive process identifier.
    let app_el = CfGuard::new(unsafe { AXUIElementCreateApplication(pid) })?;

    let focused_attr = cf_string(c"AXFocusedUIElement")?;
    let mut focused_raw: *const c_void = ptr::null();
    // SAFETY: All pointers are valid CFTypeRefs / out-pointers.
    let err = unsafe {
        AXUIElementCopyAttributeValue(app_el.as_ptr(), focused_attr.as_ptr(), &mut focused_raw)
    };
    if err != K_AX_ERROR_SUCCESS {
        return None;
    }
    let focused_el = CfGuard::new(focused_raw)?;

    let range_attr = cf_string(c"AXSelectedTextRange")?;
    let mut range_raw: *const c_void = ptr::null();
    // SAFETY: All pointers are valid CFTypeRefs / out-pointers.
    let err = unsafe {
        AXUIElementCopyAttributeValue(focused_el.as_ptr(), range_attr.as_ptr(), &mut range_raw)
    };
    if err != K_AX_ERROR_SUCCESS {
        return None;
    }
    let range_val = CfGuard::new(range_raw)?;

    let bounds_attr = cf_string(c"AXBoundsForRange")?;
    let mut bounds_raw: *const c_void = ptr::null();
    // SAFETY: All pointers are valid CFTypeRefs / out-pointers.
    let err = unsafe {
        AXUIElementCopyParameterizedAttributeValue(
            focused_el.as_ptr(),
            bounds_attr.as_ptr(),
            range_val.as_ptr(),
            &mut bounds_raw,
        )
    };
    if err != K_AX_ERROR_SUCCESS {
        return None;
    }
    let bounds_val = CfGuard::new(bounds_raw)?;

    let mut cg_rect = CGRect::default();
    // SAFETY: `bounds_val` is an AXValueRef and `cg_rect` matches `kAXValueTypeCGRect`.
    let ok = unsafe {
        AXValueGetValue(
            bounds_val.as_ptr(),
            K_AX_VALUE_TYPE_CG_RECT,
            (&mut cg_rect as *mut CGRect).cast::<c_void>(),
        )
    };
    if ok == 0 {
        return None;
    }

    validate_caret_rect(ScreenRect::from(cg_rect), display_bounds)
}

/// Captures the frontmost macOS app, mouse cursor position, and focused text caret rect.
pub(crate) fn capture_target() -> CaptureTarget {
    let cursor = mouse_cursor_position();
    let display_bounds = active_display_bounds();
    let Some((pid, app)) = frontmost_application() else {
        crate::paste::set_target_pid(None);
        return CaptureTarget {
            caret: None,
            cursor,
            app: None,
        };
    };
    crate::paste::set_target_pid(Some(pid));
    let caret = focused_caret_rect(pid, &display_bounds);
    CaptureTarget { caret, cursor, app }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_target_returns_finite_coordinates() {
        let target = capture_target();
        assert!(target.cursor.x.is_finite());
        assert!(target.cursor.y.is_finite());
        if let Some(caret) = target.caret {
            assert!(caret.height > 0.0 && caret.height < 200.0);
        }
    }
}
