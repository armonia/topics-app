//! The words of a hot computer that the server itself says
//! (`shared/machine-heat-words.ts`): the line of the top-bar menu, which has no
//! catalogue of its own. Every other surface fills its own from the snapshot.

use super::{CauseKind, HeatSnapshot};

fn cause_it(kind: CauseKind) -> &'static str {
    match kind {
        CauseKind::Compile => "compilazione", // allow-italian: the IT catalogue of shared/machine-heat-words.ts
        CauseKind::Check => "controllo", // allow-italian: same catalogue
        CauseKind::Test => "test",
    }
}

/// «~4 min»; `None` without an estimate or once it has passed.
fn time_left(resume_at: Option<i64>, now_ms: i64) -> Option<String> {
    let left = resume_at? - now_ms;
    if left <= 0 {
        return None;
    }
    let min = (left + 59_999) / 60_000;
    Some(match (min / 60, min % 60) {
        (0, _) => format!("~{min} min"),
        (hours, 0) => format!("~{hours} h"),
        (hours, rest) => format!("~{hours} h {rest} min"),
    })
}

/// How many things wait; `None` when nothing does.
fn waiting_words(n: usize) -> Option<String> {
    match n {
        0 => None,
        1 => Some("1 in attesa".to_string()), // allow-italian: the IT catalogue
        _ => Some(format!("{n} in attesa")),  // allow-italian: the IT catalogue
    }
}

/// «Mac busy · build · ~4 min», in Italian. Never the first part alone when
/// anything is known: a load that is not ours names its app, and with no end in
/// sight it says how many things wait.
pub fn heat_signal_it(heat: &HeatSnapshot, now_ms: i64) -> String {
    let mut machine = heat.machine.chars();
    let first: String = machine.next().into_iter().flat_map(char::to_uppercase).collect();
    let head = format!("{first}{} carico", machine.as_str()); // allow-italian: the IT catalogue
    // What weighs: the kind of work, else the command, else the app that is not ours.
    let what = match &heat.cause {
        Some(cause) => Some(cause.kind.map_or_else(|| cause.name.clone(), |kind| cause_it(kind).to_string())),
        None => heat.outside.clone(),
    };
    let when = time_left(heat.resume_at, now_ms).or_else(|| waiting_words(heat.waiting));
    let mut parts: Vec<String> = [what, when].into_iter().flatten().collect();
    if parts.is_empty() {
        parts.push("va tutto più piano".to_string()); // allow-italian: the IT catalogue
    }
    format!("{head} · {}", parts.join(" · "))
}
