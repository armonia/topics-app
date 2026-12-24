//! `push-guard.ts`: a `git push` that forces, deletes or mirrors rewrites what
//! others may have on the remote. The rm guard hands every command it finds in a
//! line to this rule, as the parser read it.

use super::js::{self, re};

pub const REASON_PUSH: &str = "git push che forza o cancella rami remoti"; // allow-italian: the refusal the model reads

/// git's own options that take the next word as their value.
const GIT_VALUE_OPTIONS: [&str; 8] = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"];

/// Long options in any abbreviation git accepts (`--mir` is `--mirror`), `-f` or
/// `-d` in a cluster (what follows an `o` is that option's value), a `+` or `:` refspec.
fn rewrites(word: &str) -> bool {
    word.starts_with(['+', ':']) || re!(r"^--(force|m|de|pru)").is_match(word) || re!(r"^-[^-o]*[fd]").is_match(word)
}

pub fn rewrites_remote(words: &[String]) -> bool {
    words.iter().enumerate().any(|(at, word)| {
        if !re!(r"^git(\.exe)?$").is_match(js::basename(word)) {
            return false;
        }
        let mut i = at + 1;
        while let Some(option) = words.get(i).filter(|w| w.starts_with('-')) {
            i += if GIT_VALUE_OPTIONS.contains(&option.as_str()) { 2 } else { 1 };
        }
        words.get(i).is_some_and(|w| w == "push") && words.iter().skip(i + 1).any(|w| rewrites(w))
    })
}
