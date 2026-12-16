//! Windows low-level keyboard (`WH_KEYBOARD_LL`) and mouse (`WH_MOUSE_LL`) hooks.
//!
//! - Intercepts system-reserved shortcuts like `Win+V`, swallowing `V` and injecting a
//!   `VK 0xFF` key-up with [`WIN_MASK_EXTRA_INFO`] so releasing Win does not open the
//!   Start Menu (Stage 0 V3).
//! - Captures browse-mode navigation keys and queues the first printable character
//!   (plus any rapid follow-up keys during focus activation) for scan-code-preserving
//!   `wScan` replay so Microsoft Pinyin Chinese IME works seamlessly.
//! - Detects mouse presses outside MyClip's windows while the picker is non-activating.

use std::{
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use tokio::sync::broadcast;
use windows::Win32::{
    Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::Gdi::{MONITOR_DEFAULTTONEAREST, MonitorFromPoint},
    System::{
        LibraryLoader::GetModuleHandleW,
        Threading::{AttachThreadInput, GetCurrentThreadId},
    },
    UI::{
        HiDpi::{GetDpiForMonitor, GetDpiForSystem, MDT_EFFECTIVE_DPI},
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBD_EVENT_FLAGS, KEYBDINPUT,
            KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC, MapVirtualKeyW, SendInput, VIRTUAL_KEY, VK_CAPITAL,
            VK_CONTROL, VK_DELETE, VK_DOWN, VK_ESCAPE, VK_LCONTROL, VK_LEFT, VK_LMENU, VK_LSHIFT,
            VK_LWIN, VK_MENU, VK_NUMLOCK, VK_RCONTROL, VK_RETURN, VK_RIGHT, VK_RMENU, VK_RSHIFT,
            VK_RWIN, VK_SCROLL, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
        },
        WindowsAndMessaging::{
            CallNextHookEx, DispatchMessageW, EnumWindows, GA_ROOT, GWL_EXSTYLE, GetAncestor,
            GetForegroundWindow, GetMessageW, GetWindowLongW, GetWindowRect,
            GetWindowThreadProcessId, HHOOK, IsIconic, IsWindowVisible, KBDLLHOOKSTRUCT, MSG,
            MSLLHOOKSTRUCT, PostThreadMessageW, SetForegroundWindow, SetWindowsHookExW,
            TranslateMessage, UnhookWindowsHookEx, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN,
            WM_KEYUP, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_QUIT, WM_RBUTTONDOWN, WM_SYSKEYDOWN,
            WM_SYSKEYUP, WM_XBUTTONDOWN, WS_EX_NOACTIVATE, WS_EX_TRANSPARENT, WindowFromPoint,
        },
    },
};
use windows::core::BOOL;

use crate::{
    paste::windows::MYCLIP_SYNTHETIC_EXTRA_INFO,
    platform::{physical_point_to_logical, windows_target::ensure_dpi_awareness},
};

use super::{
    CapturedKeyEvent, CapturedKeyKind, OutsidePressEvent, ParsedShortcut, SystemShortcutEvent,
};

/// Unassigned virtual key injected as key-up when swallowing `Win+V` so Windows does not
/// interpret releasing `LWin`/`RWin` as a standalone Start Menu trigger.
pub const VK_MASK_UNASSIGNED: u16 = 0xFF;

/// `dwExtraInfo` tag stamped on the `VK 0xFF` Start-Menu mask key-up so our keyboard hook
/// ignores it immediately.
pub const WIN_MASK_EXTRA_INFO: usize = 0x4D59_4D4B; // "MYMK"

const CHANNEL_CAPACITY: usize = 64;

/// A printable key queued during the browse-to-search focus transition, retaining both
/// its virtual key and hardware scan code (`wScan`) for IME-safe replay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PendingReplayKey {
    /// Win32 virtual key code.
    pub vk: u16,
    /// Hardware scan code (`KBDLLHOOKSTRUCT.scanCode`).
    pub scan: u16,
    /// Whether Shift was held when the key was pressed.
    pub shift: bool,
}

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
}

/// Classification outcome for a keydown event while browse-mode key capture is active.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BrowseKeyAction {
    /// Ignore and forward to the OS / foreground application.
    PassThrough,
    /// Swallow and emit a navigation/action key event.
    Navigation {
        /// Logical key name (`"ArrowDown"`, `"Enter"`, `"0"`, `"c"`, ...).
        key: String,
    },
    /// Swallow, queue for scan-code-preserving replay, and transition to search mode.
    Printable {
        /// Logical key label (e.g. `"h"`, `";"`).
        key: String,
    },
}

struct HookState {
    shortcut: Mutex<Option<(String, ParsedShortcut)>>,
    swallowed_shortcut_vk: AtomicU32,
    capture_keys_enabled: AtomicBool,
    transitioning_to_search: AtomicBool,
    outside_press_enabled: AtomicBool,
    pending_replay: Mutex<Vec<PendingReplayKey>>,
    shortcut_tx: broadcast::Sender<SystemShortcutEvent>,
    key_tx: broadcast::Sender<CapturedKeyEvent>,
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
        let (outside_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        HookState {
            shortcut: Mutex::new(None),
            swallowed_shortcut_vk: AtomicU32::new(0),
            capture_keys_enabled: AtomicBool::new(false),
            transitioning_to_search: AtomicBool::new(false),
            outside_press_enabled: AtomicBool::new(false),
            pending_replay: Mutex::new(Vec::new()),
            shortcut_tx,
            key_tx,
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
    st.swallowed_shortcut_vk.store(0, Ordering::SeqCst);
    if is_some {
        ensure_hook_thread()?;
    } else {
        maybe_shutdown_hooks_if_idle();
    }
    Ok(st.shortcut_tx.subscribe())
}

/// Enables or disables browse-mode key capture on Windows.
pub fn set_key_capture_enabled(
    enabled: bool,
) -> Result<broadcast::Receiver<CapturedKeyEvent>, String> {
    let st = state();
    if enabled {
        st.transitioning_to_search.store(false, Ordering::SeqCst);
        st.pending_replay.lock().unwrap().clear();
        ensure_hook_thread()?;
    }
    st.capture_keys_enabled.store(enabled, Ordering::SeqCst);
    if !enabled {
        st.transitioning_to_search.store(false, Ordering::SeqCst);
        st.pending_replay.lock().unwrap().clear();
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

/// Drains queued printable keys captured during the browse-to-search transition, disables
/// browse-mode key capture, waits briefly for our window to hold focus, and replays every
/// queued key with its original hardware scan code (`wScan`) so Chinese IME works properly.
pub fn replay_pending_keys() -> Result<(), String> {
    let st = state();
    // Wait briefly for our own window to become foreground after TS calls `focus()`.
    let mut own_fg = wait_for_own_foreground(Duration::from_millis(80));
    if !own_fg {
        // Windows foreground lock can block a background process's plain `SetForegroundWindow`
        // when transitioning from a non-activating popup (`WS_EX_NOACTIVATE`) to search mode.
        // Attach to the current foreground thread to grant activation to our focusable window.
        activate_own_focusable_window();
        own_fg = wait_for_own_foreground(Duration::from_millis(120));
    }
    // Give the focused <Input> and IME context a short settling window (Stage 0 V3).
    if own_fg {
        thread::sleep(Duration::from_millis(20));
    }

    let queued: Vec<PendingReplayKey> = {
        let mut buf = st.pending_replay.lock().unwrap();
        std::mem::take(&mut *buf)
    };
    st.capture_keys_enabled.store(false, Ordering::SeqCst);
    st.transitioning_to_search.store(false, Ordering::SeqCst);

    if own_fg {
        for key in queued {
            send_replayed_key(key)?;
        }
    }
    maybe_shutdown_hooks_if_idle();
    Ok(())
}

/// Returns a snapshot of currently queued replay keys (useful for diagnostics/tests).
pub fn pending_replay_snapshot() -> Vec<PendingReplayKey> {
    state().pending_replay.lock().unwrap().clone()
}

fn maybe_shutdown_hooks_if_idle() {
    let st = state();
    let idle = st.shortcut.lock().unwrap().is_none()
        && !st.capture_keys_enabled.load(Ordering::SeqCst)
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
    st.transitioning_to_search.store(false, Ordering::SeqCst);
    st.outside_press_enabled.store(false, Ordering::SeqCst);
    st.pending_replay.lock().unwrap().clear();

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
        x if x == u32::from(VK_DELETE.0) && !mods.shift => BrowseKeyAction::Navigation {
            key: "Delete".to_owned(),
        },
        _ => {
            if !mods.shift
                && let Some(digit) = digit_key_label(vk_code)
            {
                return BrowseKeyAction::Navigation { key: digit };
            }
            if let Some(label) = printable_key_label(vk_code, mods.shift) {
                return BrowseKeyAction::Printable { key: label };
            }
            BrowseKeyAction::PassThrough
        }
    }
}

/// Returns `true` if a keydown arriving during the ~30–50 ms browse-to-search focus transition
/// should be queued for scan-code-preserving replay instead of leaking into the old foreground app.
/// Includes printable keys, `Space`, and unchorded digits `0..9` (common Chinese IME candidate
/// selection keys right after pinyin letters).
pub fn should_queue_during_search_transition(vk_code: u32, mods: ModifierState) -> bool {
    if is_modifier_or_lock_vk(vk_code) || mods.win || mods.ctrl || mods.alt {
        return false;
    }
    vk_code == u32::from(VK_SPACE.0)
        || digit_key_label(vk_code).is_some()
        || printable_key_label(vk_code, mods.shift).is_some()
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

fn printable_key_label(vk: u32, shift: bool) -> Option<String> {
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
            let ch = if shift {
                char::from(vk as u8)
            } else {
                char::from(vk as u8 + 32)
            };
            Some(ch.to_string())
        }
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

fn current_modifier_state() -> ModifierState {
    let down =
        |vk: VIRTUAL_KEY| (unsafe { GetAsyncKeyState(i32::from(vk.0)) } as u16 & 0x8000) != 0;
    ModifierState {
        win: down(VK_LWIN) || down(VK_RWIN),
        ctrl: down(VK_CONTROL) || down(VK_LCONTROL) || down(VK_RCONTROL),
        shift: down(VK_SHIFT) || down(VK_LSHIFT) || down(VK_RSHIFT),
        alt: down(VK_MENU) || down(VK_LMENU) || down(VK_RMENU),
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

/// Replays a single key with both its `wVk` and hardware `wScan` preserved so Windows IME
/// (e.g. Microsoft Pinyin) composes it identically to a physical keypress.
pub fn send_replayed_key(key: PendingReplayKey) -> Result<(), String> {
    let scan = if key.scan != 0 {
        key.scan
    } else {
        (unsafe { MapVirtualKeyW(u32::from(key.vk), MAPVK_VK_TO_VSC) }) as u16
    };
    let shift_scan = (unsafe { MapVirtualKeyW(u32::from(VK_SHIFT.0), MAPVK_VK_TO_VSC) }) as u16;

    let mut inputs = Vec::with_capacity(4);
    if key.shift {
        inputs.push(replay_input(VK_SHIFT, shift_scan, KEYBD_EVENT_FLAGS(0)));
    }
    inputs.push(replay_input(
        VIRTUAL_KEY(key.vk),
        scan,
        KEYBD_EVENT_FLAGS(0),
    ));
    inputs.push(replay_input(VIRTUAL_KEY(key.vk), scan, KEYEVENTF_KEYUP));
    if key.shift {
        inputs.push(replay_input(VK_SHIFT, shift_scan, KEYEVENTF_KEYUP));
    }

    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(format!(
            "SendInput replayed {sent}/{} key events",
            inputs.len()
        ));
    }
    Ok(())
}

fn replay_input(vk: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: MYCLIP_SYNTHETIC_EXTRA_INFO,
            },
        },
    }
}

fn wait_for_own_foreground(timeout: Duration) -> bool {
    let own_pid = std::process::id();
    let deadline = Instant::now() + timeout;
    loop {
        let fg = unsafe { GetForegroundWindow() };
        if !fg.is_invalid() {
            let mut fg_pid = 0u32;
            unsafe { GetWindowThreadProcessId(fg, Some(&mut fg_pid)) };
            if fg_pid == own_pid {
                return true;
            }
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let remaining = deadline.saturating_duration_since(now);
        thread::sleep(Duration::from_millis(5).min(remaining));
    }
}

fn activate_own_focusable_window() {
    struct FindState {
        own_pid: u32,
        found: HWND,
    }

    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = unsafe { &mut *(lparam.0 as *mut FindState) };
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() || unsafe { IsIconic(hwnd) }.as_bool() {
            return BOOL(1);
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid != state.own_pid {
            return BOOL(1);
        }
        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        if (ex_style & (WS_EX_NOACTIVATE.0 | WS_EX_TRANSPARENT.0)) != 0 {
            return BOOL(1);
        }
        state.found = hwnd;
        BOOL(0)
    }

    let mut find = FindState {
        own_pid: std::process::id(),
        found: HWND::default(),
    };
    let _ = unsafe { EnumWindows(Some(enum_cb), LPARAM(&mut find as *mut FindState as isize)) };
    if find.found.is_invalid() {
        return;
    }

    let fg = unsafe { GetForegroundWindow() };
    let fg_tid = if !fg.is_invalid() {
        unsafe { GetWindowThreadProcessId(fg, None) }
    } else {
        0
    };
    let target_tid = unsafe { GetWindowThreadProcessId(find.found, None) };
    let attached = fg_tid != 0
        && target_tid != 0
        && fg_tid != target_tid
        && unsafe { AttachThreadInput(fg_tid, target_tid, true) }.as_bool();
    let _ = unsafe { SetForegroundWindow(find.found) };
    if attached {
        let _ = unsafe { AttachThreadInput(fg_tid, target_tid, false) };
    }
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

    // 1. Check configured system shortcut (e.g. Win+V).
    if let Ok(guard) = st.shortcut.try_lock()
        && let Some((ref label, parsed)) = *guard
        && shortcut_matches(&parsed, kb.vkCode, mods)
    {
        let prev = st.swallowed_shortcut_vk.swap(kb.vkCode, Ordering::SeqCst);
        if prev != kb.vkCode {
            if parsed.win {
                inject_win_mask_key_up();
            }
            let _ = st.shortcut_tx.send(SystemShortcutEvent {
                shortcut: label.clone(),
            });
        }
        return LRESULT(1);
    }

    // 2. Browse-mode key capture (when picker is open without focus).
    if st.capture_keys_enabled.load(Ordering::SeqCst) {
        let scan_code = if kb.scanCode != 0 {
            kb.scanCode
        } else {
            unsafe { MapVirtualKeyW(kb.vkCode, MAPVK_VK_TO_VSC) }
        };

        // If we are already transitioning into search mode, queue follow-up printable keys,
        // Space, and digits in arrival order so fast typing / IME selection isn't dropped or
        // leaked into the old foreground app during the ~30 ms focus switch.
        if st.transitioning_to_search.load(Ordering::SeqCst) {
            if should_queue_during_search_transition(kb.vkCode, mods) {
                if let Ok(mut buf) = st.pending_replay.try_lock() {
                    buf.push(PendingReplayKey {
                        vk: kb.vkCode as u16,
                        scan: scan_code as u16,
                        shift: mods.shift,
                    });
                }
                return LRESULT(1);
            }
            return unsafe { CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam) };
        }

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
                st.transitioning_to_search.store(true, Ordering::SeqCst);
                if let Ok(mut buf) = st.pending_replay.try_lock() {
                    buf.push(PendingReplayKey {
                        vk: kb.vkCode as u16,
                        scan: scan_code as u16,
                        shift: mods.shift,
                    });
                }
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
            if is_point_outside_own_process(ms.pt) {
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

fn is_point_outside_own_process(pt: POINT) -> bool {
    let own_pid = std::process::id();
    let hwnd = unsafe { WindowFromPoint(pt) };
    if !hwnd.is_invalid() {
        let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
        let target = if root.is_invalid() { hwnd } else { root };
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(target, Some(&mut pid)) };
        if pid == own_pid {
            return false;
        }
    }

    // Also check visible non-click-through window rects belonging to our process:
    // `WindowFromPoint` can miss transparent/layered DirectComposition popup windows.
    struct HitState {
        own_pid: u32,
        pt: POINT,
        inside: bool,
    }

    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = unsafe { &mut *(lparam.0 as *mut HitState) };
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() || unsafe { IsIconic(hwnd) }.as_bool() {
            return BOOL(1);
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid != state.own_pid {
            return BOOL(1);
        }
        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        if (ex_style & WS_EX_TRANSPARENT.0) != 0 {
            return BOOL(1);
        }
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok()
            && state.pt.x >= rect.left
            && state.pt.x < rect.right
            && state.pt.y >= rect.top
            && state.pt.y < rect.bottom
        {
            state.inside = true;
            return BOOL(0);
        }
        BOOL(1)
    }

    let mut hit = HitState {
        own_pid,
        pt,
        inside: false,
    };
    let _ = unsafe { EnumWindows(Some(enum_cb), LPARAM(&mut hit as *mut HitState as isize)) };
    !hit.inside
}

fn dpi_for_point(pt: POINT) -> u32 {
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
    fn queues_space_and_digits_during_search_transition() {
        let none = ModifierState::default();
        assert!(should_queue_during_search_transition(
            u32::from(VK_SPACE.0),
            none
        ));
        assert!(should_queue_during_search_transition(u32::from(b'1'), none));
        assert!(should_queue_during_search_transition(u32::from(b'A'), none));
        assert!(!should_queue_during_search_transition(
            u32::from(VK_ESCAPE.0),
            none
        ));
        assert!(!should_queue_during_search_transition(
            u32::from(b'V'),
            ModifierState { ctrl: true, ..none }
        ));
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
}
