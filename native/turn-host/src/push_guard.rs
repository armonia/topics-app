//! A `git push` that forces, deletes or mirrors, as `push-guard.ts` reads it.
//! The rm guard hands every command it finds in a line to this file, with its
//! words as the parser read them.

use crate::js_path::basename;

pub const REASON_PUSH: &str = "git push che forza o cancella rami remoti";

/// git's own options that take the next word as their value.
const GIT_VALUE_OPTIONS: &[&str] = &["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"];

fn rewrites(word: &str) -> bool {
    // Long options in any abbreviation git accepts: `--mir` is `--mirror`.
    if word.starts_with(['+', ':']) || ["--force", "--m", "--de", "--pru"].iter().any(|o| word.starts_with(o)) {
        return true;
    }
    // `-f` or `-d` in a cluster; what follows an `o` is that option's value.
    match word.strip_prefix('-') {
        Some(cluster) => cluster.chars().take_while(|c| !matches!(c, '-' | 'o')).any(|c| matches!(c, 'f' | 'd')),
        None => false,
    }
}

pub fn rewrites_remote(words: &[&str]) -> bool {
    words.iter().enumerate().any(|(at, word)| {
        if !matches!(basename(word), "git" | "git.exe") {
            return false;
        }
        let mut i = at + 1;
        while words.get(i).is_some_and(|w| w.starts_with('-')) {
            i += if GIT_VALUE_OPTIONS.contains(&words[i]) { 2 } else { 1 };
        }
        words.get(i) == Some(&"push") && words[i + 1..].iter().any(|w| rewrites(w))
    })
}
