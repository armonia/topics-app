//! The few JavaScript behaviours the turn engine depends on.

use serde_json::{Map, Value};

/// `text.length`: UTF-16 units.
pub fn len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// `text.slice(-n)` for `n` units (a split surrogate pair is dropped whole).
pub fn tail(text: &str, units: usize) -> &str {
    let mut used = 0;
    let mut start = text.len();
    for (i, c) in text.char_indices().rev() {
        used += c.len_utf16();
        if used > units {
            break;
        }
        start = i;
    }
    &text[start..]
}

/// `text.slice(0, n)` for `n` units.
pub fn head(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (i, c) in text.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &text[..i];
        }
    }
    text
}

fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(space)
}

/// `.replace(/^⚠️\s*/, "")`.
pub fn without_warning_sign(text: &str) -> &str {
    text.strip_prefix("⚠️").map_or(text, |rest| rest.trim_start_matches(space))
}

pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// An object from pairs; a `Null` value is a key Bun leaves `undefined`.
pub fn object<const N: usize>(pairs: [(&str, Value); N]) -> Value {
    Value::Object(pairs.into_iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.to_string(), v)).collect::<Map<_, _>>())
}

/// `{ ...target, ...patch }`, where a `Null` in the patch is `undefined`.
pub fn spread(target: &mut Value, patch: &Value) {
    let (Some(target), Some(patch)) = (target.as_object_mut(), patch.as_object()) else { return };
    for (key, value) in patch {
        if value.is_null() {
            target.shift_remove(key);
        } else {
            target.insert(key.clone(), value.clone());
        }
    }
}

/// `/sub.?agent|subagent|lanciato|spawned|sessions_spawn/i`.
pub fn mentions_sub_agent(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if ["lanciato", "spawned", "sessions_spawn"].iter().any(|word| lower.contains(word)) {
        return true;
    }
    lower.match_indices("sub").any(|(at, _)| {
        let rest = &lower[at + 3..];
        let mut after = rest.chars();
        rest.starts_with("agent")
            || after.next().is_some_and(|c| !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') && after.as_str().starts_with("agent"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lengths_and_slices_count_utf16_units() {
        assert_eq!(len("a😀"), 3);
        assert_eq!(tail("ab😀cd", 4), "😀cd");
        assert_eq!(tail("ab😀cd", 3), "cd");
        assert_eq!(head("a😀b", 2), "a");
        assert_eq!(without_warning_sign("⚠️  x"), "x");
    }

    #[test]
    fn a_null_in_a_patch_removes_the_key() {
        let mut call = json!({ "error": "e", "id": "1" });
        spread(&mut call, &json!({ "error": null, "status": "success" }));
        assert_eq!(call, json!({ "id": "1", "status": "success" }));
        assert!(mentions_sub_agent("a Sub-Agent") && mentions_sub_agent("subagent") && !mentions_sub_agent("sub  agent"));
    }
}
