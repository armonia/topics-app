//! `server/lib/commit-message.ts` and the part of
//! `POST /api/git/ai-commit-message` before the model: what is staged, and what
//! the model is asked. The host calls the model.

use std::sync::LazyLock;

use regex::Regex;

use crate::files::body_path;
use crate::git::parse_porcelain;
use crate::{exec, fail, json_status, Host, Request, Response};

/// How much diff is sent in all, in characters.
const DIFF_BUDGET: usize = 12_000;

/// The model Bun asks.
pub const MODEL: &str = "claude-haiku-4-5";
pub const PURPOSE: &str = "commit-message";

pub struct Draft {
    pub system: String,
    pub user: String,
    /// Offered when the model does not answer.
    pub fallback: String,
}

/// The prompt for the repository of the body's `path`, or the refusal.
pub fn draft(host: &dyn Host, request: &Request) -> Result<Draft, Response> {
    let (_, dir) = body_path(host, request)?;
    let failed = |e: std::io::Error| fail(500, format!("AI commit message error: {e}"));
    let text = |args: &[&str]| exec::git(&dir, args, exec::QUERY).map(|done| done.stdout).map_err(failed);
    if !exec::git(&dir, &["rev-parse", "--git-dir"], exec::QUERY).map_err(failed)?.ok() {
        return Err(fail(400, "Not a git repository"));
    }
    let porcelain = text(&["--no-optional-locks", "status", "--porcelain", "-z"])?;
    // Staged is the FIRST column of the code: `M ` yes, ` M` no.
    let staged: Vec<(String, u8)> = parse_porcelain(&porcelain)
        .into_iter()
        .filter_map(|e| e.status.bytes().next().filter(|x| !b" ?!".contains(x)).map(|x| (e.path, x)))
        .collect();
    if staged.is_empty() {
        return Err(json_status(400, serde_json::json!({ "error": "Nothing staged to describe", "code": "no_staged_changes" })));
    }
    let stat = text(&["--no-optional-locks", "diff", "--cached", "--stat"])?;
    let diff = text(&["--no-optional-locks", "diff", "--cached", "--unified=1"])?;
    let log = text(&["log", "--pretty=%s", "-10"])?;
    let examples: Vec<&str> = log.split('\n').map(str::trim).filter(|s| !s.is_empty()).collect();
    Ok(Draft { system: system_prompt(&examples), user: user_prompt(&stat, &diff), fallback: rules_fallback(&staged) })
}

/// The style is not prescribed: the model is shown the commits of the repository.
fn system_prompt(examples: &[&str]) -> String {
    let mut lines = vec![
        "Scrivi il messaggio di commit per le modifiche IN STAGE.".to_owned(),
        String::new(),
        "Imita gli esempi qui sotto: sono i commit veri di questo repository — la".into(),
        "loro lingua, la loro lunghezza, il loro modo di dire le cose. Se usano un".into(),
        "prefisso tipo `feat:`, usalo anche tu; se non lo usano, non inventarlo.".into(),
        String::new(),
        "Prima riga: una frase sola, quello che il commit CAMBIA — non l'elenco dei".into(),
        "file. Corpo solo se serve, e solo per dire il perché.".into(),
        "Rispondi con il solo messaggio, nient'altro.".into(),
    ];
    if !examples.is_empty() {
        lines.push(String::new());
        lines.push("Esempi (i commit più recenti di questo repository):".into());
        lines.extend(examples.iter().map(|e| format!("- {e}")));
    }
    lines.join("\n")
}

fn user_prompt(stat: &str, diff: &str) -> String {
    let stat = stat.trim();
    let changes = budgeted_diff(diff, DIFF_BUDGET);
    let none = |s: &str, word: &str| if s.is_empty() { word.to_owned() } else { s.to_owned() };
    ["File in stage:".to_owned(), none(stat, "(nessuno)"), String::new(), "Modifiche:".into(), none(&changes, "(nessuna)")].join("\n")
}

/// The diff cut into the budget: every file has its share and says what it lost.
fn budgeted_diff(diff: &str, budget: usize) -> String {
    let mut files: Vec<String> = Vec::new();
    for line in diff.split('\n') {
        if line.starts_with("diff --git ") {
            files.push(line.to_owned());
        } else if let Some(file) = files.last_mut() {
            file.push('\n');
            file.push_str(line);
        }
    }
    if files.is_empty() || diff.trim().is_empty() {
        return String::new();
    }
    // Lengths in characters.
    let length = |s: &str| s.chars().count();
    if length(diff) <= budget {
        return diff.to_owned();
    }
    let quota = budget / files.len();
    let spare: usize = files.iter().map(|f| quota.saturating_sub(length(f))).sum();
    let over = files.iter().filter(|f| length(f) > quota).count();
    let extra = spare.checked_div(over).unwrap_or(0);
    let cut = |file: &String| {
        let own = if length(file) <= quota { quota } else { quota + extra };
        let Some((end, _)) = file.char_indices().nth(own) else { return file.clone() };
        let head = &file[..end];
        // Cut at a line end: half a diff line misleads.
        let head = head.rfind('\n').filter(|at| *at > 0).map_or(head, |at| &head[..at]);
        let left_out = file[head.len()..].matches('\n').count();
        format!("{head}\n… ({left_out} righe omesse)")
    };
    files.iter().map(cut).collect::<Vec<_>>().join("\n")
}

/// The description without a model, from the names alone.
fn rules_fallback(staged: &[(String, u8)]) -> String {
    let only = |code: u8| staged.iter().all(|(_, x)| *x == code);
    let verb = match () {
        _ if only(b'A') => "Aggiungi",
        _ if only(b'D') => "Rimuovi",
        _ if only(b'R') => "Rinomina",
        _ => "Aggiorna",
    };
    let names: Vec<&str> = staged.iter().map(|(path, _)| path.as_str()).collect();
    match names.as_slice() {
        [] => "chore: aggiorna file".into(),
        [one] => format!("{verb} {one}"),
        few if few.len() <= 3 => format!("{verb} {}", few.join(", ")),
        many => format!("{verb} {} file ({}, …)", many.len(), many[..2].join(", ")),
    }
}

/// What the model answered, without its fence; `None` when it is nothing or an error.
pub fn usable_message(content: &str) -> Option<String> {
    let text = content.trim();
    if text.is_empty() || text.get(..6).is_some_and(|head| head.eq_ignore_ascii_case("error:")) {
        return None;
    }
    static FENCE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?s)^```(?:[A-Za-z0-9_]+)?\n(.*?)\n```$").ok());
    let inner = FENCE.as_ref().and_then(|f| f.captures(text)).and_then(|c| c.get(1)).map_or(text, |m| m.as_str());
    Some(inner.trim().to_owned()).filter(|m| !m.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_file_keeps_its_place_in_a_cut_diff() {
        let big = format!("diff --git a/big b/big\n{}", "+line\n".repeat(100));
        let diff = format!("{big}diff --git a/small b/small\n+one\n");
        let cut = budgeted_diff(&diff, 200);
        assert!(cut.contains("diff --git a/small b/small\n+one"), "{cut}");
        assert!(cut.contains("righe omesse"), "{cut}");
        assert!(cut.len() < 300, "{}", cut.len());
    }

    #[test]
    fn an_error_of_the_model_is_not_a_message() {
        assert_eq!(usable_message("Error: CLI exited with code 1"), None);
        assert_eq!(usable_message("```\nfix it\n```").as_deref(), Some("fix it"));
        assert_eq!(usable_message("  "), None);
    }

    #[test]
    fn the_fallback_names_what_is_staged() {
        let files = |codes: &[(&str, u8)]| codes.iter().map(|(p, c)| (p.to_string(), *c)).collect::<Vec<_>>();
        assert_eq!(rules_fallback(&files(&[("a", b'A')])), "Aggiungi a");
        assert_eq!(rules_fallback(&files(&[("a", b'M'), ("b", b'A'), ("c", b'D'), ("d", b'M')])), "Aggiorna 4 file (a, b, …)");
    }
}
