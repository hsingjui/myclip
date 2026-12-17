//! macOS target capture: frontmost application, mouse cursor, and focused text caret
//! via `AXUIElementCreateApplication(frontmostPid)` (Stage 0 V4).

use std::ffi::{CStr, c_char, c_void};
use std::fs;
use std::io::Cursor;
use std::path::Path;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};

use image::ImageFormat;
use objc2::rc::autoreleasepool;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2_app_kit::{
    NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSRunningApplication, NSWorkspace,
};
use objc2_foundation::{NSBundle, NSDictionary, NSString};

use super::{
    CaptureTarget, ScreenPoint, ScreenRect, fallback_app_display_name, validate_caret_rect,
};

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const K_AX_ERROR_SUCCESS: i32 = 0;
const K_AX_VALUE_TYPE_CG_POINT: u32 = 1;
const K_AX_VALUE_TYPE_CG_SIZE: u32 = 2;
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
    fn CFEqual(a: *const c_void, b: *const c_void) -> u8;
    fn CFGetTypeID(cf: *const c_void) -> usize;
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
    fn AXValueGetTypeID() -> usize;
    fn AXValueGetValue(value: *const c_void, value_type: u32, value_ptr: *mut c_void) -> u8;
}

#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}

/// RAII guard for a retained CoreFoundation / AXUIElement object.
struct CfGuard(*const c_void);

impl CfGuard {
    fn new(ptr: *const c_void) -> Option<Self> {
        if ptr.is_null() { None } else { Some(Self(ptr)) }
    }

    fn as_ptr(&self) -> *const c_void {
        self.0
    }

    fn ax_value_ptr(&self) -> Option<*const c_void> {
        // SAFETY: A CfGuard always holds a valid retained CFTypeRef.
        (unsafe { CFGetTypeID(self.0) == AXValueGetTypeID() }).then_some(self.0)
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

fn cf_string(s: &CStr) -> Option<CfGuard> {
    // SAFETY: `s` is a valid NUL-terminated UTF-8 string.
    let raw =
        unsafe { CFStringCreateWithCString(ptr::null(), s.as_ptr(), K_CF_STRING_ENCODING_UTF8) };
    CfGuard::new(raw)
}

/// Returns `(pid, bundle_id, localized_name)` of the current frontmost macOS application.
fn frontmost_application() -> Option<(i32, Option<String>, Option<String>)> {
    autoreleasepool(|_| {
        let ws = NSWorkspace::sharedWorkspace();
        let app = ws.frontmostApplication()?;
        let pid = app.processIdentifier();
        if pid <= 0 {
            return None;
        }
        let bundle_id = app
            .bundleIdentifier()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty());
        let localized_name = app
            .localizedName()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty());
        Some((pid, bundle_id, localized_name))
    })
}

/// Returns the bundle identifier (or localized name fallback) of the current frontmost
/// non-self macOS application.
pub(crate) fn frontmost_app_id() -> Option<String> {
    let (pid, bundle_id, localized_name) = frontmost_application()?;
    if pid == std::process::id() as i32 {
        return None;
    }
    bundle_id.or(localized_name)
}

/// Resolves a macOS bundle identifier into `(display_name, cached_icon_rel_path)`.
pub(crate) fn resolve_app_info(app_id: &str, data_dir: &Path) -> (Option<String>, Option<String>) {
    let icon_rel = format!(
        "app-icons/{}.png",
        crate::store::types::sha256_hex(app_id.as_bytes())
    );
    let icon_full = data_dir.join(&icon_rel);
    let has_cached_icon = icon_full.exists();

    autoreleasepool(|_| {
        let ns_id = NSString::from_str(app_id);
        let running = NSRunningApplication::runningApplicationsWithBundleIdentifier(&ns_id);
        let running_app = running.firstObject();

        let mut display_name = running_app
            .as_ref()
            .and_then(|app| app.localizedName())
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty());

        let mut icon_image: Option<objc2::rc::Retained<NSImage>> = if has_cached_icon {
            None
        } else {
            running_app.as_ref().and_then(|app| app.icon())
        };

        if display_name.is_none() || (!has_cached_icon && icon_image.is_none()) {
            let ws = NSWorkspace::sharedWorkspace();
            if let Some(app_url) = ws.URLForApplicationWithBundleIdentifier(&ns_id) {
                if display_name.is_none() {
                    if let Some(bundle) = NSBundle::bundleWithURL(&app_url) {
                        display_name = bundle_string_key(&bundle, "CFBundleDisplayName")
                            .or_else(|| bundle_string_key(&bundle, "CFBundleName"));
                    }
                    if display_name.is_none() {
                        display_name = app_url
                            .lastPathComponent()
                            .map(|s| s.to_string())
                            .map(|s| s.strip_suffix(".app").unwrap_or(&s).to_owned())
                            .filter(|s| !s.is_empty());
                    }
                }
                if !has_cached_icon
                    && icon_image.is_none()
                    && let Some(app_path) = app_url.path()
                {
                    icon_image = Some(ws.iconForFile(&app_path));
                }
            }
        }

        let resolved_icon = if has_cached_icon {
            Some(icon_rel)
        } else if let Some(img) = icon_image {
            write_app_icon_png(&img, &icon_full).then_some(icon_rel)
        } else {
            None
        };

        let resolved_name = display_name.or_else(|| Some(fallback_app_display_name(app_id)));
        (resolved_name, resolved_icon)
    })
}

fn bundle_string_key(bundle: &NSBundle, key: &str) -> Option<String> {
    let ns_key = NSString::from_str(key);
    let obj = bundle.objectForInfoDictionaryKey(&ns_key)?;
    obj.downcast::<NSString>()
        .ok()
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
}

fn write_app_icon_png(icon: &NSImage, dest_path: &Path) -> bool {
    let Some(tiff) = icon.TIFFRepresentation() else {
        return false;
    };
    let Some(rep) = NSBitmapImageRep::imageRepWithData(&tiff) else {
        return false;
    };
    let props = NSDictionary::new();
    // SAFETY: `props` is an empty dictionary with valid ObjC type for `NSBitmapImageRep`.
    let Some(png_data) =
        (unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) })
    else {
        return false;
    };
    let raw_png = png_data.to_vec();
    let Ok(decoded) = image::load_from_memory(&raw_png) else {
        return false;
    };
    let resized = decoded.thumbnail(48, 48);
    let mut out_bytes = Vec::new();
    if resized
        .write_to(&mut Cursor::new(&mut out_bytes), ImageFormat::Png)
        .is_err()
    {
        return false;
    }
    if let Some(parent) = dest_path.parent()
        && fs::create_dir_all(parent).is_err()
    {
        return false;
    }
    let tmp_path = dest_path.with_extension(format!("png.tmp.{}", std::process::id()));
    if fs::write(&tmp_path, &out_bytes).is_err() {
        return false;
    }
    fs::rename(&tmp_path, dest_path).is_ok()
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

fn copy_ax_attribute(element: &CfGuard, name: &CStr) -> Option<CfGuard> {
    let attribute = cf_string(name)?;
    let mut value = ptr::null();
    // SAFETY: Callers pass an AXUIElementRef; attribute and out-pointer are valid.
    let err =
        unsafe { AXUIElementCopyAttributeValue(element.as_ptr(), attribute.as_ptr(), &mut value) };
    if err != K_AX_ERROR_SUCCESS {
        return None;
    }
    CfGuard::new(value)
}

fn focused_element(pid: i32) -> Option<CfGuard> {
    if !crate::paste::macos::is_accessibility_trusted() {
        return None;
    }
    // Query the frontmost app directly: AXUIElementCreateSystemWide has returned -25204 here.
    // SAFETY: `pid` is a positive process identifier.
    let app = CfGuard::new(unsafe { AXUIElementCreateApplication(pid) })?;
    copy_ax_attribute(&app, c"AXFocusedUIElement")
}

fn focused_caret_rect(focused_el: &CfGuard, display_bounds: &[ScreenRect]) -> Option<ScreenRect> {
    let range_val = copy_ax_attribute(focused_el, c"AXSelectedTextRange")?;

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
    // SAFETY: The AX value type is checked and the out-pointer matches kAXValueTypeCGRect.
    let ok = unsafe {
        AXValueGetValue(
            bounds_val.ax_value_ptr()?,
            K_AX_VALUE_TYPE_CG_RECT,
            (&mut cg_rect as *mut CGRect).cast(),
        )
    };
    if ok == 0 {
        return None;
    }

    validate_caret_rect(ScreenRect::from(cg_rect), display_bounds)
}

fn focused_input_rect(element: &CfGuard) -> Option<ScreenRect> {
    let role = copy_ax_attribute(element, c"AXRole")?;
    let text_field = cf_string(c"AXTextField")?;
    let text_area = cf_string(c"AXTextArea")?;
    // SAFETY: All three values are live CFTypeRefs.
    if unsafe {
        CFEqual(role.as_ptr(), text_field.as_ptr()) == 0
            && CFEqual(role.as_ptr(), text_area.as_ptr()) == 0
    } {
        return None;
    }

    let position = copy_ax_attribute(element, c"AXPosition")?;
    let size = copy_ax_attribute(element, c"AXSize")?;
    let mut rect = CGRect::default();
    // SAFETY: The AX value types are checked and each out-pointer matches its requested type.
    let ok = unsafe {
        AXValueGetValue(
            position.ax_value_ptr()?,
            K_AX_VALUE_TYPE_CG_POINT,
            (&mut rect.origin as *mut CGPoint).cast(),
        ) != 0
            && AXValueGetValue(
                size.ax_value_ptr()?,
                K_AX_VALUE_TYPE_CG_SIZE,
                (&mut rect.size as *mut CGSize).cast(),
            ) != 0
    };
    ok.then(|| ScreenRect::from(rect))
}

/// Keeps `NSGlassEffectView` rendering live Liquid Glass inside non-key `NshPanel` popups
/// on macOS 26+. Without overriding `_hasActiveAppearanceIgnoringKeyFocus`, AppKit downgrades
/// glass in non-focusable / non-activating panels to a flat inactive frosted blur.
///
/// shortcut: relies on AppKit's private `_hasActiveAppearanceIgnoringKeyFocus` selector on `NshPanel`;
/// remove once NSH exposes an active-appearance window option for non-key glass panels.
fn ensure_panel_liquid_glass_active() {
    static PATCHED: AtomicBool = AtomicBool::new(false);
    if PATCHED.load(Ordering::Acquire) {
        return;
    }
    // Only relevant on macOS 26+ where `NSGlassEffectView` exists.
    if AnyClass::get(c"NSGlassEffectView").is_none() {
        PATCHED.store(true, Ordering::Release);
        return;
    }
    let Some(cls) = AnyClass::get(c"NshPanel") else {
        // `NshPanel` is lazily registered when the first popup/panel window is created.
        return;
    };
    let sel = objc2::sel!(_hasActiveAppearanceIgnoringKeyFocus);
    if cls.instance_method(sel).is_none() {
        PATCHED.store(true, Ordering::Release);
        return;
    }

    unsafe extern "C-unwind" fn always_active_appearance(_this: *mut AnyObject, _cmd: Sel) -> Bool {
        Bool::YES
    }

    // SAFETY: `always_active_appearance` matches AppKit's `B@:` signature for
    // `_hasActiveAppearanceIgnoringKeyFocus` (verified via `instance_method` above),
    // and `class_addMethod` only adds the override on `NshPanel` without affecting
    // other `NSWindow` subclasses.
    unsafe {
        let imp: Imp = std::mem::transmute::<
            unsafe extern "C-unwind" fn(*mut AnyObject, Sel) -> Bool,
            Imp,
        >(always_active_appearance);
        objc2::ffi::class_addMethod(
            (cls as *const AnyClass).cast_mut(),
            sel,
            imp,
            c"B@:".as_ptr(),
        );
    }
    PATCHED.store(true, Ordering::Release);
}

/// Captures the frontmost app and the best available text and mouse anchors.
pub(crate) fn capture_target() -> CaptureTarget {
    ensure_panel_liquid_glass_active();
    let cursor = mouse_cursor_position();
    let Some((pid, app, app_name)) = frontmost_application() else {
        crate::paste::set_target_pid(None);
        return CaptureTarget {
            caret: None,
            focused_input: None,
            cursor,
            app: None,
            app_name: None,
        };
    };
    if pid == std::process::id() as i32 {
        return CaptureTarget {
            caret: None,
            focused_input: None,
            cursor,
            app: None,
            app_name: None,
        };
    }
    crate::paste::set_target_pid(Some(pid));
    let focused = focused_element(pid);
    let caret = focused
        .as_ref()
        .and_then(|element| focused_caret_rect(element, &active_display_bounds()));
    let focused_input = if caret.is_none() {
        focused.as_ref().and_then(focused_input_rect)
    } else {
        None
    };
    let resolved_name = app_name.or_else(|| app.as_deref().map(fallback_app_display_name));
    CaptureTarget {
        caret,
        focused_input,
        cursor,
        app,
        app_name: resolved_name,
    }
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
