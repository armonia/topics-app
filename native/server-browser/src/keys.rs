//! US keyboard layout, as Playwright's `keyboard.press` and `keyboard.type` use it.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyDef {
    pub key: String,
    pub code: String,
    pub key_code: u32,
    pub location: u32,
    /// Text the key produces, empty for none.
    pub text: String,
}

fn def(key: &str, code: &str, key_code: u32, text: &str, location: u32) -> KeyDef {
    KeyDef { key: key.into(), code: code.into(), key_code, location, text: text.into() }
}

/// (code, keyCode, unshifted, shifted) of the printable keys.
const PRINTABLE: &[(&str, u32, char, char)] = &[
    ("Backquote", 192, '`', '~'),
    ("Digit1", 49, '1', '!'),
    ("Digit2", 50, '2', '@'),
    ("Digit3", 51, '3', '#'),
    ("Digit4", 52, '4', '$'),
    ("Digit5", 53, '5', '%'),
    ("Digit6", 54, '6', '^'),
    ("Digit7", 55, '7', '&'),
    ("Digit8", 56, '8', '*'),
    ("Digit9", 57, '9', '('),
    ("Digit0", 48, '0', ')'),
    ("Minus", 189, '-', '_'),
    ("Equal", 187, '=', '+'),
    ("BracketLeft", 219, '[', '{'),
    ("BracketRight", 221, ']', '}'),
    ("Backslash", 220, '\\', '|'),
    ("Semicolon", 186, ';', ':'),
    ("Quote", 222, '\'', '"'),
    ("Comma", 188, ',', '<'),
    ("Period", 190, '.', '>'),
    ("Slash", 191, '/', '?'),
];

/// (name or code, key, keyCode, text, location).
const NAMED: &[(&str, &str, u32, &str, u32)] = &[
    ("Escape", "Escape", 27, "", 0),
    ("Backspace", "Backspace", 8, "", 0),
    ("Tab", "Tab", 9, "", 0),
    ("Enter", "Enter", 13, "\r", 0),
    ("\n", "Enter", 13, "\r", 0),
    ("\r", "Enter", 13, "\r", 0),
    ("NumpadEnter", "Enter", 13, "\r", 3),
    ("CapsLock", "CapsLock", 20, "", 0),
    ("ShiftLeft", "Shift", 160, "", 1),
    ("ShiftRight", "Shift", 161, "", 2),
    ("Shift", "Shift", 160, "", 1),
    ("ControlLeft", "Control", 162, "", 1),
    ("ControlRight", "Control", 163, "", 2),
    ("Control", "Control", 162, "", 1),
    ("MetaLeft", "Meta", 91, "", 1),
    ("MetaRight", "Meta", 92, "", 2),
    ("Meta", "Meta", 91, "", 1),
    ("AltLeft", "Alt", 164, "", 1),
    ("AltRight", "Alt", 165, "", 2),
    ("Alt", "Alt", 164, "", 1),
    ("AltGraph", "AltGraph", 225, "", 0),
    ("Space", " ", 32, " ", 0),
    ("PageUp", "PageUp", 33, "", 0),
    ("PageDown", "PageDown", 34, "", 0),
    ("End", "End", 35, "", 0),
    ("Home", "Home", 36, "", 0),
    ("ArrowLeft", "ArrowLeft", 37, "", 0),
    ("ArrowUp", "ArrowUp", 38, "", 0),
    ("ArrowRight", "ArrowRight", 39, "", 0),
    ("ArrowDown", "ArrowDown", 40, "", 0),
    ("PrintScreen", "PrintScreen", 44, "", 0),
    ("Insert", "Insert", 45, "", 0),
    ("Delete", "Delete", 46, "", 0),
    ("ContextMenu", "ContextMenu", 93, "", 0),
    ("NumLock", "NumLock", 144, "", 0),
    ("ScrollLock", "ScrollLock", 145, "", 0),
    ("Pause", "Pause", 19, "", 0),
];

/// `Shift`, `Control`, `Alt`, `Meta` as the CDP modifier bit mask.
pub fn modifier_bit(key: &str) -> u32 {
    match key {
        "Alt" => 1,
        "Control" => 2,
        "Meta" => 4,
        "Shift" => 8,
        _ => 0,
    }
}

/// The definition of one key name; `shift` picks the shifted symbol.
pub fn lookup(name: &str, shift: bool) -> Option<KeyDef> {
    if let Some((id, key, kc, text, loc)) = NAMED.iter().find(|n| n.0 == name) {
        let code = match *id {
            "\n" | "\r" => "Enter",
            "Shift" => "ShiftLeft",
            "Control" => "ControlLeft",
            "Meta" => "MetaLeft",
            "Alt" => "AltLeft",
            other => other,
        };
        return Some(def(key, code, *kc, text, *loc));
    }
    if let Some(n) = name.strip_prefix('F').and_then(|d| d.parse::<u32>().ok()) {
        if (1..=12).contains(&n) && name.len() <= 3 {
            return Some(def(name, name, 111 + n, "", 0));
        }
    }
    let mut chars = name.chars();
    let single = match (chars.next(), chars.next()) {
        (Some(c), None) => Some(c),
        _ => None,
    };
    if let Some(c) = single {
        if c.is_ascii_alphabetic() {
            let upper = c.to_ascii_uppercase();
            let shown = if shift { upper } else { c }.to_string();
            return Some(def(&shown, &format!("Key{upper}"), upper as u32, &shown, 0));
        }
        if c == ' ' {
            return Some(def(" ", "Space", 32, " ", 0));
        }
        if let Some((code, kc, low, high)) = PRINTABLE.iter().find(|p| p.2 == c || p.3 == c) {
            let shown = if shift || c == *high { *high } else { *low }.to_string();
            return Some(def(&shown, code, *kc, &shown, 0));
        }
        return None;
    }
    // Physical key names: KeyA, Digit1, Minus…
    if let Some(letter) = name.strip_prefix("Key").filter(|l| l.len() == 1 && l.chars().all(|c| c.is_ascii_uppercase())) {
        let shown = if shift { letter.to_owned() } else { letter.to_ascii_lowercase() };
        return Some(def(&shown, name, u32::from(letter.as_bytes()[0]), &shown, 0));
    }
    PRINTABLE.iter().find(|p| p.0 == name).map(|(code, kc, low, high)| {
        let shown = if shift { *high } else { *low }.to_string();
        def(&shown, code, *kc, &shown, 0)
    })
}

/// `"Control+Shift+A"` split the way Playwright does: a `+` right after a `+` is a key.
pub fn split_combo(key: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    for c in key.chars() {
        if c == '+' && !current.is_empty() {
            out.push(std::mem::take(&mut current));
        } else {
            current.push(c);
        }
    }
    out.push(current);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combos_split_like_playwright() {
        assert_eq!(split_combo("Control+Shift+A"), ["Control", "Shift", "A"]);
        assert_eq!(split_combo("Shift++"), ["Shift", "+"]);
        assert_eq!(split_combo("+"), ["+"]);
    }

    #[test]
    fn printable_and_named_keys() {
        assert_eq!(lookup("a", true).map(|d| d.text), Some("A".into()));
        assert_eq!(lookup("1", true).map(|d| d.key), Some("!".into()));
        assert_eq!(lookup("Enter", false).map(|d| d.text), Some("\r".into()));
        assert_eq!(lookup("F5", false).map(|d| d.key_code), Some(116));
        assert!(lookup("è", false).is_none());
        assert!(lookup("Foo", false).is_none());
    }
}
