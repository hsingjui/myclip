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
            GetAsyncKeyState, GetKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
            KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC, MapVirtualKeyW, SendInput, VIRTUAL_KEY, VK_ADD,
            VK_BACK, VK_CAPITAL, VK_CONTROL, VK_DECIMAL, VK_DELETE, VK_DIVIDE, VK_DOWN, VK_END,
            VK_ESCAPE, VK_F4, VK_HOME, VK_LCONTROL, VK_LEFT, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU,
            VK_MULTIPLY, VK_NUMLOCK, VK_RCONTROL, VK_RETURN, VK_RIGHT, VK_RMENU, VK_RSHIFT,
            VK_RWIN, VK_SCROLL, VK_SHIFT, VK_SPACE, VK_SUBTRACT, VK_TAB, VK_UP,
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

use super::{
    CapturedKeyEvent, CapturedKeyKind, OutsidePressEvent, ParsedShortcut, RecordedKeyEvent,
    SystemShortcutEvent,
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

/// Active modifier state snapshot used by the hook classifier.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ModifierState {
    /// Win (`LWin` or `RWin`) is down.
    pub win: bool,
    /// Ctrl (`LCtrl` or `RCtrl`) is down.
    pub ctrl: bool,
    /// Shift (`LShift` or `RShift`) is down.
    pub shift: bool,
    /// Alt (`LAlt` or `RAlt`) is down.
    pub alt: bool,
    /// Caps Lock toggle is active.
    pub caps_lock: bool,
}

/// Classification outcome for a keydown event while picker key capture is active.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BrowseKeyAction {
    /// Ignore and forward to the OS / foreground application.
    PassThrough,
    /// Swallow and emit a navigation/action key event.
    Navigation {
        /// Logical key name (`"ArrowDown"`, `"Enter"`, `"0"`, `"Backspace"`, `"c"`, ...).
        key: String,
    },
    /// Swallow and emit a printable character for search input.
    Printable {
        /// Logical key label (e.g. `"h"`, `";"`).
        key: String,
    },
}

struct HookState {
    shortcut: Mutex<Option<(String, ParsedShortcut)>>,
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

/// Pure classifier for browse-mode keydown events so navigation, digit, `Ctrl+C`, and
/// printable-character rules can be unit-tested independently of Win32 hooks.
pub fn classify_browse_key(vk_code: u32, mods: ModifierState) -> BrowseKeyAction {
    // Never intercept standalone modifier or lock keys.
    if is_modifier_or_lock_vk(vk_code) {
        return BrowseKeyAction::PassThrough;
    }

    // Never intercept Win-chorded system shortcuts here.
    if mods.win {
        return BrowseKeyAction::PassThrough;
    }

    // Ctrl+C -> copy without pasting.
    if mods.ctrl && !mods.alt && vk_code == u32::from(b'C') {
        return BrowseKeyAction::Navigation {
            key: "c".to_owned(),
        };
    }

    // Ctrl+P -> toggle pin on selected clip.
    if mods.ctrl && !mods.alt && !mods.shift && vk_code == u32::from(b'P') {
        return BrowseKeyAction::Navigation {
            key: "p".to_owned(),
        };
    }

    // Ctrl+F -> open search.
    if mods.ctrl && !mods.alt && !mods.shift && vk_code == u32::from(b'F') {
        return BrowseKeyAction::Navigation {
            key: "f".to_owned(),
        };
    }

    // Ctrl+Backspace -> clear search input.
    if mods.ctrl && !mods.alt && !mods.shift && vk_code == u32::from(VK_BACK.0) {
        return BrowseKeyAction::Navigation {
            key: "Backspace".to_owned(),
        };
    }

    // Ctrl+0..9 -> paste item N.
    if mods.ctrl && !mods.alt && !mods.shift {
        if let Some(digit) = digit_key_label(vk_code) {
            return BrowseKeyAction::Navigation { key: digit };
        }
        return BrowseKeyAction::PassThrough;
    }

    // Other Ctrl chords pass through.
    if mods.ctrl {
        return BrowseKeyAction::PassThrough;
    }
    if mods.alt {
        if let Some(digit) = digit_key_label(vk_code) {
            return BrowseKeyAction::Navigation { key: digit };
        }
        return BrowseKeyAction::PassThrough;
    }

    match vk_code {
        x if x == u32::from(VK_UP.0) => BrowseKeyAction::Navigation {
            key: "ArrowUp".to_owned(),
        },
        x if x == u32::from(VK_DOWN.0) => BrowseKeyAction::Navigation {
            key: "ArrowDown".to_owned(),
        },
        x if x == u32::from(VK_LEFT.0) => BrowseKeyAction::Navigation {
            key: "ArrowLeft".to_owned(),
        },
        x if x == u32::from(VK_RIGHT.0) => BrowseKeyAction::Navigation {
            key: "ArrowRight".to_owned(),
        },
        x if x == u32::from(VK_RETURN.0) => BrowseKeyAction::Navigation {
            key: "Enter".to_owned(),
        },
        x if x == u32::from(VK_ESCAPE.0) => BrowseKeyAction::Navigation {
            key: "Escape".to_owned(),
        },
        x if x == u32::from(VK_TAB.0) => BrowseKeyAction::Navigation {
            key: "Tab".to_owned(),
        },
        x if x == u32::from(VK_SPACE.0) => BrowseKeyAction::Navigation {
            key: " ".to_owned(),
        },
        x if x == u32::from(VK_BACK.0) => BrowseKeyAction::Navigation {
            key: "Backspace".to_owned(),
        },
        x if x == u32::from(VK_HOME.0) && !mods.shift => BrowseKeyAction::Navigation {
            key: "Home".to_owned(),
        },
        x if x == u32::from(VK_END.0) && !mods.shift => BrowseKeyAction::Navigation {
            key: "End".to_owned(),
        },
        x if x == u32::from(VK_DELETE.0) && !mods.shift => BrowseKeyAction::Navigation {
            key: "Delete".to_owned(),
        },
        _ => {
            if !mods.shift
                && let Some(digit) = digit_key_label(vk_code)
            {
                return BrowseKeyAction::Navigation { key: digit };
            }
            if let Some(label) = printable_key_label(vk_code, mods.shift, mods.caps_lock) {
                return BrowseKeyAction::Printable { key: label };
            }
            BrowseKeyAction::PassThrough
        }
    }
}

/// Checks whether a shortcut definition matches the incoming keydown virtual key and modifiers.
pub fn shortcut_matches(shortcut: &ParsedShortcut, vk_code: u32, mods: ModifierState) -> bool {
    shortcut.vk == vk_code
        && shortcut.win == mods.win
        && shortcut.ctrl == mods.ctrl
        && shortcut.shift == mods.shift
        && shortcut.alt == mods.alt
}

fn is_modifier_or_lock_vk(vk: u32) -> bool {
    matches!(
        vk,
        x if x == u32::from(VK_SHIFT.0)
            || x == u32::from(VK_LSHIFT.0)
            || x == u32::from(VK_RSHIFT.0)
            || x == u32::from(VK_CONTROL.0)
            || x == u32::from(VK_LCONTROL.0)
            || x == u32::from(VK_RCONTROL.0)
            || x == u32::from(VK_MENU.0)
            || x == u32::from(VK_LMENU.0)
            || x == u32::from(VK_RMENU.0)
            || x == u32::from(VK_LWIN.0)
            || x == u32::from(VK_RWIN.0)
            || x == u32::from(VK_CAPITAL.0)
            || x == u32::from(VK_NUMLOCK.0)
            || x == u32::from(VK_SCROLL.0)
    )
}

fn digit_key_label(vk: u32) -> Option<String> {
    match vk {
        0x30..=0x39 => Some(char::from(vk as u8).to_string()),
        0x60..=0x69 => Some(char::from((vk - 0x60) as u8 + b'0').to_string()),
        _ => None,
    }
}

fn printable_key_label(vk: u32, shift: bool, caps_lock: bool) -> Option<String> {
    match vk {
        0x30..=0x39 if shift => {
            let sym = match vk {
                0x30 => ")",
                0x31 => "!",
                0x32 => "@",
                0x33 => "#",
                0x34 => "$",
                0x35 => "%",
                0x36 => "^",
                0x37 => "&",
                0x38 => "*",
                0x39 => "(",
                _ => unreachable!(),
            };
            Some(sym.to_owned())
        }
        0x41..=0x5A => {
            let uppercase = shift ^ caps_lock;
            let ch = if uppercase {
                char::from(vk as u8)
            } else {
                char::from(vk as u8 + 32)
            };
            Some(ch.to_string())
        }
        x if x == u32::from(VK_ADD.0) => Some("+".to_owned()),
        x if x == u32::from(VK_SUBTRACT.0) => Some("-".to_owned()),
        x if x == u32::from(VK_MULTIPLY.0) => Some("*".to_owned()),
        x if x == u32::from(VK_DIVIDE.0) => Some("/".to_owned()),
        x if x == u32::from(VK_DECIMAL.0) => Some(".".to_owned()),
        0xBA => Some(if shift { ":" } else { ";" }.to_owned()),
        0xBB => Some(if shift { "+" } else { "=" }.to_owned()),
        0xBC => Some(if shift { "<" } else { "," }.to_owned()),
        0xBD => Some(if shift { "_" } else { "-" }.to_owned()),
        0xBE => Some(if shift { ">" } else { "." }.to_owned()),
        0xBF => Some(if shift { "?" } else { "/" }.to_owned()),
        0xC0 => Some(if shift { "~" } else { "`" }.to_owned()),
        0xDB => Some(if shift { "{" } else { "[" }.to_owned()),
        0xDC => Some(if shift { "|" } else { "\\" }.to_owned()),
        0xDD => Some(if shift { "}" } else { "]" }.to_owned()),
        0xDE => Some(if shift { "\"" } else { "'" }.to_owned()),
        _ => None,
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

fn recordable_vk_to_key(vk: u32) -> Option<String> {
    match vk {
        x if x == u32::from(VK_ESCAPE.0) => Some("Escape".to_owned()),
        x if x == u32::from(VK_SPACE.0) => Some("space".to_owned()),
        x if x == u32::from(VK_RETURN.0) => Some("enter".to_owned()),
        x if x == u32::from(VK_TAB.0) => Some("tab".to_owned()),
        x if x == u32::from(VK_BACK.0) => Some("backspace".to_owned()),
        x if x == u32::from(VK_DELETE.0) => Some("delete".to_owned()),
        x if x == u32::from(VK_UP.0) => Some("up".to_owned()),
        x if x == u32::from(VK_DOWN.0) => Some("down".to_owned()),
        x if x == u32::from(VK_LEFT.0) => Some("left".to_owned()),
        x if x == u32::from(VK_RIGHT.0) => Some("right".to_owned()),
        0x30..=0x39 => Some(char::from(vk as u8).to_string()),
        0x41..=0x5A => Some(char::from(vk as u8 + 32).to_string()),
        0x70..=0x87 => Some(format!("f{}", vk - 0x70 + 1)),
        0xBA => Some(";".to_owned()),
        0xBB => Some("=".to_owned()),
        0xBC => Some(",".to_owned()),
        0xBD => Some("-".to_owned()),
        0xBE => Some(".".to_owned()),
        0xBF => Some("/".to_owned()),
        0xC0 => Some("`".to_owned()),
        0xDB => Some("[".to_owned()),
        0xDC => Some("\\".to_owned()),
        0xDD => Some("]".to_owned()),
        0xDE => Some("'".to_owned()),
        _ => None,
    }
}

fn current_modifier_state() -> ModifierState {
    let down =
        |vk: VIRTUAL_KEY| (unsafe { GetAsyncKeyState(i32::from(vk.0)) } as u16 & 0x8000) != 0;
    let caps_lock = (unsafe { GetKeyState(i32::from(VK_CAPITAL.0)) } as u16 & 0x0001) != 0;
    ModifierState {
        win: down(VK_LWIN) || down(VK_RWIN),
        ctrl: down(VK_CONTROL) || down(VK_LCONTROL) || down(VK_RCONTROL),
        shift: down(VK_SHIFT) || down(VK_LSHIFT) || down(VK_RSHIFT),
        alt: down(VK_MENU) || down(VK_LMENU) || down(VK_RMENU),
        caps_lock,
    }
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
    use crate::hotkey::parse_shortcut;

    #[test]
    fn classifies_browse_navigation_and_printable_keys() {
        let none = ModifierState::default();
        assert_eq!(
            classify_browse_key(u32::from(VK_DOWN.0), none),
            BrowseKeyAction::Navigation {
                key: "ArrowDown".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(
                u32::from(VK_RETURN.0),
                ModifierState {
                    shift: true,
                    ..none
                }
            ),
            BrowseKeyAction::Navigation {
                key: "Enter".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(b'5'), none),
            BrowseKeyAction::Navigation {
                key: "5".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(b'3'), ModifierState { alt: true, ..none }),
            BrowseKeyAction::Navigation {
                key: "3".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(b'C'), ModifierState { ctrl: true, ..none }),
            BrowseKeyAction::Navigation {
                key: "c".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(b'P'), ModifierState { ctrl: true, ..none }),
            BrowseKeyAction::Navigation {
                key: "p".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(b'2'), ModifierState { ctrl: true, ..none }),
            BrowseKeyAction::Navigation {
                key: "2".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(VK_DELETE.0), none),
            BrowseKeyAction::Navigation {
                key: "Delete".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(b'H'), none),
            BrowseKeyAction::Printable {
                key: "h".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(
                u32::from(b'H'),
                ModifierState {
                    shift: true,
                    ..none
                }
            ),
            BrowseKeyAction::Printable {
                key: "H".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(VK_LWIN.0), ModifierState { win: true, ..none }),
            BrowseKeyAction::PassThrough
        );
        assert_eq!(
            classify_browse_key(u32::from(b'V'), ModifierState { win: true, ..none }),
            BrowseKeyAction::PassThrough
        );
        // Shift+digit types symbol into search instead of pasting item N.
        assert_eq!(
            classify_browse_key(
                u32::from(b'3'),
                ModifierState {
                    shift: true,
                    ..none
                }
            ),
            BrowseKeyAction::Printable {
                key: "#".to_owned()
            }
        );
    }

    #[test]
    fn classifies_search_editing_and_caps_lock_keys() {
        let none = ModifierState::default();
        assert_eq!(
            classify_browse_key(u32::from(VK_BACK.0), none),
            BrowseKeyAction::Navigation {
                key: "Backspace".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(VK_BACK.0), ModifierState { ctrl: true, ..none }),
            BrowseKeyAction::Navigation {
                key: "Backspace".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(VK_HOME.0), none),
            BrowseKeyAction::Navigation {
                key: "Home".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(u32::from(VK_END.0), none),
            BrowseKeyAction::Navigation {
                key: "End".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(
                u32::from(b'H'),
                ModifierState {
                    caps_lock: true,
                    ..none
                }
            ),
            BrowseKeyAction::Printable {
                key: "H".to_owned()
            }
        );
        assert_eq!(
            classify_browse_key(
                u32::from(b'H'),
                ModifierState {
                    shift: true,
                    caps_lock: true,
                    ..none
                }
            ),
            BrowseKeyAction::Printable {
                key: "h".to_owned()
            }
        );
    }

    #[test]
    fn matches_system_shortcut_modifiers_strictly() {
        let win_v = parse_shortcut("win+v").unwrap();
        assert!(shortcut_matches(
            &win_v,
            u32::from(b'V'),
            ModifierState {
                win: true,
                ..Default::default()
            }
        ));
        assert!(!shortcut_matches(
            &win_v,
            u32::from(b'V'),
            ModifierState {
                win: true,
                shift: true,
                ..Default::default()
            }
        ));
    }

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
