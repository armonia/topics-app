//! Rule texts that belong to an instance, loaded from the user layer.
//!
//! Each text is a file `<rules dir>/<key>.md`. The built-in default (generic, no names) is used when the file is
//! missing or empty. The rules dir is `CHANNELS_RULES_DIR` (legacy `JARVIS_RULES_DIR`), else `<data home>/rules`.
//! Texts are read once per process and kept: a change takes effect at the next restart.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

/// Where the instance rule files live.
pub fn rules_dir() -> PathBuf {
    // unit tests never read the live instance files
    if cfg!(test) && crate::envvar::var("JARVIS_RULES_DIR").is_err() {
        return std::env::temp_dir().join("no-rules-dir");
    }
    crate::envvar::var("JARVIS_RULES_DIR").map(PathBuf::from).unwrap_or_else(|_| crate::home_dir().join("rules"))
}

static OWNER_NAME: OnceLock<String> = OnceLock::new();

/// Set once at startup from the config: how the owner is called in the protocol marker (`PER <NAME>:`).
pub fn set_owner_name(name: &str) {
    let _ = OWNER_NAME.set(name.trim().to_string());
}

/// The configured owner name, or None when the instance did not set one.
pub fn owner_name() -> Option<&'static str> {
    OWNER_NAME.get().map(String::as_str).filter(|n| !n.is_empty())
}

/// The line prefix an agent uses to leave a request for the owner: `PER <NAME>:`, generic when no name is set.
pub fn owner_tag() -> String {
    format!("PER {}:", owner_name().unwrap_or("il proprietario").to_uppercase())
}

/// The text for `key`: the instance file when present and not blank, else `default`.
pub fn rule(key: &'static str, default: &'static str) -> &'static str {
    static CACHE: OnceLock<Mutex<HashMap<&'static str, &'static str>>> = OnceLock::new();
    let mut cache = CACHE.get_or_init(Default::default).lock().unwrap();
    if let Some(t) = cache.get(key) {
        return t;
    }
    let text = match std::fs::read_to_string(rules_dir().join(format!("{key}.md"))) {
        Ok(s) if !s.trim().is_empty() => Box::leak(s.trim_end_matches('\n').to_string().into_boxed_str()),
        _ => default,
    };
    // the default texts name the marker with a placeholder, so it follows the configured owner
    let text: &'static str = if text.contains("{owner_tag}") { Box::leak(text.replace("{owner_tag}", &owner_tag()).into_boxed_str()) } else { text };
    cache.insert(key, text);
    text
}

/// Core memory blocks as `(name, char cap)`: file `core-blocks.md`, one `name:cap` per line, else the default.
pub fn core_blocks() -> &'static [(String, usize)] {
    static BLOCKS: OnceLock<Vec<(String, usize)>> = OnceLock::new();
    BLOCKS.get_or_init(|| {
        parse_core_blocks(&std::fs::read_to_string(rules_dir().join("core-blocks.md")).unwrap_or_default())
    })
}

fn parse_core_blocks(file: &str) -> Vec<(String, usize)> {
    let parsed: Vec<(String, usize)> = file
        .lines()
        .filter_map(|l| {
            let (name, cap) = l.trim().split_once(':')?;
            Some((name.trim().to_string(), cap.trim().parse().ok()?))
        })
        .collect();
    if parsed.is_empty() {
        vec![("owner".into(), 1200), ("projects".into(), 1800), ("rules".into(), 1800)]
    } else {
        parsed
    }
}

/// Path of the tools guide appended to the owner's turns: `tools-guide.md` in the rules dir, if it exists.
pub fn tools_guide() -> PathBuf {
    rules_dir().join("tools-guide.md")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One test touches the env, so the cache and the rules dir are set once.
    #[test]
    fn instance_file_wins_and_default_covers_the_rest() {
        let dir = std::env::temp_dir().join(format!("rules-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("probe-a.md"), "from file\n").unwrap();
        std::fs::write(dir.join("probe-blank.md"), "  \n").unwrap();
        // SAFETY: the name is read only by this module and only by this test.
        unsafe { std::env::set_var("CHANNELS_RULES_DIR", &dir) };
        assert_eq!(rule("probe-a", "default"), "from file");
        assert_eq!(rule("probe-blank", "default"), "default");
        assert_eq!(rule("probe-missing", "default"), "default");
        assert_eq!(parse_core_blocks("me:50\nbad line\nwork: 70\n"), [("me".to_string(), 50), ("work".to_string(), 70)]);
        assert_eq!(parse_core_blocks("")[0], ("owner".to_string(), 1200));
        assert_eq!(tools_guide(), dir.join("tools-guide.md"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
