//! `commit-message.ts`: what the model reads to write a commit message, and what
//! is taken when there is no model.

use super::porcelain::{parse_porcelain_z, PorcelainEntry};
use super::text::{prefix16, units};

/// How much diff is sent in all, in UTF-16 units.
pub const DIFF_BUDGET: usize = 12_000;

#[derive(Debug, Clone, PartialEq)]
pub struct FileChunk {
    pub path: String,
    /// Header included.
    pub text: String,
}

/// The entries in the index: the first column of the code says so.
pub fn staged_entries(porcelain_z: &str) -> Vec<PorcelainEntry> {
    let staged = |entry: &PorcelainEntry| !entry.status.starts_with([' ', '?', '!']);
    parse_porcelain_z(porcelain_z).into_iter().filter(staged).collect()
}

/// A unified diff, file by file. Content lines always have a prefix, so only a
/// header can start with `diff --git`.
pub fn split_diff_by_file(diff: &str) -> Vec<FileChunk> {
    let mut out: Vec<FileChunk> = Vec::new();
    if diff.trim().is_empty() {
        return out;
    }
    for line in diff.split('\n') {
        if line.starts_with("diff --git ") {
            // The `b/` side: the new name of a rename.
            let path = line.split_once(" b/").map(|(_, path)| path).filter(|path| !path.is_empty());
            out.push(FileChunk { path: path.unwrap_or("(sconosciuto)").to_owned(), text: line.to_owned() });
        } else if let Some(chunk) = out.last_mut() {
            chunk.text.push('\n');
            chunk.text.push_str(line);
        }
    }
    out
}

/// The diff within the budget. Every file gets the same share, what the small ones
/// leave goes to the large ones, and a cut file says how much is missing.
pub fn budgeted_diff(diff: &str, budget: usize) -> String {
    let files = split_diff_by_file(diff);
    if files.is_empty() {
        return String::new();
    }
    if units(diff) <= budget {
        return diff.to_owned();
    }
    let share = budget / files.len();
    let sizes: Vec<usize> = files.iter().map(|file| units(&file.text)).collect();
    let spare: usize = sizes.iter().map(|size| share.saturating_sub(*size)).sum();
    let over = sizes.iter().filter(|size| **size > share).count();
    let extra = spare.checked_div(over).unwrap_or(0);
    let cut = |file: &FileChunk, size: usize| {
        if size <= share + extra {
            return file.text.clone();
        }
        let head = prefix16(&file.text, share + extra);
        // Bun's `slice` may keep half of a surrogate pair, which its UTF-8 output
        // writes as U+FFFD: a Rust string has to say that one itself.
        let mut half = if units(head) < share + extra { "\u{FFFD}" } else { "" };
        // Half a line of diff confuses more than it helps.
        let head = head.rfind('\n').filter(|at| *at > 0).map_or(head, |at| {
            half = "";
            &head[..at]
        });
        let omitted = file.text[head.len()..].matches('\n').count();
        format!("{head}{half}\n… ({omitted} righe omesse)")
    };
    files.iter().zip(sizes).map(|(file, size)| cut(file, size)).collect::<Vec<_>>().join("\n")
}

/// The style is shown with the repository's own commits, not declared.
pub fn build_system_prompt(examples: &[String]) -> String {
    let mut lines: Vec<String> = [
        "Scrivi il messaggio di commit per le modifiche IN STAGE.",
        "",
        "Imita gli esempi qui sotto: sono i commit veri di questo repository — la", // allow-emdash: the prompt of the Bun server, byte for byte
        "loro lingua, la loro lunghezza, il loro modo di dire le cose. Se usano un",
        "prefisso tipo `feat:`, usalo anche tu; se non lo usano, non inventarlo.",
        "",
        "Prima riga: una frase sola, quello che il commit CAMBIA — non l'elenco dei", // allow-emdash: the prompt of the Bun server, byte for byte
        "file. Corpo solo se serve, e solo per dire il perché.",
        "Rispondi con il solo messaggio, nient'altro.",
    ]
    .map(str::to_owned)
    .to_vec();
    let mut examples = examples.iter().filter(|example| !example.is_empty()).peekable();
    if examples.peek().is_some() {
        lines.extend([String::new(), "Esempi (i commit più recenti di questo repository):".to_owned()]);
        lines.extend(examples.map(|example| format!("- {example}")));
    }
    lines.join("\n")
}

/// The whole `--stat`, then the diff within the budget.
pub fn build_user_prompt(stat: &str, diff: &str, budget: usize) -> String {
    let or = |text: String, fallback: &str| if text.is_empty() { fallback.to_owned() } else { text };
    let stat = or(stat.trim().to_owned(), "(nessuno)");
    let diff = or(budgeted_diff(diff, budget), "(nessuna)");
    format!("File in stage:\n{stat}\n\nModifiche:\n{diff}")
}

/// Without a model: a description from the staged entries alone.
pub fn rules_fallback(entries: &[PorcelainEntry]) -> String {
    let all = |code: char| entries.iter().all(|entry| entry.status.starts_with(code));
    let verb = match () {
        () if entries.is_empty() => return "chore: aggiorna file".to_owned(),
        () if all('A') => "Aggiungi",
        () if all('D') => "Rimuovi",
        () if all('R') => "Rinomina",
        () => "Aggiorna",
    };
    let names: Vec<&str> = entries.iter().map(|entry| entry.path.as_str()).collect();
    match names.len() {
        0..=3 => format!("{verb} {}", names.join(", ")),
        count => format!("{verb} {count} file ({}, …)", names[..2].join(", ")),
    }
}

/// Did the provider answer with an error in the place of the content?
pub fn is_provider_error(content: &str) -> bool {
    content.trim().get(..6).is_some_and(|start| start.eq_ignore_ascii_case("error:"))
}

/// The message in the answer, out of the code block it sometimes comes in.
pub fn usable_message(content: &str) -> Option<String> {
    let text = content.trim();
    if text.is_empty() || is_provider_error(text) {
        return None;
    }
    let block = text
        .strip_prefix("```")
        .map(|rest| rest.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_'))
        .and_then(|rest| rest.strip_prefix('\n')?.strip_suffix("\n```"));
    Some(block.unwrap_or(text).trim()).filter(|text| !text.is_empty()).map(str::to_owned)
}
