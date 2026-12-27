//! `shared/command-preview.ts`: how much of a command leaves the server, for the
//! history of a chat, the strip under it and the card. The client reads it into
//! words; the server never does.

use serde_json::Value;

/// In UTF-16 units, as JavaScript counts them.
pub const COMMAND_PREVIEW_CHARS: usize = 2_048;

/// A character `String.prototype.trim` takes off.
fn is_js_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// The command among a tool's arguments, cut to what travels and with its lines.
/// A cut through a surrogate pair leaves U+FFFD.
pub fn command_preview(input: &Value) -> Option<String> {
    let command = input.get("command")?.as_str()?.trim_matches(is_js_space);
    let head: Vec<u16> = command.encode_utf16().take(COMMAND_PREVIEW_CHARS).collect();
    (!head.is_empty()).then(|| String::from_utf16_lossy(&head))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_the_lines_and_stops_at_the_threshold() {
        assert_eq!(command_preview(&json!({ "command": "\u{feff} cat <<E\n a\nE\n" })).as_deref(), Some("cat <<E\n a\nE"));
        assert_eq!(command_preview(&json!({ "command": "x".repeat(5_000) })).unwrap().len(), COMMAND_PREVIEW_CHARS);
        let split = format!("a{}", "😀".repeat(1_100));
        assert!(command_preview(&json!({ "command": split })).unwrap().ends_with('\u{fffd}'));
        for none in [json!(null), json!("ls"), json!(["ls"]), json!({ "command": " \n" }), json!({ "command": ["ls"] })] {
            assert_eq!(command_preview(&none), None);
        }
    }
}
