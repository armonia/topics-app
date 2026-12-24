//! `server/lib/expand-home.ts`.

use super::{js_trim, Env};

/// `os.homedir()`.
pub fn home_dir_in(env: &Env) -> String {
    env("HOME").or_else(|| env("USERPROFILE")).unwrap_or_default()
}

/// Trims, then expands a leading `~`, `~/` or `~\` to `home`.
pub fn expand_home_with(input: &str, home: &str) -> String {
    let trimmed = js_trim(input);
    if trimmed == "~" {
        home.to_owned()
    } else if trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        format!("{home}{}", &trimmed[1..])
    } else {
        trimmed.to_owned()
    }
}

pub fn expand_home(input: &str) -> String {
    expand_home_with(input, &home_dir_in(&super::process_env))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_the_tilde_forms_only() {
        assert_eq!(expand_home_with(" ~ ", "/h"), "/h");
        assert_eq!(expand_home_with("~/bin/x", "/h"), "/h/bin/x");
        assert_eq!(expand_home_with("~\\bin", "/h"), "/h\\bin");
        assert_eq!(expand_home_with("~other/x", "/h"), "~other/x");
        assert_eq!(expand_home_with("  /usr/bin/x ", "/h"), "/usr/bin/x");
    }
}
