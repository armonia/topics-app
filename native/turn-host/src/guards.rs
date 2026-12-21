//! What the native runtime refuses to run in `bash` before anything starts:
//! the kill guard (`kill-guard.ts`), the destructive commands of `decide`
//! (`permissions.ts`) and the recursive or forced `rm` floor of the rm guard
//! (`legacyRmRefusal` in `rm-guard-allow.ts`).
//!
//! Messages are byte for byte the Bun host's: the model reads them.
//!
//! The rm check here is the FLOOR alone. The Bun host puts a shell parser in
//! front of it (`rm-guard.ts`) that proves some commands safe and lets them
//! through (a `rm -rf` inside a folder the person listed as erasable, a build
//! folder of a worktree, a variable the parser can resolve). This host has no
//! parser: a command the floor refuses and only the parser would clear is
//! refused here, which is the safe side.

use regex::Regex;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

const KILLERS: &[&str] = &["pkill", "pgrep", "killall"];
const WRAPPERS: &[&str] = &["sudo", "doas", "env", "xargs", "timeout", "nice", "nohup", "command", "exec", "time", "setsid"];

fn arg_opts(name: &str) -> &'static str {
    match name {
        "pkill" => "FGPUcgtu",
        "pgrep" => "FGPUcdgtu",
        _ => "cjtu",
    }
}

fn tokenize(segment: &str) -> Vec<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r#""((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)"#).unwrap());
    re.captures_iter(segment)
        .map(|c| c.get(1).or(c.get(2)).or(c.get(3)).map(|m| m.as_str().to_string()).unwrap_or_default())
        .collect()
}

fn base_name(w: &str) -> &str {
    w.rsplit('/').next().unwrap_or(w)
}

fn check_segment(segment: &str) -> Option<String> {
    static ASSIGN: OnceLock<Regex> = OnceLock::new();
    let assign = ASSIGN.get_or_init(|| Regex::new(r"^\w+=").unwrap());
    let words = tokenize(segment);
    let mut i = 0;
    while i < words.len()
        && (assign.is_match(&words[i])
            || WRAPPERS.contains(&base_name(&words[i]))
            || (i > 0 && words[i].starts_with('-') && WRAPPERS.contains(&words[i - 1].as_str())))
    {
        i += 1;
    }
    let name = base_name(words.get(i)?);
    if !KILLERS.contains(&name) {
        return None;
    }
    let with_arg = arg_opts(name);
    let mut pattern_seen = false;
    let mut j = i + 1;
    while j < words.len() {
        let w = &words[j];
        if w == "--" {
            pattern_seen = true;
        } else if w.starts_with('-') && w.chars().count() > 1 {
            if pattern_seen {
                return Some(format!("{name}: option {w} after the pattern"));
            }
            // A letter that takes an argument consumes the rest of the cluster, or the next word when it ends it.
            let letters: Vec<char> = w.chars().skip(1).collect();
            if let Some(k) = letters.iter().position(|c| with_arg.contains(*c)) {
                if k == letters.len() - 1 {
                    j += 1;
                }
            }
        } else {
            pattern_seen = true;
        }
        j += 1;
    }
    None
}

/// `killGuardReason`: `pkill`, `pgrep` and `killall` with options after the pattern.
pub fn kill_guard_reason(command: &str) -> Option<String> {
    let flat = command.replace("$(", ";").replace('`', ";").replace(')', ";");
    for seg in flat.split(|c| matches!(c, ';' | '&' | '|' | '\n')) {
        if let Some(hit) = check_segment(seg) {
            return Some(format!(
                "Comando bloccato ({hit}): su macOS pkill, pgrep e killall non riordinano le opzioni, quindi tutto ciò che segue il primo pattern diventa un pattern e il filtro sparisce, uccidendo processi altrui. Scrivi prima tutte le opzioni, poi il pattern: pkill -f -P 1 ... non \"pkill pattern -P 1\"."
            ));
        }
    }
    None
}

fn destructive() -> &'static [(Regex, &'static str)] {
    static D: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    D.get_or_init(|| {
        [
            (r"\bgit\s+reset\s+--hard\b", "git reset --hard"),
            (r"\bgit\s+clean\s+-[a-zA-Z]*f", "git clean -f"),
            (r"\bgit\s+push\b.*(--force\b|-f\b)", "git push forzato"),
            (r"\bgit\s+branch\s+-D\b", "cancellazione forzata di un ramo"),
            (r"\b(mkfs|dd)\s", "scrittura diretta su disco"),
            (r"\bchmod\s+-R\s+777\b", "chmod -R 777"),
            (r"\bgit\s+rm\b[^;&|\n]*\s(-[a-zA-Z]*f[a-zA-Z]*|--force)\b", "git rm forzato"),
            (r">\s*/dev/(sd|disk)", "scrittura su un device"),
        ]
        .into_iter()
        .map(|(re, what)| (Regex::new(re).unwrap(), what))
        .collect()
    })
}

const ROOT_REASON: &str = "rm sulla radice o sulla home";
const FORCED_REASON: &str = "rm ricorsivo o forzato";

/// A recursive or forced `rm` in any spelling GNU rm accepts (`hasForcedFlag`).
fn has_forced_flag(args: &[&str]) -> bool {
    static SHORT: OnceLock<Regex> = OnceLock::new();
    static LONG: OnceLock<Regex> = OnceLock::new();
    let short = SHORT.get_or_init(|| Regex::new(r"^-[a-zA-Z]*[rRf]").unwrap());
    let long = LONG.get_or_init(|| Regex::new(r"^--([a-z]+)(?:=.*)?$").unwrap());
    for raw in args {
        let a = raw.replace(['"', '\''], "");
        if a == "--" {
            return false;
        }
        if short.is_match(&a) && !a.starts_with("--") {
            return true;
        }
        if let Some(l) = long.captures(&a).and_then(|c| c.get(1)) {
            if "recursive".starts_with(l.as_str()) || "force".starts_with(l.as_str()) {
                return true;
            }
        }
    }
    false
}

fn rm_targets(args: &[&str]) -> Vec<String> {
    static REDIR: OnceLock<Regex> = OnceLock::new();
    static REDIR_ATTACHED: OnceLock<Regex> = OnceLock::new();
    static TMPVAR: OnceLock<Regex> = OnceLock::new();
    let redir = REDIR.get_or_init(|| Regex::new(r"^\d*>>?$").unwrap());
    let attached = REDIR_ATTACHED.get_or_init(|| Regex::new(r"^\d*>>?\S").unwrap());
    let tmpvar = TMPVAR.get_or_init(|| Regex::new(r#"^(["']?)\$\{?(?:TMPDIR|TMP)\}?(/|["']?$)"#).unwrap());
    let mut out = Vec::new();
    let mut after_dashes = false;
    let mut i = 0;
    while i < args.len() {
        let a = args[i];
        i += 1;
        if a.is_empty() {
            continue;
        }
        if redir.is_match(a) {
            i += 1;
            continue;
        }
        if attached.is_match(a) {
            continue;
        }
        let bare = a.replace(['"', '\''], "");
        if !after_dashes && bare == "--" {
            after_dashes = true;
            continue;
        }
        if !after_dashes && bare.starts_with('-') {
            continue;
        }
        // `$TMPDIR` is a temp folder, unless single-quoted (then it is literal).
        let fixed = match tmpvar.captures(a) {
            Some(c) if &c[1] != "'" => {
                let whole = c.get(0).unwrap();
                format!("{}/tmp{}{}", &c[1], &c[2], &a[whole.end()..])
            }
            _ => a.to_string(),
        };
        out.push(fixed);
    }
    out
}

/// `\brm\s+.*(\s|^)(\/|~|\$HOME)(\s|$)`: a bare `/`, `~` or `$HOME` among the words after an rm.
fn rm_on_root(segment: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\brm\s+.*\s(/|~|\$HOME)(\s|$)").unwrap()).is_match(segment)
}

fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// What the turn may remove beyond a temp folder written in full.
pub struct Scope<'a> {
    pub cwd: &'a Path,
    /// Absolute paths this turn wrote or edited itself: cleaning its own work is allowed.
    pub created: &'a HashSet<PathBuf>,
}

fn target_allowed(target: &str, scope: &Scope) -> bool {
    static TEMP: OnceLock<Regex> = OnceLock::new();
    let temp = TEMP.get_or_init(|| Regex::new(r"^(/tmp|/private/tmp|/var/folders|/private/var/folders)/\S+$").unwrap());
    if target.contains("..") {
        return false;
    }
    let p = Path::new(target);
    let abs = lexical(&if p.is_absolute() { p.to_path_buf() } else { scope.cwd.join(p) });
    temp.is_match(&abs.to_string_lossy()) || scope.created.contains(&abs)
}

fn segment_reason(segment: &str, scope: &Scope) -> Option<&'static str> {
    static RM: OnceLock<Regex> = OnceLock::new();
    let root = rm_on_root(segment);
    let found = RM.get_or_init(|| Regex::new(r"\brm\b").unwrap()).find(segment);
    let args: Vec<&str> = match found {
        Some(m) => segment[m.start()..].split_whitespace().skip(1).collect(),
        None => Vec::new(),
    };
    let targets: Vec<String> = rm_targets(&args).into_iter().map(|t| t.trim_matches(|c| c == '"' || c == '\'').to_string()).collect();
    // A flag with no target removes nothing (`echo rm -rf`), so only a flag beside a target counts.
    let forced = !targets.is_empty() && has_forced_flag(&args);
    if !forced && !root {
        return None;
    }
    if !targets.is_empty() && targets.iter().all(|t| target_allowed(t, scope)) {
        return None;
    }
    Some(if root { ROOT_REASON } else { FORCED_REASON })
}

/// `decide` for a `bash` call in `auto-apply`: the message the model reads, or none.
pub fn bash_refusal(command: &str, autonomy: &str, scope: &Scope) -> Option<String> {
    // Not an autonomy matter: a mistyped option order kills processes that are not ours, at every level.
    if let Some(r) = kill_guard_reason(command) {
        return Some(r);
    }
    if autonomy == "yolo" {
        return None;
    }
    let what = destructive().iter().find(|(re, _)| re.is_match(command)).map(|(_, w)| *w).or_else(|| {
        command.split(|c| matches!(c, ';' | '&' | '|' | '\n')).find_map(|seg| segment_reason(seg, scope))
    })?;
    Some(format!(
        "Comando bloccato ({what}): è un'operazione che non si annulla, e questa conversazione non è in modalità «yolo». Se serve davvero, chiedilo all'utente.{}",
        if destructive().iter().any(|(_, w)| *w == what) {
            ""
        } else {
            " rm su /tmp e sulle cartelle temporanee, con un percorso scritto per intero, è invece permesso."
        }
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refuse(cmd: &str) -> Option<String> {
        let created = HashSet::new();
        bash_refusal(cmd, "auto-apply", &Scope { cwd: Path::new("/work/p"), created: &created })
    }

    #[test]
    fn pkill_with_an_option_after_the_pattern_is_refused() {
        assert!(kill_guard_reason("pkill -f foo -P 1").unwrap().contains("option -P after the pattern"));
        assert!(kill_guard_reason("pkill -f -P 1 foo").is_none());
        assert!(kill_guard_reason("ls").is_none());
    }

    #[test]
    fn rm_outside_temp_is_refused_and_inside_it_is_not() {
        assert!(refuse("rm -rf /home/x/project").unwrap().contains("Comando bloccato (rm ricorsivo o forzato)"));
        assert!(refuse("rm -rf /tmp/topics-contract-not-there").is_none());
        assert!(refuse("rm -rf /tmp/../etc").is_some());
        assert!(refuse("rm -rf /").unwrap().contains("rm sulla radice o sulla home"));
        assert!(refuse("echo rm -rf").is_none());
        assert!(refuse("rm file.txt").is_none());
    }

    #[test]
    fn a_path_the_turn_wrote_may_be_removed() {
        let mut created = HashSet::new();
        created.insert(PathBuf::from("/work/p/out"));
        let scope = Scope { cwd: Path::new("/work/p"), created: &created };
        assert!(bash_refusal("rm -rf out", "auto-apply", &scope).is_none());
        assert!(bash_refusal("rm -rf other", "auto-apply", &scope).is_some());
    }

    #[test]
    fn destructive_git_is_refused_except_in_yolo() {
        let created = HashSet::new();
        let scope = Scope { cwd: Path::new("/w"), created: &created };
        assert!(bash_refusal("git reset --hard HEAD~1", "auto-apply", &scope).unwrap().contains("git reset --hard"));
        assert!(bash_refusal("git reset --hard", "yolo", &scope).is_none());
        assert!(bash_refusal("rm -rf /", "yolo", &scope).is_none());
    }
}
