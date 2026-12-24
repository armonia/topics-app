//! `server/services/change-undone.ts`: was a landed change taken back on main?

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;

use super::jsx;
use super::ports::Git;

const MAX_HUNKS: usize = 200;

/// `Some(true)` when the reverse of the change is already there: the whole diff
/// applies cleanly to `main_ref`. `None` when it cannot be told.
pub fn change_undone_on(git: &dyn Git, repo: &str, base: &str, tip: &str, main_ref: &str) -> Option<bool> {
    let diff = git.git(repo, &["diff", "--no-color", base, tip], &[]).ok()?;
    if diff.code != 0 || jsx::trim(&diff.stdout).is_empty() {
        return None;
    }
    let dir = super::temp_dir("change-undone-").ok()?;
    let result = (|| {
        let patch = dir.join("change.patch");
        std::fs::write(&patch, &diff.stdout).ok()?;
        let index = dir.join("index");
        let (patch, index) = (patch.to_str()?.to_string(), index.to_str()?.to_string());
        let env = [("GIT_INDEX_FILE", index.as_str())];
        if git.git(repo, &["read-tree", main_ref], &env).ok()?.code != 0 {
            return None;
        }
        let check = git.git(repo, &["apply", "--cached", "--check", &patch], &env).ok()?;
        if check.code == 0 {
            return Some(true);
        }
        let lower = check.stderr.to_lowercase();
        (!(lower.contains("without full index line") || lower.contains("binary patch"))).then_some(false)
    })();
    let _ = std::fs::remove_dir_all(&dir);
    result
}

/// The pieces of `text` that start at each line beginning with `marker`.
fn split_before<'a>(text: &'a str, marker: &str) -> Vec<&'a str> {
    let mut cuts = vec![0];
    cuts.extend(text.match_indices(marker).map(|(i, _)| i).filter(|&i| i > 0 && matches!(text.as_bytes()[i - 1], b'\n' | b'\r')));
    cuts.push(text.len());
    cuts.windows(2).map(|w| &text[w[0]..w[1]]).collect()
}

fn hunk_start(text: &str) -> Option<usize> {
    text.match_indices("@@ ").map(|(i, _)| i).find(|&i| i == 0 || matches!(text.as_bytes()[i - 1], b'\n' | b'\r'))
}

pub fn split_into_hunks(diff: &str) -> Vec<String> {
    let mut out = Vec::new();
    for file in split_before(diff, "diff --git ") {
        if !file.starts_with("diff --git ") {
            continue;
        }
        let Some(at) = hunk_start(file) else { continue };
        let header = &file[..at];
        for hunk in split_before(&file[at..], "@@ ") {
            if hunk.starts_with("@@ ") {
                out.push(format!("{header}{hunk}"));
            }
        }
    }
    out
}

fn line_counts(text: &str) -> HashMap<String, usize> {
    let mut map = HashMap::new();
    for line in text.split('\n') {
        *map.entry(line.to_string()).or_insert(0) += 1;
    }
    map
}

static NEW_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\+\+\+ b/(.*)$").expect("constant"));
static OLD_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^--- a/(.*)$").expect("constant"));
static BINARY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^Binary files ").expect("constant"));

struct FileState {
    on_main: Option<HashMap<String, usize>>,
    on_tip: HashMap<String, usize>,
}

/// Same question, one hunk at a time, limited to `paths`.
pub fn some_hunk_undone_on(git: &dyn Git, repo: &str, base: &str, tip: &str, main_ref: &str, paths: &[String]) -> Option<bool> {
    let mut args = vec!["diff", "--no-color", "--no-renames", base, tip, "--"];
    args.extend(paths.iter().map(String::as_str));
    let diff = git.git(repo, &args, &[]).ok()?;
    if diff.code != 0 || jsx::trim(&diff.stdout).is_empty() || BINARY.is_match(&diff.stdout) {
        return None;
    }
    let hunks = split_into_hunks(&diff.stdout);
    if hunks.is_empty() || hunks.len() > MAX_HUNKS {
        return None;
    }
    let show = |reference: &str, path: &str| {
        git.git(repo, &["show", &format!("{reference}:{path}")], &[]).ok().filter(|r| r.code == 0).map(|r| r.stdout)
    };
    let mut files: HashMap<String, FileState> = HashMap::new();
    for hunk in &hunks {
        let path = NEW_PATH.captures(hunk).or_else(|| OLD_PATH.captures(hunk)).map(|c| c[1].to_string()).filter(|p| !p.is_empty())?;
        let file = files.entry(path.clone()).or_insert_with(|| {
            let main = show(main_ref, &path);
            let tip_text = show(tip, &path);
            FileState { on_main: main.map(|m| line_counts(&m)), on_tip: line_counts(&tip_text.unwrap_or_default()) }
        });
        let body = &hunk[hunk_start(hunk)?..];
        let (mut removed, mut added) = (Vec::new(), Vec::new());
        for line in body.split('\n').skip(1) {
            if let Some(rest) = line.strip_prefix('-') {
                removed.push(rest);
            } else if let Some(rest) = line.strip_prefix('+') {
                added.push(rest);
            }
        }
        let Some(main) = &file.on_main else {
            if !added.is_empty() || removed.is_empty() {
                return Some(true);
            }
            continue;
        };
        let count = |map: &HashMap<String, usize>, l: &str| map.get(l).copied().unwrap_or(0);
        let real = |l: &&str| !jsx::trim(l).is_empty();
        if added.iter().filter(|l| real(l)).any(|l| count(&file.on_tip, l) > 1) || removed.iter().filter(|l| real(l)).any(|l| count(&file.on_tip, l) > 0) {
            return None;
        }
        let back = removed.iter().filter(|l| real(l)).any(|l| count(main, l) > count(&file.on_tip, l));
        let gone = added.iter().filter(|l| real(l)).any(|l| count(main, l) < count(&file.on_tip, l));
        if back || gone {
            return Some(true);
        }
    }
    Some(false)
}
