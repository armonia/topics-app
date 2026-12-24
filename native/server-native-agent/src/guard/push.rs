//! `push-guard.ts`: a `git push` that forces, deletes or mirrors rewrites what
//! others may have on the remote, and nothing brings it back. The rm guard hands
//! every command it finds in a line to this file, as the parser read it.

use super::js;

pub const REASON_PUSH: &str = "git push che forza o cancella rami remoti"; // allow-italian: the refusal the model reads

/// git's own options that take the next word as their value.
const GIT_VALUE_OPTIONS: [&str; 8] = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"];

/// Whether this argument of `git push` rewrites the remote.
fn rewrites(word: &str) -> bool {
    // Long options in any abbreviation git accepts: `--mir` is `--mirror`.
    if word.starts_with(['+', ':']) || ["--force", "--m", "--de", "--pru"].iter().any(|o| word.starts_with(o)) {
        return true;
    }
    // `-f` or `-d` in a cluster; what follows an `o` is that option's value.
    word.strip_prefix('-').is_some_and(|cluster| cluster.chars().take_while(|c| !matches!(c, '-' | 'o')).any(|c| matches!(c, 'f' | 'd')))
}

pub fn rewrites_remote(words: &[String]) -> bool {
    words.iter().enumerate().any(|(at, word)| {
        if !matches!(js::basename(word), "git" | "git.exe") {
            return false;
        }
        let mut i = at + 1;
        while let Some(option) = words.get(i).filter(|w| w.starts_with('-')) {
            i += if GIT_VALUE_OPTIONS.contains(&option.as_str()) { 2 } else { 1 };
        }
        words.get(i).is_some_and(|w| w == "push") && words.iter().skip(i + 1).any(|w| rewrites(w))
    })
}
