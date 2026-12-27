//! Is a pty frame real activity or a cosmetic repaint? (`server/lib/pty-activity.ts`)

use std::sync::LazyLock;

use regex::Regex;

pub const INPUT_ECHO_WINDOW_MS: f64 = 150.0;
pub const RESIZE_REPAINT_WINDOW_MS: f64 = 500.0;

/// `\s` of a JavaScript regular expression, which is also what `trim` removes.
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// The characters a JavaScript `.` does not match.
pub(crate) fn is_js_newline(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `String.prototype.trim`.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// The first `n` UTF-16 units of `s`, as `slice(0, n)`; a surrogate cut in half is dropped.
pub(crate) fn utf16_prefix(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (at, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..at];
        }
    }
    s
}

static ESCAPES: LazyLock<[Regex; 3]> = LazyLock::new(|| {
    [r"\x1b\[[0-9;?]*[ -/]*[@-~]", r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", r"\x1b[@-Z\\-_]"]
        .map(|p| Regex::new(p).expect("constant pattern"))
});

/// The visible text of a raw frame: escapes and carriage returns gone, line ends trimmed.
pub fn visible_signature(data: &str) -> String {
    let mut text = data.to_string();
    for re in ESCAPES.iter() {
        text = re.replace_all(&text, "").into_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut blanks = String::new();
    for c in text.chars().filter(|c| *c != '\r') {
        match c {
            ' ' | '\t' => blanks.push(c),
            '\n' | '\u{2028}' | '\u{2029}' => {
                blanks.clear();
                out.push(c);
            }
            _ => {
                out.push_str(&blanks);
                blanks.clear();
                out.push(c);
            }
        }
    }
    js_trim(&out).to_string()
}

#[derive(Debug, Clone, PartialEq)]
pub struct FrameClassification {
    pub cosmetic: bool,
    /// What to remember as the previous signature of this session.
    pub sig: String,
}

pub fn classify_frame(prev_sig: Option<&str>, data: &str) -> FrameClassification {
    let sig = visible_signature(data);
    if sig.is_empty() {
        return FrameClassification { cosmetic: true, sig: prev_sig.unwrap_or_default().to_string() };
    }
    let cosmetic = prev_sig == Some(sig.as_str());
    FrameClassification { cosmetic, sig }
}

/// Is this frame the echo of the person's own keystroke? `None` = no input recorded.
pub fn is_input_echo(ms_since_input: Option<f64>, window_ms: f64) -> bool {
    ms_since_input.is_some_and(|ms| ms >= 0.0 && ms < window_ms)
}

/// Is this frame the repaint a resize provoked?
pub fn is_resize_repaint(ms_since_resize: Option<f64>, window_ms: f64) -> bool {
    ms_since_resize.is_some_and(|ms| ms >= 0.0 && ms < window_ms)
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ActivitySignals {
    /// First frame after a reattach: the repaint of a screen that already existed.
    pub baseline: bool,
    pub cosmetic: bool,
    pub input_echo: bool,
    pub resize_echo: bool,
}

pub fn counts_as_activity(s: ActivitySignals) -> bool {
    !s.baseline && !s.cosmetic && !s.input_echo && !s.resize_echo
}
