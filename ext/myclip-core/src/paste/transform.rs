//! Paste/copy text transformation rules (whitespace trimming, tracking parameter stripping).

use std::sync::{Mutex, OnceLock};

use nsh_core::prelude::*;

use super::payload::ClipboardWritePayload;

/// Global paste and copy behavior preferences configured via `Paste.setOptions`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PasteBehaviorOptions {
    /// Whether pasting or copying a clip bumps it to the top of history.
    pub move_to_top: bool,
    /// Whether leading and trailing whitespace is trimmed from pasted/copied text.
    pub trim_whitespace: bool,
    /// Whether common URL tracking query parameters (e.g. `utm_*`, `fbclid`, `spm`) are stripped.
    pub strip_tracking_params: bool,
}

impl Default for PasteBehaviorOptions {
    fn default() -> Self {
        Self {
            move_to_top: true,
            trim_whitespace: false,
            strip_tracking_params: true,
        }
    }
}

static PASTE_BEHAVIOR: OnceLock<Mutex<PasteBehaviorOptions>> = OnceLock::new();

fn paste_behavior_lock() -> &'static Mutex<PasteBehaviorOptions> {
    PASTE_BEHAVIOR.get_or_init(|| Mutex::new(PasteBehaviorOptions::default()))
}

/// Returns a snapshot of the currently active paste/copy behavior preferences.
pub fn current_paste_behavior() -> PasteBehaviorOptions {
    paste_behavior_lock()
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

/// Updates the process-wide paste/copy behavior preferences.
pub fn set_paste_behavior(opts: PasteBehaviorOptions) {
    if let Ok(mut guard) = paste_behavior_lock().lock() {
        *guard = opts;
    }
}

const TRACKING_PARAM_NAMES: &[&str] = &[
    "fbclid",
    "gclid",
    "dclid",
    "gbraid",
    "wbraid",
    "msclkid",
    "yclid",
    "mc_cid",
    "mc_eid",
    "igshid",
    "spm",
    "vd_source",
    "share_source",
    "share_medium",
    "share_plat",
    "share_session_id",
    "share_tag",
    "si",
];

fn is_tracking_param(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.starts_with("utm_") || TRACKING_PARAM_NAMES.contains(&lower.as_str())
}

fn is_url_trailing_punct(ch: char) -> bool {
    matches!(
        ch,
        ',' | '.' | ';' | ')' | ']' | '>' | '。' | '，' | '；' | '！' | '？' | '）' | '】'
    )
}

fn strip_tracking_params_from_url(token: &str) -> Option<String> {
    let is_http =
        token.len() >= 7 && token.is_char_boundary(7) && token[..7].eq_ignore_ascii_case("http://");
    let is_https = token.len() >= 8
        && token.is_char_boundary(8)
        && token[..8].eq_ignore_ascii_case("https://");
    if !is_http && !is_https {
        return None;
    }

    let trimmed = token.trim_end_matches(is_url_trailing_punct);
    let suffix = &token[trimmed.len()..];

    let (without_frag, frag) = match trimmed.split_once('#') {
        Some((head, tail)) => (head, Some(tail)),
        None => (trimmed, None),
    };
    let (base, query) = without_frag.split_once('?')?;
    if query.is_empty() {
        return None;
    }

    let mut kept = Vec::new();
    let mut removed_any = false;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let key = pair.split_once('=').map_or(pair, |(k, _)| k);
        if is_tracking_param(key) {
            removed_any = true;
        } else {
            kept.push(pair);
        }
    }

    if !removed_any {
        return None;
    }

    let mut out = String::with_capacity(token.len());
    out.push_str(base);
    if !kept.is_empty() {
        out.push('?');
        out.push_str(&kept.join("&"));
    }
    if let Some(f) = frag {
        out.push('#');
        out.push_str(f);
    }
    out.push_str(suffix);
    Some(out)
}

/// Removes common tracking query parameters from `http://` and `https://` URLs in `text`.
pub fn strip_tracking_params_in_text(text: &str) -> String {
    if !text.contains('?') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut changed = false;
    let mut cursor = 0;

    while cursor < text.len() {
        let rest = &text[cursor..];
        let ws_len = rest
            .find(|c: char| !c.is_whitespace())
            .unwrap_or(rest.len());
        if ws_len > 0 {
            out.push_str(&rest[..ws_len]);
            cursor += ws_len;
            continue;
        }
        let tok_len = rest.find(char::is_whitespace).unwrap_or(rest.len());
        let token = &rest[..tok_len];
        if let Some(cleaned) = strip_tracking_params_from_url(token) {
            out.push_str(&cleaned);
            changed = true;
        } else {
            out.push_str(token);
        }
        cursor += tok_len;
    }

    if changed { out } else { text.to_owned() }
}

/// Applies text formatting rules (`trim_whitespace`, `strip_tracking_params`) to a payload.
/// If a rich payload's plain text is modified, drops stale HTML/RTF so the target receives the cleaned text.
pub fn apply_text_transforms(
    payload: ClipboardWritePayload,
    trim_whitespace: bool,
    strip_tracking_params: bool,
) -> ClipboardWritePayload {
    if !trim_whitespace && !strip_tracking_params {
        return payload;
    }
    match payload {
        ClipboardWritePayload::RichOrText { plain, html, rtf } => {
            let Some(original) = plain else {
                return ClipboardWritePayload::RichOrText { plain, html, rtf };
            };
            let mut next = original.clone();
            if trim_whitespace {
                next = next.trim().to_owned();
            }
            if strip_tracking_params {
                next = strip_tracking_params_in_text(&next);
            }
            if next != original {
                ClipboardWritePayload::RichOrText {
                    plain: Some(next),
                    html: None,
                    rtf: None,
                }
            } else {
                ClipboardWritePayload::RichOrText {
                    plain: Some(original),
                    html,
                    rtf,
                }
            }
        }
        other => other,
    }
}

pub(crate) fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => {
                in_tag = true;
                out.push(' ');
            }
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}
