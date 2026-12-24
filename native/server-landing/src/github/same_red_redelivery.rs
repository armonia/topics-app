//! A delivery on the same red, with nothing new of its own, does not enter review.
//!
//! A merge of main cannot fix a red the card wrote: the delivery is refused with
//! the `(fail)` lines of the log until a commit of the card's own touches the
//! files the log names.

use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;

use super::text::{pattern, trim};
use crate::ports::{CardNote, Cards};

/// A row of a measured round (`CheckRun` of `review-checks.ts`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRow {
    pub ok: bool,
    /// `isCiEvidenceCheck` of `shared/board-contract.ts`.
    pub ci_evidence: bool,
    #[serde(default)]
    pub tail: Option<String>,
}

/// A non-merge commit of the card since the measured one.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct CommitFiles {
    pub files: Vec<String>,
}

static FAIL_LINE: LazyLock<Regex> = LazyLock::new(|| pattern(r"^\(fail\)[\s\x{FEFF}]"));
static FILE_REF: LazyLock<Regex> = LazyLock::new(|| pattern(r"[0-9A-Za-z_@./-]+\.(?:tsx?|jsx?|mjs|cjs|json|sql|md|rs|py)(?-u:\b)"));

/// Every line of the failing CI logs: the files sit next to the `(fail)` rows, not on them.
fn failing_log_rows(rows: &[CheckRow]) -> impl Iterator<Item = &str> {
    rows.iter().filter(|r| !r.ok && r.ci_evidence).flat_map(|r| r.tail.as_deref().unwrap_or("").split('\n'))
}

/// The `(fail)` rows of the failing CI rows, in log order, without repeats.
pub fn fail_lines_of(rows: &[CheckRow]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in failing_log_rows(rows).map(trim) {
        if FAIL_LINE.is_match(line) && !out.iter().any(|l| l == line) {
            out.push(line.into());
        }
    }
    out
}

/// The repo paths a set of log lines name.
pub fn cited_files<'a>(lines: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in lines {
        for found in FILE_REF.find_iter(line).map(|m| m.as_str()).filter(|m| !m.contains("node_modules")) {
            let file = found.strip_prefix("./").unwrap_or(found);
            if !out.iter().any(|f| f == file) {
                out.push(file.into());
            }
        }
    }
    out
}

fn is_under(path: &str, end: &str) -> bool {
    path.strip_suffix(end).is_some_and(|rest| rest.ends_with('/'))
}

/// The refusal text, or `None` when the delivery may be measured. `rows` is the red round
/// measured before; `commits` is `None` when git could not say: allowed.
pub fn same_red_refusal(rows: &[CheckRow], commits: Option<&[CommitFiles]>) -> Option<String> {
    let commits = commits?;
    let lines = fail_lines_of(rows);
    if lines.is_empty() {
        return None;
    }
    let cited = cited_files(failing_log_rows(rows));
    let touched = |f: &String| cited.iter().any(|c| f == c || is_under(f, c) || is_under(c, f));
    let fixed = if cited.is_empty() { !commits.is_empty() } else { commits.iter().any(|c| c.files.iter().any(touched)) };
    if fixed {
        return None;
    }
    let why = if cited.is_empty() {
        "(un merge di main non lo cura).".to_string() // allow-italian: board notes are written in Italian
    } else {
        format!("che modifichi i file citati dal log ({}).", cited.join(", ")) // allow-italian: board notes are written in Italian
    };
    let mut text = vec![
        format!("Consegna non entrata in review: l'ultimo rosso della CI non è stato toccato. Dall'ultima misura non c'è un tuo commit {why}"), // allow-italian: board notes are written in Italian
        "Righe `(fail)` del log:".to_string(), // allow-italian: board notes are written in Italian
    ];
    text.extend(lines.iter().map(|l| format!("  {l}")));
    text.push("Correggi il codice che il log nomina, rilancia `bun run test:unit` sui file toccati, committa e riconsegna.".into()); // allow-italian: board notes are written in Italian
    Some(text.join("\n"))
}

/// Refuses, and records on the card, a delivery that repeats the red the card has. `rows_of`
/// reads the measured rows of the card; `commits_since` its own commits since the measured one.
pub fn same_red_gate(
    cards: &dyn Cards,
    task_id: &str,
    project_id: &str,
    commit: Option<&str>,
    rows_of: impl FnOnce(&crate::ports::Card) -> Vec<CheckRow>,
    commits_since: impl FnOnce(&str) -> Option<Vec<CommitFiles>>,
) -> Option<String> {
    let card = cards.card(task_id, Some(project_id))?;
    let measured = card.text("checksCommit").filter(|c| !c.is_empty())?;
    let commit = commit.filter(|c| !c.is_empty())?;
    if card.text("checksState") != Some("fail") || measured == commit {
        return None;
    }
    let refusal = same_red_refusal(&rows_of(&card), commits_since(measured).as_deref())?;
    // The refusal counts more than its record.
    let _ = cards.add_comment(&CardNote { task_id, author: "system", kind: Some("comment"), project_id: None, origin: None, content: &refusal });
    Some(refusal)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn red(tail: &str) -> Vec<CheckRow> {
        vec![CheckRow { ok: false, ci_evidence: true, tail: Some(tail.into()) }]
    }

    fn commit(file: &str) -> Vec<CommitFiles> {
        vec![CommitFiles { files: vec![file.into()] }]
    }

    #[test]
    fn only_an_own_commit_on_a_cited_file_lifts_the_refusal() {
        let rows = red("at server/a.ts:3\n(fail) adds up\n");
        assert!(same_red_refusal(&rows, Some(&[])).is_some_and(|t| t.contains("  (fail) adds up")));
        assert!(same_red_refusal(&rows, Some(&commit("server/b.ts"))).is_some());
        assert_eq!(same_red_refusal(&rows, Some(&commit("server/a.ts"))), None);
        assert_eq!(same_red_refusal(&rows, None), None);
        assert_eq!(same_red_refusal(&red("typecheck failed"), Some(&[])), None);
    }
}
