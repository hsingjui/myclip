//! Windows low-level keyboard (`WH_KEYBOARD_LL`) and mouse (`WH_MOUSE_LL`) hooks.
//!
//! - Intercepts system-reserved shortcuts like `Win+V`, swallowing `V` and injecting a
//!   `VK 0xFF` key-up with [`WIN_MASK_EXTRA_INFO`] so releasing Win does not open the
//!   Start Menu (Stage 0 V3).
//! - Captures picker navigation and search keystrokes while the picker stays non-activating
//!   (`WS_EX_NOACTIVATE`), forwarding printable characters and editing keys directly to TS.
//! - Detects mouse presses outside MyClip's windows while the picker is non-activating.

use std::{
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
};

use tokio::sync::broadcast;
use windows::Win32::{
    Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    System::{LibraryLoader::GetModuleHandleW, Threading::GetCurrentThreadId},
    UI::{
        Input::KeyboardAndMouse::{
            INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC,
            MapVirtualKeyW, SendInput, VIRTUAL_KEY, VK_F4, VK_TAB,
        },
        WindowsAndMessaging::{
            CallNextHookEx, DispatchMessageW, GA_ROOT, GWL_EXSTYLE, GetAncestor,
            GetForegroundWindow, GetMessageW, GetWindowLongW, GetWindowRect, GetWindowTextW,
            GetWindowThreadProcessId, HHOOK, HWND_TOP, HWND_TOPMOST, IsIconic, IsWindowVisible,
            KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT, PostThreadMessageW, SWP_NOACTIVATE, SWP_NOMOVE,
            SWP_NOOWNERZORDER, SWP_NOSIZE, SetWindowPos, SetWindowsHookExW, TranslateMessage,
            UnhookWindowsHookEx, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN,
            WM_MBUTTONDOWN, WM_QUIT, WM_RBUTTONDOWN, WM_SYSKEYDOWN, WM_SYSKEYUP, WM_XBUTTONDOWN,
            WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WindowFromPoint,
        },
    },
};

use crate::{
    paste::windows::MYCLIP_SYNTHETIC_EXTRA_INFO,
    platform::{
        physical_point_to_logical,
        windows_target::{dpi_for_point, ensure_dpi_awareness, enum_windows},
    },
};

pub use super::windows_keys::{
    BrowseKeyAction, ModifierState, classify_browse_key, shortcut_matches,
};
use super::{
    CapturedKeyEvent, CapturedKeyKind, OutsidePressEvent, ParsedShortcut, RecordedKeyEvent,
    SystemShortcutEvent,
    windows_keys::{current_modifier_state, is_modifier_or_lock_vk, recordable_vk_to_key},
};

/// Unassigned virtual key injected as key-up when swallowing `Win+V` so Windows does not
/// interpret releasing `LWin`/`RWin` as a standalone Start Menu trigger.
pub const VK_MASK_UNASSIGNED: u16 = 0xFF;

/// `dwExtraInfo` tag stamped on the `VK 0xFF` Start-Menu mask key-up so our keyboard hook
/// ignores it immediately.
pub const WIN_MASK_EXTRA_INFO: usize = 0x4D59_4D4B; // "MYMK"

const CHANNEL_CAPACITY: usize = 64;

/// Longest gap between key-downs of a held key (Windows' maximum repeat delay is 1 s); a
/// longer gap means the key-up was never seen (secure desktop, lock screen) and this is a new press.
const SWALLOW_REPEAT_WINDOW_MS: u32 = 1500;

struct HookState {
    shortcut: Mutex<Option<(String, ParsedShortcut)>>,
    registered_shortcut: Mutex<Option<ParsedShortcut>>,
    swallowed_shortcut_vk: AtomicU32,
    swallowed_at_ms: AtomicU32,
    capture_keys_enabled: AtomicBool,
    recording_shortcut_enabled: AtomicBool,
    outside_press_enabled: AtomicBool,
    shortcut_tx: broadcast::Sender<SystemShortcutEvent>,
    key_tx: broadcast::Sender<CapturedKeyEvent>,
    record_tx: broadcast::Sender<RecordedKeyEvent>,
    outside_tx: broadcast::Sender<OutsidePressEvent>,
    thread_guard: Mutex<Option<HookThread>>,
}

struct HookThread {
    thread_id: u32,
    handle: Option<JoinHandle<()>>,
}

static HOOK_STATE: OnceLock<HookState> = OnceLock::new();

fn state() -> &'static HookState {
    HOOK_STATE.get_or_init(|| {
        let (shortcut_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        let (key_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        let (record_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        let (outside_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        HookState {
            shortcut: Mutex::new(None),
            registered_shortcut: Mutex::new(None),
            swallowed_shortcut_vk: AtomicU32::new(0),
            swallowed_at_ms: AtomicU32::new(0),
            capture_keys_enabled: AtomicBool::new(false),
            recording_shortcut_enabled: AtomicBool::new(false),
            outside_press_enabled: AtomicBool::new(false),
            shortcut_tx,
            key_tx,
            record_tx,
            outside_tx,
            thread_guard: Mutex::new(None),
        }
    })
}

fn ensure_hook_thread() -> Result<(), String> {
    let st = state();
    let mut guard = st.thread_guard.lock().unwrap();
    if guard.is_some() {
        return Ok(());
    }

    ensure_dpi_awareness();
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<u32, String>>(1);

    let handle = thread::Builder::new()
        .name("myclip-windows-hooks".into())
        .spawn(move || run_hook_loop(ready_tx))
        .map_err(|err| format!("failed to spawn Windows hook thread: {err}"))?;

    match ready_rx.recv() {
        Ok(Ok(thread_id)) => {
            *guard = Some(HookThread {
                thread_id,
                handle: Some(handle),
            });
            Ok(())
        }
        Ok(Err(err)) => {
            let _ = handle.join();
            Err(err)
        }
        Err(_) => {
            let _ = handle.join();
            Err("Windows hook thread terminated before installing hooks".into())
        }
    }
}

/// Configures or clears the active Windows system shortcut (e.g. `Win+V`).
pub fn set_system_shortcut(
    shortcut: Option<(String, ParsedShortcut)>,
) -> Result<broadcast::Receiver<SystemShortcutEvent>, String> {
    let st = state();
    let is_some = shortcut.is_some();
    *st.shortcut.lock().unwrap() = shortcut;
    if is_some {
        ensure_hook_thread()?;
    } else {
        st.swallowed_shortcut_vk.store(0, Ordering::SeqCst);
        maybe_shutdown_hooks_if_idle();
    }
    Ok(st.shortcut_tx.subscribe())
}

pub fn set_registered_shortcut(shortcut: Option<ParsedShortcut>) {
    *state().registered_shortcut.lock().unwrap() = shortcut;
}

/// Enables or disables low-level shortcut recording on Windows.
pub fn set_shortcut_recording_enabled(
    enabled: bool,
) -> Result<broadcast::Receiver<RecordedKeyEvent>, String> {
    let st = state();
    if enabled {
        ensure_hook_thread()?;
    }
    st.recording_shortcut_enabled
        .store(enabled, Ordering::SeqCst);
    if !enabled {
        maybe_shutdown_hooks_if_idle();
    }
    Ok(st.record_tx.subscribe())
}

/// Enables or disables non-activating picker key capture on Windows.
pub fn set_key_capture_enabled(
    enabled: bool,
) -> Result<broadcast::Receiver<CapturedKeyEvent>, String> {
    let st = state();
    if enabled {
        ensure_hook_thread()?;
    }
    st.capture_keys_enabled.store(enabled, Ordering::SeqCst);
    if !enabled {
        maybe_shutdown_hooks_if_idle();
    }
    Ok(st.key_tx.subscribe())
}

/// Enables or disables outside-window mouse press detection on Windows.
pub fn set_outside_press_enabled(
    enabled: bool,
) -> Result<broadcast::Receiver<OutsidePressEvent>, String> {
    let st = state();
    if enabled {
        ensure_hook_thread()?;
    }
    st.outside_press_enabled.store(enabled, Ordering::SeqCst);
    if !enabled {
        maybe_shutdown_hooks_if_idle();
    }
    Ok(st.outside_tx.subscribe())
}

/// Starts (or continues) swallowing `vk` until its key-up; returns `true` for a new press
/// and `false` for an auto-repeat of the press already being swallowed.
fn begin_swallow(st: &HookState, vk: u32, time_ms: u32) -> bool {
    let prev = st.swallowed_shortcut_vk.swap(vk, Ordering::SeqCst);
    let last = st.swallowed_at_ms.swap(time_ms, Ordering::SeqCst);
    is_new_press(prev, last, vk, time_ms)
}

/// Pure repeat classifier behind [`begin_swallow`].
fn is_new_press(prev_vk: u32, prev_time_ms: u32, vk: u32, time_ms: u32) -> bool {
    prev_vk != vk || time_ms.wrapping_sub(prev_time_ms) > SWALLOW_REPEAT_WINDOW_MS
}

fn maybe_shutdown_hooks_if_idle() {
    let st = state();
    let idle = st.shortcut.lock().unwrap().is_none()
        && !st.capture_keys_enabled.load(Ordering::SeqCst)
        && !st.recording_shortcut_enabled.load(Ordering::SeqCst)
        && !st.outside_press_enabled.load(Ordering::SeqCst);
    if idle {
        shutdown_hooks();
    }
}

/// Cleanly stops the background hook thread if running (used by integration tests).
pub fn shutdown_hooks() {
    let st = state();
    *st.shortcut.lock().unwrap() = None;
    st.capture_keys_enabled.store(false, Ordering::SeqCst);
    st.recording_shortcut_enabled.store(false, Ordering::SeqCst);
    st.outside_press_enabled.store(false, Ordering::SeqCst);

    let hook_thread = st.thread_guard.lock().unwrap().take();
    if let Some(mut ht) = hook_thread {
        let _ = unsafe { PostThreadMessageW(ht.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        if let Some(handle) = ht.handle.take() {
            let _ = handle.join();
        }
    }
}

fn is_foreground_own_process() -> bool {
    let fg = unsafe { GetForegroundWindow() };
    if fg.is_invalid() {
        return false;
    }
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(fg, Some(&mut pid)) };
    pid == std::process::id()
}

/// Injects an unassigned `VK 0xFF` key-up with [`WIN_MASK_EXTRA_INFO`] so releasing `LWin`/`RWin`
/// after swallowing `Win+V` does not trigger the Windows Start Menu.
pub fn inject_win_mask_key_up() {
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(VK_MASK_UNASSIGNED),
                wScan: 0,
                dwFlags: KEYEVENTF_KEYUP,
                time: 0,
                dwExtraInfo: WIN_MASK_EXTRA_INFO,
            },
        },
    };
    let _ = unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) };
}

pub fn raise_picker() {
    let picker = find_tool_window(PICKER_WINDOW_TITLE, true);
    if picker.is_invalid() {
        return;
    }
    raise_topmost_noactivate(picker);
    // Keep the preview popup above the picker so its speech-bubble arrow can cross the picker border.
    let preview = find_tool_window(PREVIEW_WINDOW_TITLE, false);
    if !preview.is_invalid() {
        raise_topmost_noactivate(preview);
    }
}

fn raise_topmost_noactivate(hwnd: HWND) {
    let flags = SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER;
    unsafe {
        if GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0 == 0 {
            let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, flags);
        }
        // Move ahead of other topmost windows without taking their keyboard focus.
        let _ = SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, flags);
    }
}

const PICKER_WINDOW_TITLE: &str = "MyClip";
const PREVIEW_WINDOW_TITLE: &str = "MyClip Preview";

fn is_tool_window_with_title(
    hwnd: HWND,
    own_pid: u32,
    require_visible: bool,
    matches_title: impl FnOnce(&[u16]) -> bool,
) -> bool {
    if require_visible
        && (!unsafe { IsWindowVisible(hwnd) }.as_bool() || unsafe { IsIconic(hwnd) }.as_bool())
    {
        return false;
    }
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if pid != own_pid {
        return false;
    }
    let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    if ex_style & WS_EX_TOOLWINDOW.0 == 0 || ex_style & WS_EX_TRANSPARENT.0 != 0 {
        return false;
    }
    let mut title = [0u16; 32];
    let len = unsafe { GetWindowTextW(hwnd, &mut title) } as usize;
    matches_title(&title[..len])
}

fn is_picker_or_preview_title(title: &[u16]) -> bool {
    title.iter().copied().eq(PICKER_WINDOW_TITLE.encode_utf16())
        || title
            .iter()
            .copied()
            .eq(PREVIEW_WINDOW_TITLE.encode_utf16())
}

fn find_tool_window(expected_title: &str, require_visible: bool) -> HWND {
    let own_pid = std::process::id();
    let mut found = HWND::default();

    enum_windows(|hwnd| {
        if !is_tool_window_with_title(hwnd, own_pid, require_visible, |title| {
            title.iter().copied().eq(expected_title.encode_utf16())
        }) {
            return true;
        }
        found = hwnd;
        false
    });

    found
}

fn run_hook_loop(ready_tx: mpsc::SyncSender<Result<u32, String>>) {
    let hmodule = match unsafe { GetModuleHandleW(None) } {
        Ok(h) => HINSTANCE(h.0),
        Err(err) => {
            let _ = ready_tx.send(Err(format!("GetModuleHandleW failed: {err}")));
            return;
        }
    };

    let kbd_hook = match unsafe {
        SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook_proc), Some(hmodule), 0)
    } {
        Ok(h) => h,
        Err(err) => {
            let _ = ready_tx.send(Err(format!(
                "SetWindowsHookExW(WH_KEYBOARD_LL) failed: {err}"
            )));
            return;
        }
    };

    let mouse_hook =
        match unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook_proc), Some(hmodule), 0) } {
            Ok(h) => h,
            Err(err) => {
                let _ = unsafe { UnhookWindowsHookEx(kbd_hook) };
                let _ = ready_tx.send(Err(format!("SetWindowsHookExW(WH_MOUSE_LL) failed: {err}")));
                return;
            }
        };

    let tid = unsafe { GetCurrentThreadId() };
    let _ = ready_tx.send(Ok(tid));

    let mut msg = MSG::default();
    unsafe {
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    let _ = unsafe { UnhookWindowsHookEx(mouse_hook) };
    let _ = unsafe { UnhookWindowsHookEx(kbd_hook) };
}

unsafe extern "system" fn keyboard_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code < 0 {
        return unsafe { CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam) };
    }

    let kb = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };

    // Always pass through our own synthetic events (mask key-up, replayed IME keys, Ctrl+V).
    if kb.dwExtraInfo == MYCLIP_SYNTHETIC_EXTRA_INFO || kb.dwExtraInfo == WIN_MASK_EXTRA_INFO {
        return unsafe { CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam) };
    }

    let msg = wparam.0 as u32;
    let is_key_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
    let is_key_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
    let st = state();

    if is_key_up {
        let swallowed = st.swallowed_shortcut_vk.load(Ordering::SeqCst);
        if swallowed != 0 && swallowed == kb.vkCode {
            st.swallowed_shortcut_vk.store(0, Ordering::SeqCst);
            return LRESULT(1);
        }
        return unsafe { CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam) };
    }

    if !is_key_down {
        return unsafe { CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam) };
    }

    let mods = current_modifier_state();

    // 0. Shortcut recording (only while a MyClip window is foreground).
    if st.recording_shortcut_enabled.load(Ordering::SeqCst) && is_foreground_own_process() {
        if is_modifier_or_lock_vk(kb.vkCode)
            || (mods.alt
                && !mods.ctrl
                && !mods.win
                && (kb.vkCode == u32::from(VK_TAB.0) || kb.vkCode == u32::from(VK_F4.0)))
        {
            return unsafe { CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam) };
        }
        if let Some(key) = recordable_vk_to_key(kb.vkCode) {
            if begin_swallow(st, kb.vkCode, kb.time) {
                if mods.win {
                    inject_win_mask_key_up();
                }
                let _ = st.record_tx.send(RecordedKeyEvent {
                    key,
                    shift: mods.shift,
                    ctrl: mods.ctrl,
                    alt: mods.alt,
                    win: mods.win,
                });
            }
            return LRESULT(1);
        }
    }

    // 1. Check configured system shortcut (e.g. Win+V).
    if let Ok(guard) = st.shortcut.try_lock()
        && let Some((ref label, parsed)) = *guard
        && shortcut_matches(&parsed, kb.vkCode, mods)
    {
        if begin_swallow(st, kb.vkCode, kb.time) {
            if parsed.win {
                inject_win_mask_key_up();
            }
            let _ = st.shortcut_tx.send(SystemShortcutEvent {
                shortcut: label.clone(),
            });
        }
        return LRESULT(1);
    }

    // 2. Non-activating picker key capture (navigation + search typing).
    if st.capture_keys_enabled.load(Ordering::SeqCst) {
        // Let RegisterHotKey receive the configured chord before assigning browse actions.
        if st.registered_shortcut.try_lock().is_ok_and(|shortcut| {
            shortcut.is_some_and(|parsed| shortcut_matches(&parsed, kb.vkCode, mods))
        }) {
            return unsafe { CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam) };
        }

        let scan_code = if kb.scanCode != 0 {
            kb.scanCode
        } else {
            unsafe { MapVirtualKeyW(kb.vkCode, MAPVK_VK_TO_VSC) }
        };

        match classify_browse_key(kb.vkCode, mods) {
            BrowseKeyAction::PassThrough => {}
            BrowseKeyAction::Navigation { key } => {
                let _ = st.key_tx.send(CapturedKeyEvent {
                    kind: CapturedKeyKind::Navigation,
                    key,
                    vk_code: kb.vkCode,
                    scan_code,
                    shift: mods.shift,
                    ctrl: mods.ctrl,
                    alt: mods.alt,
                });
                return LRESULT(1);
            }
            BrowseKeyAction::Printable { key } => {
                let _ = st.key_tx.send(CapturedKeyEvent {
                    kind: CapturedKeyKind::Printable,
                    key,
                    vk_code: kb.vkCode,
                    scan_code,
                    shift: mods.shift,
                    ctrl: mods.ctrl,
                    alt: mods.alt,
                });
                return LRESULT(1);
            }
        }
    }

    unsafe { CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam) }
}

unsafe extern "system" fn mouse_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && state().outside_press_enabled.load(Ordering::SeqCst) {
        let msg = wparam.0 as u32;
        if matches!(
            msg,
            WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN
        ) {
            let ms = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
            if is_point_outside_picker(ms.pt) {
                let dpi = dpi_for_point(ms.pt);
                let logical =
                    physical_point_to_logical(f64::from(ms.pt.x), f64::from(ms.pt.y), dpi);
                let _ = state().outside_tx.send(OutsidePressEvent {
                    x: logical.x,
                    y: logical.y,
                });
            }
        }
    }
    unsafe { CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam) }
}

fn is_point_outside_picker(pt: POINT) -> bool {
    let own_pid = std::process::id();
    let hwnd = unsafe { WindowFromPoint(pt) };
    if !hwnd.is_invalid() {
        let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
        let target = if root.is_invalid() { hwnd } else { root };
        if is_tool_window_with_title(target, own_pid, true, is_picker_or_preview_title) {
            return false;
        }
    }

    // Also check visible picker/preview rects:
    // `WindowFromPoint` can miss transparent/layered DirectComposition popup windows.
    let mut inside = false;
    enum_windows(|hwnd| {
        if !is_tool_window_with_title(hwnd, own_pid, true, is_picker_or_preview_title) {
            return true;
        }
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok()
            && pt.x >= rect.left
            && pt.x < rect.right
            && pt.y >= rect.top
            && pt.y < rect.bottom
        {
            inside = true;
            return false;
        }
        true
    });
    !inside
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_only_picker_and_preview_window_titles() {
        let to_utf16 = |s: &str| s.encode_utf16().collect::<Vec<_>>();
        assert!(is_picker_or_preview_title(&to_utf16("MyClip")));
        assert!(is_picker_or_preview_title(&to_utf16("MyClip Preview")));
        assert!(!is_picker_or_preview_title(&to_utf16("设置")));
        assert!(!is_picker_or_preview_title(&to_utf16("")));
    }

    #[test]
    fn treats_held_keys_as_repeats_and_recovers_from_lost_key_up() {
        let v = u32::from(b'V');
        assert!(is_new_press(0, 0, v, 1_000));
        assert!(!is_new_press(v, 1_000, v, 1_033));
        assert!(!is_new_press(v, 1_000, v, 2_000));
        assert!(is_new_press(v, 1_000, v, 5_000));
        assert!(is_new_press(u32::from(b'C'), 1_000, v, 1_010));
        assert!(!is_new_press(v, u32::MAX - 10, v, 20));
    }
}
