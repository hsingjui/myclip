//! Windows caret and focused-editor anchor lookup via `GetGUIThreadInfo` and UI Automation.

use windows::Win32::{
    Foundation::{HWND, POINT, RPC_E_CHANGED_MODE, S_FALSE, S_OK},
    Graphics::Gdi::ClientToScreen,
    System::{
        Com::{
            CLSCTX_INPROC_SERVER, COINIT, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
            CoUninitialize, SAFEARRAY,
        },
        Ole::{
            SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetDim, SafeArrayGetElemsize,
            SafeArrayGetLBound, SafeArrayGetUBound, SafeArrayUnaccessData,
        },
    },
    UI::{
        Accessibility::{
            CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTextPattern,
            IUIAutomationTextPattern2, IUIAutomationTextRange, TextPatternRangeEndpoint_End,
            TextPatternRangeEndpoint_Start, TextUnit_Character, UIA_DocumentControlTypeId,
            UIA_EditControlTypeId, UIA_TextPattern2Id, UIA_TextPatternId,
        },
        WindowsAndMessaging::{GUITHREADINFO, GetGUIThreadInfo},
    },
};

use super::{
    ScreenRect, dpi_scale, is_valid_caret_rect, physical_rect_to_logical,
    windows_target::{dpi_for_point, dpi_for_window},
};

pub(crate) struct ComGuard {
    should_uninit: bool,
}

impl ComGuard {
    pub(crate) fn init() -> Option<Self> {
        Self::init_with(COINIT_MULTITHREADED)
    }

    pub(crate) fn init_with(mode: COINIT) -> Option<Self> {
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

pub(crate) enum TextAnchor {
    Caret(ScreenRect),
    Input(ScreenRect),
}

pub(crate) fn gui_thread_info(tid: u32) -> Option<GUITHREADINFO> {
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetGUIThreadInfo(tid, &mut info) }.ok()?;
    Some(info)
}

pub(crate) fn query_caret_gui_thread_info(
    gti: &GUITHREADINFO,
    fg_hwnd: HWND,
) -> Option<ScreenRect> {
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

pub(crate) fn query_uia_focus() -> Option<IUIAutomationElement> {
    let automation: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()?;
    unsafe { automation.GetFocusedElement() }.ok()
}

pub(crate) fn is_uia_editor(element: &IUIAutomationElement) -> bool {
    unsafe { element.CurrentControlType() }
        .is_ok_and(|kind| kind == UIA_EditControlTypeId || kind == UIA_DocumentControlTypeId)
        && unsafe { element.CurrentHasKeyboardFocus() }.is_ok_and(|focused| focused.as_bool())
}

pub(crate) fn query_uia_anchor(
    focused: &IUIAutomationElement,
    fg_hwnd: HWND,
) -> Option<TextAnchor> {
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
        && unsafe { focused.CurrentFrameworkId() }.ok()? == "nsh")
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
