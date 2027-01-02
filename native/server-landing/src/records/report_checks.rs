//! Four mechanical checks on a delivery report (`server/services/deliveryReportChecks.ts`).
//! They answer one question only: does the evidence the report cites exist.
//!
//! The patterns are JavaScript ones: `\b`, `\w`, `\d` are ASCII, `\s` is the
//! Unicode set of JavaScript, `/i` folds ASCII letters only (all the literals
//! are ASCII), and every `slice`/`{0,80}` counts UTF-16 units.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use topics_server_core::js;

/// The body of a character class equal to `\s` in JavaScript.
pub(crate) const JS_SPACE: &str =
    r"\t\n\x0B\x0C\r \u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";

pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// Compiles a static pattern, `{S}` standing for the JavaScript spaces.
pub(crate) fn pattern(source: &str) -> Regex {
    Regex::new(&source.replace("{S}", JS_SPACE)).expect("static pattern")
}

/// A claim in the report that can be looked up.
#[derive(Clone, Debug, PartialEq)]
pub enum Claim {
    Sha(String),
    Migration(String),
    File { path: String, line: Option<f64> },
    Symbol(String),
    Card(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Finding {
    /// Stable key, so a caller can act on the kind rather than the prose.
    pub code: &'static str,
    pub detail: String,
}

/// What `check_report` asks git about one report.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GitQuestions {
    pub shas: Vec<String>,
    pub cites_files: bool,
    pub symbols: Vec<String>,
}

/// What the board knows about the delivering card and its blockers. Ids are
/// lowercase with hyphens stripped.
#[derive(Clone, Debug, Default)]
pub struct BoardLinks {
    pub self_id: String,
    /// Task id and the id it is blocked by, in insertion order: the first prefix match wins.
    pub blocked_by: Vec<(String, Option<String>)>,
}

/// A commit held only by another repository, off its default branch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OffMain {
    pub repo: String,
    pub branches: Vec<String>,
    /// No branch of it is on origin and none has a pull request.
    pub unpublished: bool,
}

/// Everything the checks need from the repository, injected so they stay pure.
/// The methods with a body are optional in Bun: absent means "no accusation".
pub trait RepoProbe {
    /// `git cat-file -e <sha>^{commit}`.
    fn sha_exists(&self, sha: &str) -> bool;
    /// Repositories searched before a missing sha is reported.
    fn sha_search_locations(&self, _sha: &str) -> Vec<String> {
        Vec::new()
    }
    /// Required repositories that could not be searched for this sha.
    fn sha_search_unverifiable_locations(&self, _sha: &str) -> Vec<String> {
        Vec::new()
    }
    fn sha_off_main(&self, _sha: &str) -> Option<OffMain> {
        None
    }
    /// File names under `runtime/db/migrations`.
    fn migrations(&self) -> Vec<String>;
    /// Does any tracked file match this citation, by suffix?
    fn file_matches(&self, citation: &str) -> bool;
    fn read_migration(&self, name: &str) -> String;
    /// One line, 1-based; `None` when the file or the line is absent.
    fn read_line(&self, path: &str, line: u64) -> Option<String>;
    /// `git log --all -S<name>` found at least one commit.
    fn symbol_in_history(&self, name: &str) -> bool;
}

const EXTENSIONS: [&str; 14] = [
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".sql", ".json", ".md", ".sh", ".rs", ".css", ".html", ".yml", ".yaml",
];

/// Words that show up in backticks and are not symbols the author claims to have written.
const NOT_SYMBOLS: [&str; 18] = [
    "git", "bun", "npm", "node", "cargo", "tsc", "main", "HEAD", "review", "done",
    "backlog", "todo", "in_progress", "approve", "reject", "true", "false", "null",
];

struct Patterns {
    commit: Regex,
    plus: Regex,
    commit_id: Regex,
    bare: Regex,
    digest: Regex,
    label: Regex,
    card: Regex,
    migration: Regex,
    file: Regex,
    extension_list: Regex,
    symbol: Regex,
    blocked: Regex,
    branch: Regex,
}

static PATTERNS: LazyLock<Patterns> = LazyLock::new(|| Patterns {
    commit: pattern(
        r"(?-u:\b)(?i-u:commit|sha)(?i-u:s)?[{S}]+`?([0-9A-Fa-f]{7,40}(?:[{S}]*\+[{S}]*[0-9A-Fa-f]{7,40})*)`?",
    ),
    plus: pattern(r"[{S}]*\+[{S}]*"),
    commit_id: pattern(r"(?-u:\b)(?i-u:commit)[{S}]+(?i-u:id)[{S}]*[:=#]?[{S}]*`?([0-9A-Fa-f]{7,40})`?"),
    // Bare shas, with no "commit" in front: not after `#` or `0x`.
    bare: pattern(r"(^|[^#0-9A-Za-z_]|0[^xX])(?-u:\b)([0-9A-Fa-f]{7,40})(?-u:\b)"),
    digest: pattern(r"(?i-u:md5|sha256|digest|hash)"),
    label: pattern(
        r"(?:(?-u:\b)(?i-u:run|cron|id|card|task|replay|case|caso|turno)[{S}]*(?:[:=#][{S}]*)?|(?-u:\b)(?i-u:caso)[{S}]+(?i-u:vero)[{S}]*)$",
    ),
    card: pattern(r#"(?-u:\b)(?i-u:card|task)[{S}]+[`«"']?([0-9A-Fa-f]{8})(?-u:\b)"#),
    // The `(?!\d)` of each number is checked by hand.
    migration: pattern(
        r"(?-u:\b)(?i-u:migrat(?:ion|ions|ione|ioni))(?-u:\b)(?:[{S}]+(?i-u:numero|number|rinumerata|renumbered|a|to|at)){0,2}[{S}]*[`*]{0,2}([0-9]{3})(?:[{S}]*(?:->|→|-->)[{S}]*([0-9]{3}))?",
    ),
    file: pattern(r"`?(?-u:\b)([0-9A-Za-z_./\-]+\.[a-z]{2,4})(?::([0-9]+))?(?-u:\b)`?"),
    extension_list: pattern(
        r"^(?i-u:(?:\.(?:test|spec|d))?\.[a-z0-9]+(?:/(?:\.(?:test|spec|d))?\.[a-z0-9]+)*)$",
    ),
    symbol: pattern(r"`([A-Za-z_][0-9A-Za-z_]{2,})`"),
    blocked: pattern(
        r"(?i-u:bloccat[ao])[{S}]+(?i-u:su|da)[{S}]+(?i-u:questa|quest')|(?i-u:blocked)[{S}]+(?i-u:on|by)[{S}]+(?i-u:this)",
    ),
    // «branch» and its name, a few words later: in backticks, or told by its slash.
    branch: pattern(
        r"(?-u:\b)(?i-u:ram[oi]|branch(?:es)?)(?-u:\b)[^\n`/]{0,24}?(?:`([0-9A-Za-z][0-9A-Za-z_./\-]*)`|[{S}*:]([0-9A-Za-z][0-9A-Za-z_.\-]*/[0-9A-Za-z_./\-]*[0-9A-Za-z_]))",
    ),
});

struct Claims {
    list: Vec<Claim>,
    /// What `JSON.stringify(claim)` tells apart: kind, value, line.
    seen: HashSet<(u8, String, Option<String>)>,
}

impl Claims {
    fn push(&mut self, claim: Claim) {
        let key = match &claim {
            Claim::Sha(v) => (0, v.clone(), None),
            Claim::Migration(v) => (1, v.clone(), None),
            Claim::File { path, line } => (2, path.clone(), line.map(js::number)),
            Claim::Symbol(v) => (3, v.clone(), None),
            Claim::Card(v) => (4, v.clone(), None),
        };
        if self.seen.insert(key) {
            self.list.push(claim);
        }
    }
}

/// The last `units` UTF-16 units of `text[..end]`; a split surrogate is left out.
fn window(text: &str, end: usize, units: usize) -> &str {
    let head = &text[..end];
    let (mut used, mut from) = (0, end);
    for (i, c) in head.char_indices().rev() {
        used += c.len_utf16();
        if used > units {
            break;
        }
        from = i;
    }
    &head[from..]
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// What the path pattern leaves behind in front of a match: `~/`, the `/` of
/// an absolute path, or the dot of `.github/`. Not the `//` of a URL.
fn path_prefix(before: &str) -> &'static str {
    let bytes = before.as_bytes();
    let preceding = |len: usize| bytes.len().checked_sub(len + 1).map(|i| bytes[i]);
    let blocks_slash = |b: u8| is_word(b) || matches!(b, b'.' | b':' | b'/' | b'~' | b'-');
    if before.ends_with("~/.") {
        "~/."
    } else if before.ends_with("~/") {
        "~/"
    } else if before.ends_with("/.") && !preceding(2).is_some_and(blocks_slash) {
        "/."
    } else if before.ends_with('/') && !preceding(1).is_some_and(blocks_slash) {
        "/"
    } else if before.ends_with('.') && !preceding(1).is_some_and(|b| is_word(b) || matches!(b, b'.' | b'/')) {
        "."
    } else {
        ""
    }
}

fn is_sha_shaped(value: &str) -> bool {
    (7..=40).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_hexdigit())
        && value.bytes().any(|b| b.is_ascii_digit())
        && value.bytes().any(|b| b.is_ascii_alphabetic())
}

/// Every checkable claim of a free-form report, deliberately permissive: a
/// missed citation costs a check, a hallucinated one a false accusation.
pub fn extract_claims(report: &str, known_ids: Option<&HashSet<String>>) -> Vec<Claim> {
    let p = &*PATTERNS;
    let mut out = Claims { list: Vec::new(), seen: HashSet::new() };

    // "commit <sha>", "sha <sha>", and chains like "60a4f445+cffc7a13".
    for m in p.commit.captures_iter(report) {
        for sha in p.plus.split(&m[1]) {
            out.push(Claim::Sha(sha.to_ascii_lowercase()));
        }
    }
    // "commit id" is a commit label, not a run or task identifier.
    for m in p.commit_id.captures_iter(report) {
        out.push(Claim::Sha(m[1].to_ascii_lowercase()));
    }

    for m in p.bare.captures_iter(report) {
        let Some(found) = m.get(2) else { continue };
        let v = found.as_str().to_ascii_lowercase();
        if !is_sha_shaped(&v) {
            continue;
        }
        let (start, end) = (found.start(), found.end());
        // A dash on either side: one group of a dashed identifier, not a commit.
        if report[..start].ends_with('-') || report[end..].starts_with('-') {
            continue;
        }
        // A digest looks like a short sha; only its label tells them apart.
        if p.digest.is_match(window(report, start, 12)) {
            continue;
        }
        if p.label.is_match(window(report, start, 40).trim_end_matches(is_js_space)) {
            continue;
        }
        // A board id is a UUID whose first groups read as a short sha.
        if known_ids.is_some_and(|ids| ids.iter().any(|id| id.contains(&v))) {
            continue;
        }
        out.push(Claim::Sha(v));
    }

    // "card 1dc32cf3": a deferral to a card claims that the card exists.
    for m in p.card.captures_iter(report) {
        out.push(Claim::Card(m[1].to_ascii_lowercase()));
    }

    // The number has to be the word's own, and a timestamp is not a number.
    let digit_at = |i: usize| report.as_bytes().get(i).is_some_and(u8::is_ascii_digit);
    let mut from = 0;
    while let Some(m) = p.migration.captures_at(report, from) {
        let (Some(all), Some(first)) = (m.get(0), m.get(1)) else { break };
        if digit_at(first.end()) {
            // The match starts at an ASCII "m": one byte further is a boundary.
            from = all.start() + 1;
            continue;
        }
        out.push(Claim::Migration(first.as_str().to_string()));
        from = first.end();
        if let Some(second) = m.get(2) {
            if !digit_at(second.end()) {
                out.push(Claim::Migration(second.as_str().to_string()));
                from = second.end();
            }
        }
    }

    // `path/file.ts:123` and `path/file.ts`, backticked or bare.
    for m in p.file.captures_iter(report) {
        let Some(name) = m.get(1) else { continue };
        if !EXTENSIONS.iter().any(|e| name.as_str().ends_with(e)) {
            continue;
        }
        let path = format!("{}{}", path_prefix(&report[..name.start()]), name.as_str());
        if p.extension_list.is_match(&path) {
            continue;
        }
        let line = m.get(2).map(|digits| digits.as_str().parse::<f64>().unwrap_or(f64::INFINITY));
        out.push(Claim::File { path, line });
    }

    // Backticked identifiers: what the report claims to have written.
    for m in p.symbol.captures_iter(report) {
        let n = &m[1];
        // A backticked sha is not a symbol: it is already read as a commit.
        if NOT_SYMBOLS.contains(&n) || is_sha_shaped(n) {
            continue;
        }
        out.push(Claim::Symbol(n.to_string()));
    }
    out.list
}

fn symbols_of(claims: &[Claim]) -> Vec<String> {
    claims.iter().filter_map(|c| if let Claim::Symbol(name) = c { Some(name.clone()) } else { None }).collect()
}

/// The symbols a report declares: the ones `symbol_in_history` is asked about.
pub fn declared_symbols(report: &str, known_ids: Option<&HashSet<String>>) -> Vec<String> {
    symbols_of(&extract_claims(report, known_ids))
}

/// The cited shas, whether a file is cited, and the declared symbols in order.
pub fn git_questions(report: &str, known_ids: Option<&HashSet<String>>) -> GitQuestions {
    let claims = extract_claims(report, known_ids);
    GitQuestions {
        shas: claims.iter().filter_map(|c| if let Claim::Sha(v) = c { Some(v.clone()) } else { None }).collect(),
        cites_files: claims.iter().any(|c| matches!(c, Claim::File { .. })),
        symbols: symbols_of(&claims),
    }
}

/// The branches a report names. Only a branch that exists somewhere is judged, so a
/// word read by mistake accuses nobody.
pub fn cited_branches(report: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for m in PATTERNS.branch.captures_iter(report) {
        let Some(name) = m.get(1).or_else(|| m.get(2)).map(|name| name.as_str().to_string()) else { continue };
        if !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

/// The card ids of "card X ... blocked on this" sentences the board denies.
fn unblocked_cards(report: &str, board: &BoardLinks) -> Vec<String> {
    let p = &*PATTERNS;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(m) = p.card.captures_at(report, from) {
        let (Some(head), Some(id)) = (m.get(0), m.get(1)) else { break };
        // `([^.\n]{0,80})`, in UTF-16 units. The next search starts after it,
        // as `matchAll` does: a card named inside this tail is not read again.
        let mut end = head.end();
        let mut used = 0;
        for c in report[head.end()..].chars() {
            used += c.len_utf16();
            if c == '.' || c == '\n' || used > 80 {
                break;
            }
            end += c.len_utf8();
        }
        from = end;
        let id = id.as_str().to_ascii_lowercase();
        if seen.contains(&id) || !p.blocked.is_match(&report[head.end()..end]) {
            continue;
        }
        seen.insert(id.clone());
        // As a JavaScript `Map`: position of the first key, value of the last write.
        let row = board.blocked_by.iter().find(|(task, _)| task.starts_with(&id)).and_then(|(key, _)| {
            board.blocked_by.iter().rev().find(|(task, _)| task == key)
        });
        // A missing card is already reported as card-missing.
        if row.is_some_and(|(_, by)| by.as_deref() != Some(board.self_id.as_str())) {
            out.push(id);
        }
    }
    out
}

fn first_four(symbols: &[String]) -> String {
    symbols.iter().take(4).map(String::as_str).collect::<Vec<_>>().join(", ")
}

fn finding(code: &'static str, detail: String) -> Finding {
    Finding { code, detail }
}

/// An empty result means every claim checked out; it does not mean the work is good.
pub fn check_report(
    report: &str,
    probe: &dyn RepoProbe,
    known_ids: Option<&HashSet<String>>,
    board: Option<&BoardLinks>,
) -> Vec<Finding> {
    let claims = extract_claims(report, known_ids);
    let symbols = symbols_of(&claims);
    let mut findings = Vec::new();

    // 1. Every cited sha must resolve.
    for claim in &claims {
        let Claim::Sha(sha) = claim else { continue };
        let unverifiable = probe.sha_search_unverifiable_locations(sha);
        if !unverifiable.is_empty() {
            let list = unverifiable.join(", ");
            let detail = format!("il commit {sha} non e' verificabile nei repo citati: {list}"); // allow-italian: copied from the Bun finding
            findings.push(finding("sha-unverifiable", detail));
            continue;
        }
        if probe.sha_exists(sha) {
            // It exists, but in another repo and only on a branch: closing the card never brings it to main.
            if let Some(off) = probe.sha_off_main(sha) {
                let place = if off.branches.is_empty() {
                    "fuori da ogni ramo".to_string() // allow-italian: copied from the Bun finding
                } else {
                    format!("sul ramo {}", off.branches.join(", ")) // allow-italian: copied from the Bun finding
                };
                let repo = off.repo;
                if off.unpublished {
                    let detail = format!("il commit {sha} sta solo {place} di {repo}, che non e' su origin e non ha una PR: pubblica il ramo e apri la PR"); // allow-italian: copied from the Bun finding
                    findings.push(finding("sha-unpublished", detail));
                } else {
                    let detail = format!("il commit {sha} sta solo {place} di {repo}: chiudere la card non lo porta su main"); // allow-italian: copied from the Bun finding
                    findings.push(finding("sha-off-main", detail));
                }
            }
            continue;
        }
        let locations = probe.sha_search_locations(sha);
        let place = if locations.is_empty() {
            " in nessun ref".to_string() // allow-italian: copied from the Bun finding
        } else {
            format!(" nei repo cercati: {}", locations.join(", ")) // allow-italian: copied from the Bun finding
        };
        let detail = format!("il commit {sha} non esiste{place}"); // allow-italian: copied from the Bun finding
        findings.push(finding("sha-missing", detail));
    }

    // 1b. Every cited card must exist on the board. Without its ids nothing is accused.
    if let Some(ids) = known_ids.filter(|ids| !ids.is_empty()) {
        for claim in &claims {
            let Claim::Card(card) = claim else { continue };
            if !ids.iter().any(|id| id.starts_with(card.as_str())) {
                let detail = format!("la card {card} citata non esiste sulla board"); // allow-italian: copied from the Bun finding
                findings.push(finding("card-missing", detail));
            }
        }
    }

    // 1c. "card X blocked on this one" must be true on the board.
    if let Some(board) = board {
        for id in unblocked_cards(report, board) {
            let detail = format!("la card {id} e' detta bloccata su questa, ma sulla board non lo e'"); // allow-italian: copied from the Bun finding
            findings.push(finding("card-not-blocked", detail));
        }
    }

    // 2. Every cited migration must exist and look like the thing described.
    let migrations = probe.migrations();
    let mut cited: Vec<&str> = Vec::new();
    for claim in &claims {
        let Claim::Migration(number) = claim else { continue };
        let prefix = format!("{number}-");
        let Some(file) = migrations.iter().find(|f| f.starts_with(&prefix)) else {
            // Above the highest sequential number nothing is said: numbering
            // moved to timestamps and such a file may have been renamed.
            let last = migrations
                .iter()
                .filter(|f| f.len() > 3 && f.as_bytes()[..3].iter().all(u8::is_ascii_digit) && f.as_bytes()[3] == b'-')
                .filter_map(|f| f.get(..3)?.parse::<u32>().ok())
                .max()
                .unwrap_or(0);
            if number.parse::<u32>().is_ok_and(|n| n > last) {
                continue;
            }
            let detail = format!("nessuna migration {number}-*.sql"); // allow-italian: copied from the Bun finding
            findings.push(finding("migration-missing", detail));
            continue;
        };
        if !symbols.is_empty() {
            cited.push(file);
        }
    }
    // Judged together: a second number is often named only to contrast with one's own.
    if !cited.is_empty() && !symbols.is_empty() {
        let texts: Vec<String> = cited.iter().map(|f| probe.read_migration(f)).collect();
        if !symbols.iter().any(|s| texts.iter().any(|body| body.contains(s.as_str()))) {
            let files = cited.join(", ");
            let named = first_four(&symbols);
            let detail = format!("{files} non nomina niente di quello che il report dice di aver scritto ({named}): lo slot e' occupato da un'altra feature"); // allow-italian: copied from the Bun finding
            findings.push(finding("migration-belongs-elsewhere", detail));
        }
    }

    // 3. Every cited path must exist, and a cited line must carry a named symbol.
    for claim in &claims {
        let Claim::File { path, line } = claim else { continue };
        if !probe.file_matches(path) {
            let detail = format!("nessun file tracciato corrisponde a {path}"); // allow-italian: copied from the Bun finding
            findings.push(finding("file-missing", detail));
            continue;
        }
        let Some(line) = *line else { continue };
        if symbols.is_empty() {
            continue;
        }
        let number = if line.is_finite() && line < 1e18 { line as u64 } else { u64::MAX };
        if let Some(text) = probe.read_line(path, number) {
            if !symbols.iter().any(|s| text.contains(s.as_str())) {
                let shown = if line.is_finite() { js::number(line) } else { "Infinity".to_string() };
                let detail = format!("{path}:{shown} non contiene nessuno dei symbols dichiarati"); // allow-italian: copied from the Bun finding
                findings.push(finding("line-lacks-symbol", detail));
            }
        }
    }

    // 4. At least one declared symbol must exist somewhere in history.
    if !symbols.is_empty() && !symbols.iter().any(|s| probe.symbol_in_history(s)) {
        let count = symbols.len();
        let named = first_four(&symbols);
        let detail = format!("nessuno dei {count} symbols dichiarati ({named}) compare in un solo commit di tutta la storia"); // allow-italian: copied from the Bun finding
        findings.push(finding("symbol-never-written", detail));
    }

    // A report with nothing to check is not a report that passed.
    if claims.is_empty() {
        let detail = "il report non cita nessun commit, file, migration o simbolo".to_string(); // allow-italian: copied from the Bun finding
        findings.push(finding("nothing-to-check", detail));
    }
    findings
}

/// The one finding that sends a delivery back: work cited on a branch nobody
/// else can read. Everything else stays a note for the reviewer.
pub fn unpublished_refusal(reports: &[String], probe: &dyn RepoProbe, known_ids: Option<&HashSet<String>>) -> Option<String> {
    let mut lines: Vec<String> = Vec::new();
    for report in reports {
        for found in check_report(report, probe, known_ids, None) {
            if found.code == "sha-unpublished" && !lines.contains(&found.detail) {
                lines.push(found.detail);
            }
        }
    }
    if lines.is_empty() {
        return None;
    }
    lines.truncate(3);
    Some(publish_first(&lines.join("; ")))
}

/// The refusal of a delivery whose work nobody else can read.
pub(crate) fn publish_first(found: &str) -> String {
    format!("{found}. Then set status='review' again; if you cannot publish it, ask the person with options.")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Everything exists unless a field says otherwise.
    #[derive(Default)]
    struct Fake {
        missing_sha: bool,
        unverifiable: Vec<String>,
        off: Option<OffMain>,
        migrations: Vec<(&'static str, &'static str)>,
        missing_file: bool,
        line: Option<&'static str>,
        no_history: bool,
    }

    impl RepoProbe for Fake {
        fn sha_exists(&self, _: &str) -> bool {
            !self.missing_sha
        }
        fn sha_search_unverifiable_locations(&self, _: &str) -> Vec<String> {
            self.unverifiable.clone()
        }
        fn sha_off_main(&self, _: &str) -> Option<OffMain> {
            self.off.clone()
        }
        fn migrations(&self) -> Vec<String> {
            self.migrations.iter().map(|(n, _)| n.to_string()).collect()
        }
        fn file_matches(&self, _: &str) -> bool {
            !self.missing_file
        }
        fn read_migration(&self, name: &str) -> String {
            self.migrations.iter().find(|(n, _)| *n == name).map(|(_, b)| b.to_string()).unwrap_or_default()
        }
        fn read_line(&self, _: &str, _: u64) -> Option<String> {
            self.line.map(str::to_string)
        }
        fn symbol_in_history(&self, _: &str) -> bool {
            !self.no_history
        }
    }

    fn codes(report: &str, probe: &Fake) -> Vec<&'static str> {
        check_report(report, probe, None, None).iter().map(|f| f.code).collect()
    }

    fn shas(report: &str) -> Vec<String> {
        git_questions(report, None).shas
    }

    #[test]
    fn an_invented_commit_is_accused_and_an_unsearchable_one_is_only_unverifiable() {
        let missing = Fake { missing_sha: true, ..Fake::default() };
        assert_eq!(codes("Fatto, commit id 0000000deadbee1.", &missing), ["sha-missing"]);
        let unknown = Fake { missing_sha: true, unverifiable: vec!["~/x".into()], ..Fake::default() };
        assert_eq!(codes("commit 0000000deadbee1", &unknown), ["sha-unverifiable"]);
    }

    #[test]
    fn a_commit_off_main_in_another_repo_is_said() {
        let off = |unpublished| Fake { off: Some(OffMain { repo: "~/o".into(), branches: vec!["topics/r3".into()], unpublished }), ..Fake::default() };
        let found = check_report("commit ab12cd34ef56", &off(false), None, None);
        assert_eq!(found[0].code, "sha-off-main");
        assert!(found[0].detail.contains("sul ramo topics/r3 di ~/o")); // allow-italian: the Bun finding
    }

    /// @covers KANBAN-PUBLISHED-BRANCH-01
    #[test]
    fn only_a_branch_never_published_sends_the_delivery_back() {
        let off = |unpublished| Fake { off: Some(OffMain { repo: "~/o".into(), branches: vec!["topics/r3".into()], unpublished }), ..Fake::default() };
        let reports = vec!["commit ab12cd34ef56".to_string()];
        assert!(unpublished_refusal(&reports, &off(true), None).is_some_and(|r| r.contains("topics/r3")));
        assert_eq!(unpublished_refusal(&reports, &off(false), None), None);
        // A silent origin leaves no off-main answer at all.
        assert_eq!(unpublished_refusal(&reports, &Fake::default(), None), None);
    }

    #[test]
    fn a_branch_is_read_by_its_name_alone() {
        let all = |report: &str| cited_branches(report).join(" ");
        assert_eq!(all("sul ramo locale `topics/lato-destro` di Darkroom"), "topics/lato-destro"); // allow-italian: a delivery
        assert_eq!(all("**Ramo:** `fix-login`. Un altro ramo topics/a_b.c, e il branch topics/x."), "fix-login topics/a_b.c topics/x"); // allow-italian: a delivery
        assert_eq!(all("il ramo locale non è unito; vedi `src/a.ts` e topics/x"), ""); // allow-italian: a delivery
    }

    #[test]
    fn the_noise_that_accused_honest_cards_stays_quiet() {
        for report in [
            "il colore #deadbe1",
            "defaced e decade",
            "run 5b137a57; cron 4295465f; card 1234abc; id=5952c74",
            "md5 `7efc92f9`",
            "`50f30152-0605-494d-b7e6-cf6348063142`",
            "0x1234abcd",
        ] {
            assert!(shas(report).is_empty(), "{report}");
        }
        assert_eq!(shas("run commit 5b137a57; sha 4295465f"), ["5b137a57", "4295465f"]);
        assert_eq!(shas("commit 60a4f445+cffc7a13"), ["60a4f445", "cffc7a13"]);
        assert_eq!(shas("0#abc1234d"), ["abc1234d"]);
    }

    #[test]
    fn windows_count_utf16_units_and_never_split_a_character() {
        // Six emoji are 12 units: the digest label falls outside the window.
        assert_eq!(shas("md5😀😀😀😀😀😀 abc1234d"), ["abc1234d"]);
        assert!(shas("md5 😀😀 abc1234d").is_empty());
        assert_eq!(shas("è»→😀abc1234d"), ["abc1234d"]);
    }

    #[test]
    fn known_board_ids_are_not_commits_and_unknown_cards_are_accused() {
        let ids: HashSet<String> = ["33d7406100000000".to_string()].into();
        let probe = Fake { missing_sha: true, ..Fake::default() };
        assert!(git_questions("Card (33d74061) aperta", Some(&ids)).shas.is_empty());
        let found = check_report("resto nella card deadbeef", &probe, Some(&ids), None);
        assert_eq!(found.iter().map(|f| f.code).collect::<Vec<_>>(), ["card-missing"]);
    }

    #[test]
    fn a_card_said_to_be_blocked_must_be_blocked_on_the_board() {
        let board = |by: Option<&str>| BoardLinks {
            self_id: "aaaa".into(),
            blocked_by: vec![("157b364b0000".into(), by.map(str::to_string))],
        };
        let report = "Resto nella card 157b364b, bloccata su questa.";
        let run = |by| check_report(report, &Fake::default(), None, Some(&board(by)));
        assert_eq!(run(None)[0].code, "card-not-blocked");
        assert!(run(Some("aaaa")).is_empty());
        // A second card inside the 80 units of the first is not read, as `matchAll`.
        assert!(unblocked_cards("card 00000000 e card 157b364b bloccata su questa", &board(None)).is_empty()); // allow-italian: a report in its own language
    }

    #[test]
    fn migrations_are_judged_together_and_a_stopwatch_is_not_a_migration() {
        let probe = Fake {
            migrations: vec![("097-altro.sql", "ALTER x"), ("098-mio.sql", "ADD done_actor"), ("101-b.sql", ""), ("20260821000500-c.sql", "")],
            ..Fake::default()
        };
        assert!(codes("migration 098 (la migration 097 e' presa): `done_actor`", &probe).is_empty());
        assert_eq!(codes("migration 097: `done_actor`", &probe), ["migration-belongs-elsewhere"]);
        assert_eq!(codes("migration 099", &probe), ["migration-missing"]);
        assert!(codes("migration a **102**", &probe).is_empty());
        let claims = extract_claims("`check:migrations` (130ms) migration `20260818052603`", None);
        assert!(!claims.iter().any(|c| matches!(c, Claim::Migration(_))));
        let both = extract_claims("migration renumbered 054->055, migration 060 -> 0611", None);
        let numbers: Vec<_> = both.iter().filter_map(|c| if let Claim::Migration(n) = c { Some(n.as_str()) } else { None }).collect();
        assert_eq!(numbers, ["054", "055", "060"]);
    }

    #[test]
    fn files_lines_symbols_and_the_empty_report() {
        let missing = Fake { missing_file: true, ..Fake::default() };
        assert_eq!(codes("Scritto `inventato.ts`.", &missing), ["file-missing"]);
        let line = Fake { line: Some("nothing here"), ..Fake::default() };
        assert_eq!(codes("`a.ts:3` `mySymbol`", &line), ["line-lacks-symbol"]);
        let history = Fake { no_history: true, ..Fake::default() };
        assert_eq!(codes("Vedi `neverWritten`.", &history), ["symbol-never-written"]);
        assert_eq!(codes("Fatto, guarda la board.", &Fake::default()), ["nothing-to-check"]); // allow-italian: a report in its own language
        let paths = extract_claims("~/.claude/a.md /tmp/b.ts .github/ci.yml .md/.txt https://x.dev/c.js", None);
        let paths: Vec<_> = paths.iter().filter_map(|c| if let Claim::File { path, .. } = c { Some(path.as_str()) } else { None }).collect();
        assert_eq!(paths, ["~/.claude/a.md", "/tmp/b.ts", ".github/ci.yml", "x.dev/c.js"]);
    }
}
