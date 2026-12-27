//! What a round says: its verdict in one word, the comment for the agent, the row
//! of the thread and the line of the wait. Texts are those of `review-checks.ts`.

use super::text::{fixed1, head16, len16, round, trim};
use crate::ports::checks::{CheckRun, CheckWords, ReviewCheck};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Fail,
    /// Nothing was measured: a timeout, a command that never started, a short list.
    Unknown,
}

impl Verdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pass => "pass",
            Self::Fail => "fail",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeQueue {
    On,
    Off,
    Unknown,
}

fn filled(text: &Option<String>) -> Option<&str> {
    text.as_deref().filter(|t| !t.is_empty())
}

/// A red that was measured.
fn is_red(run: &CheckRun) -> bool {
    !run.ok && !run.timed_out && run.not_measured != Some(true) && filled(&run.spawn_error).is_none()
}

pub fn checks_verdict(runs: &[CheckRun], expected: Option<usize>) -> Verdict {
    if runs.is_empty() {
        Verdict::Unknown
    } else if runs.iter().all(|r| r.ok) {
        if expected.is_some_and(|n| runs.len() < n) { Verdict::Unknown } else { Verdict::Pass }
    } else if runs.iter().any(is_red) {
        Verdict::Fail
    } else {
        Verdict::Unknown
    }
}

/// The merge group measures on main anyway: no realign before the checks.
pub fn queue_skips_realign(queue: MergeQueue) -> bool {
    queue == MergeQueue::On
}

pub const QUEUE_DELEGATED_NOTE: &str = "**Entrata in review con la CI non misurata**: la merge queue è accesa su main, e il verdetto lo dà il gruppo di merge, che rifà la suite su main più questa card.";

/// Only rows of the CI are left to the merge group, and only when it is known to be on.
pub fn unmeasured_delegated_to_queue(words: &dyn CheckWords, runs: &[CheckRun], expected: usize, queue: MergeQueue) -> bool {
    queue == MergeQueue::On
        && runs.len() >= expected
        && checks_verdict(runs, Some(expected)) == Verdict::Unknown
        && runs.iter().all(|r| r.ok || (words.is_ci_evidence(&r.cmd) && r.not_measured == Some(true) && filled(&r.spawn_error).is_none()))
}

/// Bun rounds the minutes instead of cutting them, so 90 s read `2m 30s`: kept.
fn fmt_ms(ms: i64) -> String {
    if ms < 1000 {
        format!("{ms}ms")
    } else if ms < 60_000 {
        format!("{}s", fixed1(ms as f64 / 1000.0))
    } else {
        format!("{}m {}s", round(ms as f64 / 60_000.0), round((ms % 60_000) as f64 / 1000.0))
    }
}

/// The line the chat shows while the checks run. `done` is `None` in the queue.
pub fn format_checks_wait(words: &dyn CheckWords, done: Option<i64>, checks: &[ReviewCheck], total: i64, elapsed_ms: i64) -> String {
    let secs = elapsed_ms.max(0) / 1000;
    let elapsed = if secs >= 60 { format!("{}m{:02}s", secs / 60, secs % 60) } else { format!("{secs}s") };
    let local = "È il cancello della board che misura, non l'agente: a verde la card passa in review da sola, a rosso torna qui con l'output.";
    let ci = "È la CI della pull request che misura, non l'agente e nemmeno questa macchina: a verde la card passa in review da sola, a rosso torna qui con l'output.";
    let Some(done) = done else {
        return format!("Check pre-review in coda dietro un'altra card ({elapsed}): la barra parte appena si libera un posto. {local}");
    };
    let done = done.min(total).max(0);
    let at = usize::try_from(done).unwrap_or(0);
    let names: Vec<&str> = checks.iter().map(|c| c.name.as_str()).collect();
    let mut parts = vec![format!("Check pre-review {done}/{total} ({elapsed})")];
    let passed = &names[..at.min(names.len())];
    let queued = names.get(at + 1..).unwrap_or_default();
    if !passed.is_empty() {
        parts.push(format!("verdi: {}", passed.join(", ")));
    }
    if let Some(current) = names.get(at).filter(|n| !n.is_empty()) {
        parts.push(format!("in corso: {current}"));
    }
    if !queued.is_empty() {
        parts.push(format!("poi: {}", queued.join(", ")));
    }
    let footer = if checks.get(at).is_some_and(|c| words.is_ci_evidence(&c.cmd)) { ci } else { local };
    format!("{}. {footer}", parts.join(" · "))
}

fn ci_red_why(words: &dyn CheckWords, row: &CheckRun) -> String {
    if let Some(run) = filled(&row.ci_run_red) {
        return format!("la CI della PR è rossa fuori da questa riga ({run})");
    }
    if trim(&row.cmd) == words.gates_ci_cmd() {
        let failed: Vec<String> = words.gates_steps().into_iter().filter(|name| row.tail.contains(&format!("{name} failure"))).collect();
        return if failed.is_empty() { "il job gates è rosso sulla CI della PR".into() } else { format!("passo rosso sulla CI della PR: {}", failed.join(", ")) };
    }
    if trim(&row.cmd) == words.unit_ci_cmd() { "test unit rossi sulla CI della PR" } else { "e2e rossi sulla CI della PR" }.into()
}

fn exit_code(run: &CheckRun) -> String {
    run.code.map_or("null".into(), |c| c.to_string())
}

/// The row that speaks for the round: a measured red before anything unmeasured.
fn headline(runs: &[CheckRun]) -> Option<usize> {
    runs.iter().position(is_red).or_else(|| runs.iter().position(|r| !r.ok))
}

fn skip_why(run: &CheckRun) -> &'static str {
    if run.deferred_to_queue == Some(true) { "gira nel gruppo di merge" } else { "nessun commit proprio" }
}

fn row(run: &CheckRun) -> String {
    if run.skipped == Some(true) {
        return format!("⤳ `{}` (saltato: {})", run.name, skip_why(run));
    }
    let queued = run.queued_ms.unwrap_or(0);
    let mut parts = vec![fmt_ms((run.ms - queued).max(0))];
    if queued > 0 {
        parts.push(format!("dopo {} in coda per lo slot", fmt_ms(queued)));
    }
    if let Some(factor) = run.slowdown.filter(|f| *f != 0.0) {
        parts.push(format!("piano ridotto sotto carico, tetto x{}", fixed1(factor)));
    }
    format!("{} `{}` ({})", if run.ok { "✓" } else { "✗" }, run.name, parts.join(", "))
}

/// The full outcome, for the agent that has to act on it.
pub fn format_checks_comment(words: &dyn CheckWords, runs: &[CheckRun], commit: Option<&str>) -> String {
    if runs.is_empty() {
        return "Checks pre-review: nessun comando dichiarato.".into();
    }
    let place = commit.filter(|c| !c.is_empty()).map(|c| format!(" su `{}`", head16(c, 8))).unwrap_or_default();
    let rows: Vec<String> = runs.iter().map(row).collect();
    let Some(failed) = headline(runs).map(|i| &runs[i]) else {
        return format!("**Checks pre-review verdi**{place}: {}.", rows.join(", "));
    };
    let name = &failed.name;
    let ci = words.is_ci_evidence(&failed.cmd);
    let spawn_error = filled(&failed.spawn_error).filter(|_| !ci);
    let (title, advice) = if failed.not_measured == Some(true) {
        if ci {
            (format!("**Checks pre-review NON MISURATI**{place}: `{name}` non ha un esito della CI per questo commit."),
             "Non e' un rosso del codice: il motivo e' qui sopra, e la card resta fuori dalla review finche' la CI non da' un esito.")
        } else {
            (format!("**Checks pre-review NON MISURATI**{place}: `{name}` non e' partito."),
             "Non e' un fallimento del codice: e' un cancello che non ha potuto guardare. Quasi sempre e' un worktree senza le dipendenze del client (`cd client && bun install`).")
        }
    } else if let Some(error) = spawn_error {
        (format!("**Checks pre-review NON MISURATI**{place}: `{name}` non è partito ({error})."),
         "Non è un fallimento del codice: il comando non è nemmeno partito, quasi sempre perché il checkout su cui misura è sparito. Non serve rimettere mano al codice: la prossima misura riparte da un checkout nuovo.")
    } else if checks_verdict(runs, None) == Verdict::Unknown {
        (format!("**Checks pre-review NON MISURATI**{place}: `{name}` è stato fermato oltre il tempo massimo."),
         "Non è un fallimento: è un comando che non è arrivato in fondo, quasi sempre perché la macchina era carica. Rimetti il task in review quando c'è meno traffico, oppure fallo girare a mano e allega l'esito.")
    } else {
        let why = if ci { ci_red_why(words, failed) } else { format!("exit {}", exit_code(failed)) };
        (format!("**Checks pre-review ROSSI**{place}: `{name}` {why}."),
         "Sistemalo, committa sul tuo branch e rimetti il task in review: finché è rosso la consegna non è guardabile.")
    };
    let output = if failed.tail.is_empty() { "(nessun output)".into() } else { format!("```\n{}\n```", failed.tail) };
    [title, rows.join("\n"), format!("Comando: `{}`", failed.cmd), output, advice.into()].join("\n\n")
}

/// The short row of the task thread: commands and logs stay in `checks_json`.
pub fn format_checks_thread_summary(words: &dyn CheckWords, runs: &[CheckRun]) -> String {
    let Some(at) = headline(runs) else {
        let skipped: Vec<_> = runs.iter().filter(|r| r.skipped == Some(true)).map(|r| (r.name.clone(), skip_why(r).to_string())).collect();
        return words.checks_summary_green(&skipped);
    };
    let failed = &runs[at];
    let named = if failed.name != failed.cmd && len16(&failed.name) <= 64 { format!("«{}»", failed.name) } else { format!("check {}", at + 1) };
    let ci = words.is_ci_evidence(&failed.cmd);
    let unmeasured = if failed.not_measured == Some(true) {
        Some(if ci { "non ha un esito della CI per questo commit" } else { "non è partito" })
    } else if !ci && filled(&failed.spawn_error).is_some() {
        Some("non è partito (checkout sparito)")
    } else if checks_verdict(runs, None) == Verdict::Unknown {
        Some("è scaduto")
    } else {
        None
    };
    if let Some(what) = unmeasured {
        return format!("Checks pre-review non misurati: {named} {what}.");
    }
    let why = if ci { ci_red_why(words, failed) } else { format!("exit {}", exit_code(failed)) };
    format!("{}: {named} {why}. Apri i dettagli dei check per comando e log.", words.delivery_stopped_note())
}
