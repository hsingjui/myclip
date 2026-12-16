//! Global system-shortcut interception (e.g. `Win+V` on Windows), browse-mode
//! keyboard capture with scan-code-preserving IME replay, and outside-window
//! mouse press detection exported to TypeScript as `Hotkey`.

#[cfg(target_os = "windows")]
pub mod windows;

use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};

use nsh_core::{element::Local, prelude::*};
use tokio::sync::{broadcast, oneshot};

/// Parsed platform-independent representation of a system shortcut (such as `"win+v"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParsedShortcut {
    /// Whether the Win / Super / Meta modifier is required.
    pub win: bool,
    /// Whether the Control modifier is required.
    pub ctrl: bool,
    /// Whether the Shift modifier is required.
    pub shift: bool,
    /// Whether the Alt / Option modifier is required.
    pub alt: bool,
    /// Win32 virtual-key code (`VK_*`) for the primary key.
    pub vk: u32,
}

/// Parses a shortcut string like `"win+v"`, `"win+shift+v"`, or `"ctrl+alt+v"` into
/// a [`ParsedShortcut`]. Returns `None` if the string is empty or unrecognized.
pub fn parse_shortcut(input: &str) -> Option<ParsedShortcut> {
    let mut win = false;
    let mut ctrl = false;
    let mut shift = false;
    let mut alt = false;
    let mut key_vk: Option<u32> = None;

    for raw_part in input.split('+') {
        let part = raw_part.trim().to_ascii_lowercase();
        if part.is_empty() {
            continue;
        }
        match part.as_str() {
            "win" | "super" | "meta" | "cmd" | "command" => win = true,
            "ctrl" | "control" | "mod" => ctrl = true,
            "shift" => shift = true,
            "alt" | "option" => alt = true,
            other => {
                if key_vk.is_some() {
                    return None;
                }
                key_vk = parse_virtual_key(other);
                key_vk?;
            }
        }
    }

    let vk = key_vk?;
    if !win && !ctrl && !shift && !alt {
        return None;
    }

    Some(ParsedShortcut {
        win,
        ctrl,
        shift,
        alt,
        vk,
    })
}

/// Maps a normalized key token (lowercase) to its Win32 virtual-key code.
pub fn parse_virtual_key(token: &str) -> Option<u32> {
    let bytes = token.as_bytes();
    if bytes.len() == 1 {
        let b = bytes[0];
        if b.is_ascii_lowercase() {
            return Some(u32::from(b.to_ascii_uppercase()));
        }
        if b.is_ascii_digit() {
            return Some(u32::from(b));
        }
    }
    match token {
        "space" => Some(0x20),
        "enter" | "return" => Some(0x0D),
        "tab" => Some(0x09),
        "esc" | "escape" => Some(0x1B),
        "up" | "arrowup" => Some(0x26),
        "down" | "arrowdown" => Some(0x28),
        "left" | "arrowleft" => Some(0x25),
        "right" | "arrowright" => Some(0x27),
        "semicolon" | ";" => Some(0xBA),
        "comma" | "," => Some(0xBC),
        "period" | "." => Some(0xBE),
        "slash" | "/" => Some(0xBF),
        "minus" | "-" => Some(0xBD),
        "equal" | "=" => Some(0xBB),
        "f1" => Some(0x70),
        "f2" => Some(0x71),
        "f3" => Some(0x72),
        "f4" => Some(0x73),
        "f5" => Some(0x74),
        "f6" => Some(0x75),
        "f7" => Some(0x76),
        "f8" => Some(0x77),
        "f9" => Some(0x78),
        "f10" => Some(0x79),
        "f11" => Some(0x7A),
        "f12" => Some(0x7B),
        _ => None,
    }
}

/// Kind of key intercepted while the picker window is open in non-activating browse mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, PropEnum)]
pub enum CapturedKeyKind {
    /// Navigation or action key (`ArrowUp/Down/Left/Right`, `Enter`, `Escape`, `Tab`, `Space`, `0-9`, `Ctrl+C`).
    #[default]
    Navigation,
    /// First printable character key that should transition the picker into search mode
    /// and be replayed with its hardware scan code via `Hotkey.replayPendingKeys()`.
    Printable,
}

/// Key event delivered to `Hotkey.captureKeys` listeners on Windows while the picker is
/// open in non-activating browse mode.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct CapturedKeyEvent {
    /// Whether this event is a browse-mode navigation key or a first printable character.
    pub kind: CapturedKeyKind,
    /// Logical key name (e.g. `"ArrowDown"`, `"Enter"`, `"Escape"`, `"0"`, `"h"`).
    pub key: String,
    /// Win32 virtual-key code (`KBDLLHOOKSTRUCT.vkCode`).
    pub vk_code: u32,
    /// Hardware scan code (`KBDLLHOOKSTRUCT.scanCode`) preserved for IME replay.
    pub scan_code: u32,
    /// Whether Shift was held.
    pub shift: bool,
    /// Whether Ctrl was held.
    pub ctrl: bool,
    /// Whether Alt was held.
    pub alt: bool,
}

/// Event delivered when the configured system shortcut (e.g. `Win+V`) is pressed.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct SystemShortcutEvent {
    /// Normalized shortcut string that triggered this event.
    pub shortcut: String,
}

/// Event delivered when a mouse button is pressed outside MyClip's windows while the
/// picker is open in non-activating browse mode.
#[derive(Debug, Clone, Copy, PartialEq, JsObject)]
pub struct OutsidePressEvent {
    /// Horizontal press coordinate in logical screen points.
    pub x: f64,
    /// Vertical press coordinate in logical screen points.
    pub y: f64,
}

/// Native global hotkey & Windows low-level input hook module exported to TypeScript as `Hotkey`.
#[module]
pub struct Hotkey;

#[module]
impl Hotkey {
    /// Registers (or clears when `shortcut` is `None`) a Windows system-reserved shortcut
    /// such as `"win+v"` via `WH_KEYBOARD_LL`. Returns `true` if registered/cleared.
    pub fn set_system_shortcut(
        shortcut: Option<String>,
        #[args(event)] on_press: Option<Callback<SystemShortcutEvent>>,
        sys: System,
        cx: CallCx<'_>,
    ) -> Result<bool, JsError> {
        let local = sys.locals.get::<HotkeyLocals>();

        let Some(raw) = shortcut.filter(|s| !s.trim().is_empty()) else {
            local.clear_shortcut();
            #[cfg(target_os = "windows")]
            let _ = windows::set_system_shortcut(None);
            return Ok(true);
        };

        let Some(parsed) = parse_shortcut(&raw) else {
            return Ok(false);
        };

        #[cfg(target_os = "windows")]
        {
            let rx = windows::set_system_shortcut(Some((raw, parsed))).map_err(JsError::Error)?;
            local.set_shortcut_listener(on_press, rx, cx);
            Ok(true)
        }

        #[cfg(not(target_os = "windows"))]
        {
            let _ = (parsed, on_press, local, cx);
            Ok(false)
        }
    }

    /// Starts or stops intercepting browse-mode navigation keys and the first printable
    /// character while the picker window is open without focus (Windows).
    /// Pass `null` to stop capturing.
    pub fn capture_keys(
        #[args(key)] listener: Option<Callback<CapturedKeyEvent>>,
        sys: System,
        cx: CallCx<'_>,
    ) -> Result<(), JsError> {
        let local = sys.locals.get::<HotkeyLocals>();
        match listener {
            Some(cb) => {
                #[cfg(target_os = "windows")]
                {
                    let rx = windows::set_key_capture_enabled(true).map_err(JsError::Error)?;
                    local.set_key_listener(cb, rx, cx);
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = (cb, local, cx);
                }
            }
            None => {
                local.clear_key_listener();
                #[cfg(target_os = "windows")]
                let _ = windows::set_key_capture_enabled(false);
            }
        }
        Ok(())
    }

    /// Replays any printable keys queued during the browse-to-search focus transition
    /// with their original hardware scan codes (`wScan`) so Chinese IME composition works.
    pub fn replay_pending_keys() -> Result<(), JsError> {
        #[cfg(target_os = "windows")]
        {
            windows::replay_pending_keys().map_err(JsError::Error)
        }
        #[cfg(not(target_os = "windows"))]
        {
            Ok(())
        }
    }

    /// Subscribes to mouse presses occurring outside MyClip's windows while the picker is
    /// open in non-activating browse mode. Returns an unsubscribe callback.
    pub fn on_outside_press(
        #[args(event)] listener: Callback<OutsidePressEvent>,
        sys: System,
        cx: CallCx<'_>,
    ) -> Result<Stop, JsError> {
        #[cfg(target_os = "windows")]
        {
            let local = sys.locals.get::<HotkeyLocals>();
            let id = local.next_outside_id.get();
            local.next_outside_id.set(id.wrapping_add(1));
            local.outside_listeners.borrow_mut().push((id, listener));

            if !local.outside_started.replace(true) {
                let rx = windows::set_outside_press_enabled(true).map_err(JsError::Error)?;
                let (stop_tx, stop_rx) = oneshot::channel();
                *local.outside_stop_tx.borrow_mut() = Some(stop_tx);
                cx.start(deliver_outside_press(Rc::downgrade(&local), rx, stop_rx));
            }

            let weak = Rc::downgrade(&local);
            Ok(Stop::new(move || {
                if let Some(local) = weak.upgrade() {
                    local
                        .outside_listeners
                        .borrow_mut()
                        .retain(|(entry_id, _)| *entry_id != id);
                    if local.outside_listeners.borrow().is_empty() {
                        local.outside_started.set(false);
                        if let Some(tx) = local.outside_stop_tx.borrow_mut().take() {
                            let _ = tx.send(());
                        }
                        let _ = windows::set_outside_press_enabled(false);
                    }
                }
            }))
        }

        #[cfg(not(target_os = "windows"))]
        {
            let _ = (listener, sys, cx);
            Ok(Stop::new(|| {}))
        }
    }
}

#[derive(Default)]
struct HotkeyLocals {
    shortcut_listener: RefCell<Option<Callback<SystemShortcutEvent>>>,
    shortcut_stop_tx: RefCell<Option<oneshot::Sender<()>>>,

    key_listener: RefCell<Option<Callback<CapturedKeyEvent>>>,
    key_stop_tx: RefCell<Option<oneshot::Sender<()>>>,

    outside_listeners: RefCell<Vec<(u32, Callback<OutsidePressEvent>)>>,
    next_outside_id: Cell<u32>,
    outside_started: Cell<bool>,
    outside_stop_tx: RefCell<Option<oneshot::Sender<()>>>,
}

impl HotkeyLocals {
    fn clear_shortcut(&self) {
        *self.shortcut_listener.borrow_mut() = None;
        if let Some(tx) = self.shortcut_stop_tx.borrow_mut().take() {
            let _ = tx.send(());
        }
    }

    #[cfg(target_os = "windows")]
    fn set_shortcut_listener(
        self: &Rc<Self>,
        listener: Option<Callback<SystemShortcutEvent>>,
        rx: broadcast::Receiver<SystemShortcutEvent>,
        cx: CallCx<'_>,
    ) {
        self.clear_shortcut();
        if let Some(cb) = listener {
            *self.shortcut_listener.borrow_mut() = Some(cb);
            let (stop_tx, stop_rx) = oneshot::channel();
            *self.shortcut_stop_tx.borrow_mut() = Some(stop_tx);
            cx.start(deliver_shortcut(Rc::downgrade(self), rx, stop_rx));
        }
    }

    fn clear_key_listener(&self) {
        *self.key_listener.borrow_mut() = None;
        if let Some(tx) = self.key_stop_tx.borrow_mut().take() {
            let _ = tx.send(());
        }
    }

    #[cfg(target_os = "windows")]
    fn set_key_listener(
        self: &Rc<Self>,
        listener: Callback<CapturedKeyEvent>,
        rx: broadcast::Receiver<CapturedKeyEvent>,
        cx: CallCx<'_>,
    ) {
        self.clear_key_listener();
        *self.key_listener.borrow_mut() = Some(listener);
        let (stop_tx, stop_rx) = oneshot::channel();
        *self.key_stop_tx.borrow_mut() = Some(stop_tx);
        cx.start(deliver_captured_keys(Rc::downgrade(self), rx, stop_rx));
    }
}

impl Local for HotkeyLocals {
    fn close(&self) {
        self.clear_shortcut();
        self.clear_key_listener();
        self.outside_listeners.borrow_mut().clear();
        self.outside_started.set(false);
        if let Some(tx) = self.outside_stop_tx.borrow_mut().take() {
            let _ = tx.send(());
        }
        #[cfg(target_os = "windows")]
        {
            let _ = windows::set_system_shortcut(None);
            let _ = windows::set_key_capture_enabled(false);
            let _ = windows::set_outside_press_enabled(false);
        }
    }
}

#[cfg(target_os = "windows")]
async fn deliver_shortcut(
    locals: Weak<HotkeyLocals>,
    mut rx: broadcast::Receiver<SystemShortcutEvent>,
    mut stop_rx: oneshot::Receiver<()>,
) {
    loop {
        tokio::select! {
            _ = &mut stop_rx => return,
            received = rx.recv() => match received {
                Ok(event) => {
                    let Some(locals) = locals.upgrade() else { return };
                    if let Some(cb) = locals.shortcut_listener.borrow().as_ref() {
                        cb.post(event);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    }
}

#[cfg(target_os = "windows")]
async fn deliver_captured_keys(
    locals: Weak<HotkeyLocals>,
    mut rx: broadcast::Receiver<CapturedKeyEvent>,
    mut stop_rx: oneshot::Receiver<()>,
) {
    loop {
        tokio::select! {
            _ = &mut stop_rx => return,
            received = rx.recv() => match received {
                Ok(event) => {
                    let Some(locals) = locals.upgrade() else { return };
                    if let Some(cb) = locals.key_listener.borrow().as_ref() {
                        cb.post(event);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    }
}

#[cfg(target_os = "windows")]
async fn deliver_outside_press(
    locals: Weak<HotkeyLocals>,
    mut rx: broadcast::Receiver<OutsidePressEvent>,
    mut stop_rx: oneshot::Receiver<()>,
) {
    loop {
        tokio::select! {
            _ = &mut stop_rx => return,
            received = rx.recv() => match received {
                Ok(event) => {
                    let Some(locals) = locals.upgrade() else { return };
                    if locals.outside_listeners.borrow().is_empty() {
                        return;
                    }
                    for (_, cb) in &*locals.outside_listeners.borrow() {
                        cb.post(event);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_win_v_and_other_shortcuts() {
        assert_eq!(
            parse_shortcut("win+v"),
            Some(ParsedShortcut {
                win: true,
                ctrl: false,
                shift: false,
                alt: false,
                vk: u32::from(b'V'),
            })
        );
        assert_eq!(
            parse_shortcut("Win+Shift+V"),
            Some(ParsedShortcut {
                win: true,
                ctrl: false,
                shift: true,
                alt: false,
                vk: u32::from(b'V'),
            })
        );
        assert_eq!(
            parse_shortcut("ctrl+alt+space"),
            Some(ParsedShortcut {
                win: false,
                ctrl: true,
                shift: false,
                alt: true,
                vk: 0x20,
            })
        );
        // Bare key without modifiers or empty string is rejected.
        assert_eq!(parse_shortcut("v"), None);
        assert_eq!(parse_shortcut(""), None);
        assert_eq!(parse_shortcut("win+"), None);
        assert_eq!(parse_shortcut("win+unknownkey"), None);
    }
}
