//! What the seed of a `spawn_agent` child reads off its terminal
//! (`server/lib/subagent-seed.ts`).

use super::js;
use std::sync::OnceLock;

fn escapes() -> &'static [regex::Regex] {
    static RE: OnceLock<Vec<regex::Regex>> = OnceLock::new();
    RE.get_or_init(|| {
        [
            r"\x1b\[[0-9;?]*[ -/]*[@-~]",
            r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)",
            r"\x1b[()][0-9A-B]",
        ]
        .iter()
        .filter_map(|p| regex::Regex::new(p).ok())
        .collect()
    })
}

/// No escape sequences, box drawing or white space, lowercased.
pub fn strip_for_echo(s: &str) -> String {
    let mut out = s.to_string();
    for re in escapes() {
        out = re.replace_all(&out, "").into_owned();
    }
    out.chars()
        .filter(|c| !('\u{2500}'..='\u{259f}').contains(c) && !js::is_space(*c))
        .collect::<String>()
        .to_lowercase()
}

/// The composer already holds `prompt`: its opening is visible or the TUI folded it.
pub fn composer_holds_prompt(screen: &str, prompt: &str) -> bool {
    let seen = strip_for_echo(screen);
    let probe: Vec<u16> = strip_for_echo(prompt).encode_utf16().take(20).collect();
    let units: Vec<u16> = seen.encode_utf16().collect();
    if !probe.is_empty() && units.windows(probe.len()).any(|w| w == probe.as_slice()) {
        return true;
    }
    seen.contains("[pastedtext")
}

/// A prompt as one bracketed paste, with every ESC removed.
pub fn prompt_as_paste(prompt: &str) -> String {
    format!("\x1b[200~{}\x1b[201~", prompt.replace('\x1b', ""))
}

const TRUST_QUESTION: &str = "itrustthisfolder";
const COMPOSER_AFTER_TRUST: [&str; 2] = ["forshortcuts", "bypassing"];
const TRUST_FOOTER: &str = "entertoconfirm";

pub fn trust_dialog_showing(screen: &str) -> bool {
    let seen = strip_for_echo(screen);
    seen.rfind(TRUST_QUESTION)
        .is_some_and(|at| !COMPOSER_AFTER_TRUST.iter().any(|h| seen[at..].contains(h)))
}

/// The dialog's cursor sits on the «Yes» choice.
pub fn trust_cursor_on_yes(screen: &str) -> bool {
    let seen = strip_for_echo(screen);
    let Some(cursor) = seen.rfind('❯') else { return false };
    let after = &seen[cursor + '❯'.len_utf8()..];
    let mut bytes = after.as_bytes();
    if let [d, b'.', rest @ ..] = bytes {
        if d.is_ascii_digit() {
            bytes = rest;
        }
    }
    bytes.starts_with(b"yes")
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TrustStep {
    Wait,
    Down,
    Accept,
}

impl TrustStep {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wait => "wait",
            Self::Down => "down",
            Self::Accept => "accept",
        }
    }
}

pub fn trust_dialog_step(screen: &str) -> TrustStep {
    let seen = strip_for_echo(screen);
    if !seen.contains(TRUST_QUESTION) || !seen.contains(TRUST_FOOTER) {
        return TrustStep::Wait;
    }
    if trust_cursor_on_yes(screen) {
        TrustStep::Accept
    } else {
        TrustStep::Down
    }
}
