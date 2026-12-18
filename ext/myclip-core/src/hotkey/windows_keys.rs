//! Pure Windows virtual-key and modifier classification for low-level keyboard hooks.

use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetKeyState, VIRTUAL_KEY, VK_ADD, VK_BACK, VK_CAPITAL, VK_CONTROL,
    VK_DECIMAL, VK_DELETE, VK_DIVIDE, VK_DOWN, VK_END, VK_ESCAPE, VK_HOME, VK_LCONTROL, VK_LEFT,
    VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU, VK_MULTIPLY, VK_NUMLOCK, VK_RCONTROL, VK_RETURN,
    VK_RIGHT, VK_RMENU, VK_RSHIFT, VK_RWIN, VK_SCROLL, VK_SHIFT, VK_SPACE, VK_SUBTRACT, VK_TAB,
    VK_UP,
};

use super::ParsedShortcut;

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

pub(crate) fn is_modifier_or_lock_vk(vk: u32) -> bool {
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

pub(crate) fn recordable_vk_to_key(vk: u32) -> Option<String> {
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

pub(crate) fn current_modifier_state() -> ModifierState {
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
}
