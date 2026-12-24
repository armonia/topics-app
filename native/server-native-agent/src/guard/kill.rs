//! Refuses `pkill`/`pgrep`/`killall` with options written after the pattern
//! (`kill-guard.ts`): on macOS everything from the first pattern on is a
//! pattern, so the filter is lost and other people's processes die.

use super::js::re;

const WRAPPERS: [&str; 11] = ["sudo", "doas", "env", "xargs", "timeout", "nice", "nohup", "command", "exec", "time", "setsid"];

/// Options that take an argument, from each tool's getopt string.
fn arg_options(name: &str) -> Option<&'static str> {
    match name {
        "pkill" => Some("FGPUcgtu"),
        "pgrep" => Some("FGPUcdgtu"),
        "killall" => Some("cjtu"),
        _ => None,
    }
}

fn last_part(word: &str) -> &str {
    word.rsplit('/').next().unwrap_or("")
}

fn tokenize(segment: &str) -> Vec<&str> {
    re!(r#""((?:[^"\\]|\\%.)*)"|'([^']*)'|([^%s]+)"#)
        .captures_iter(segment)
        .map(|c| c.get(1).or_else(|| c.get(2)).or_else(|| c.get(3)).map_or("", |m| m.as_str()))
        .collect()
}

/// Why `segment` must be refused, or `None`.
fn check(segment: &str) -> Option<String> {
    let words = tokenize(segment);
    let word = |i: usize| words.get(i).copied().unwrap_or("");
    let wrapper = |w: &str| WRAPPERS.contains(&last_part(w));
    let mut i = 0;
    while i < words.len() && (re!(r"^[A-Za-z0-9_]+=").is_match(word(i)) || wrapper(word(i)) || (i > 0 && word(i).starts_with('-') && WRAPPERS.contains(&word(i - 1)))) {
        i += 1;
    }
    let name = last_part(word(i));
    let with_arg = arg_options(name)?;
    let mut pattern_seen = false;
    let mut j = i + 1;
    while j < words.len() {
        let w = word(j);
        if w == "--" {
            pattern_seen = true;
        } else if w.starts_with('-') && w.encode_utf16().count() > 1 {
            if pattern_seen {
                return Some(format!("{name}: option {w} after the pattern"));
            }
            // A letter that takes an argument eats the rest of the cluster, or the next word when it ends it.
            let letters = w.get(1..).unwrap_or("");
            let k = letters.chars().position(|c| with_arg.contains(c));
            if k.map_or(-1, |k| k as i64) == letters.encode_utf16().count() as i64 - 1 {
                j += 1;
            }
        } else {
            pattern_seen = true;
        }
        j += 1;
    }
    None
}

pub fn kill_guard_reason(command: &str) -> Option<String> {
    // `$(…)` and backticks run too: their bodies become segments of their own.
    let flat = re!(r"\$\(|`|\)").replace_all(command, ";");
    for segment in re!(r"[;&|\n]+").split(&flat) {
        if let Some(hit) = check(segment) {
            return Some(format!(
                // allow-italian: the refusal the model reads, byte for byte the Bun one.
                "Comando bloccato ({hit}): su macOS pkill, pgrep e killall non riordinano le opzioni, \
quindi tutto ciò che segue il primo pattern diventa un pattern e il filtro sparisce, \
uccidendo processi altrui. Scrivi prima tutte le opzioni, poi il pattern: pkill -f -P 1 ... non \"pkill pattern -P 1\"."
            ));
        }
    }
    None
}
