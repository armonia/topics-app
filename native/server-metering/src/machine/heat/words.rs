//! The words of a hot computer that the server itself says
//! (`shared/machine-heat-words.ts`): the line of the top-bar menu, which has no
//! catalogue of its own. Every other surface fills its own from the snapshot.

use super::{CauseKind, HeatSnapshot, Heaviest, Weight};

fn cause_it(kind: CauseKind) -> &'static str {
    match kind {
        CauseKind::Compile => "compilazione", // allow-italian: the IT catalogue of shared/machine-heat-words.ts
        CauseKind::Check => "controllo", // allow-italian: same catalogue
        CauseKind::Test => "test",
    }
}

/// The words for whoever weighs most: a program has its own name.
fn heaviest_it(most: &Heaviest, machine: &str) -> String {
    match most.kind {
        Weight::Topics => "Topics".into(),
        Weight::Agents => "agenti di Topics".into(), // allow-italian: same catalogue
        Weight::Work(kind) => cause_it(kind).into(),
        Weight::System if machine == "Mac" => "macOS".into(),
        Weight::System => "il sistema".into(), // allow-italian: same catalogue
        Weight::Program => most.name.clone(),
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

/// What it means for the person: chats go on by themselves, what they write
/// starts at once. `None` when nothing is held.
fn held_words(heat: &HeatSnapshot) -> Option<String> {
    let jobs = heat.paused.len();
    match (heat.waiting.saturating_sub(jobs), jobs) {
        (0, 0) => None,
        (0, 1) => Some("1 lavoro in pausa riprende da solo".into()), // allow-italian: the IT catalogue
        (0, _) => Some(format!("{jobs} lavori in pausa riprendono da soli")), // allow-italian: the IT catalogue
        (1, _) => Some("1 chat riprende da sola, i tuoi messaggi partono subito".into()), // allow-italian: the IT catalogue
        (chats, _) => Some(format!("{chats} chat riprendono da sole, i tuoi messaggi partono subito")), // allow-italian: the IT catalogue
    }
}

/// «Mac busy · build · ~4 min», in Italian. Never the first part alone when
/// anything is known: who weighs most, and what is held or how long it lasts.
pub fn heat_signal_it(heat: &HeatSnapshot, now_ms: i64) -> String {
    let mut machine = heat.machine.chars();
    let first: String = machine.next().into_iter().flat_map(char::to_uppercase).collect();
    let head = format!("{first}{} carico", machine.as_str()); // allow-italian: the IT catalogue
    let what = match &heat.cause {
        Some(cause) => Some(cause.kind.map_or_else(|| cause.name.clone(), |kind| cause_it(kind).to_string())),
        None => heat.heaviest.as_ref().map(|most| heaviest_it(most, heat.machine)),
    };
    let when = held_words(heat).or_else(|| time_left(heat.resume_at, now_ms));
    let mut parts: Vec<String> = [what, when].into_iter().flatten().collect();
    if parts.is_empty() {
        parts.push("va tutto più piano".to_string()); // allow-italian: the IT catalogue
    }
    format!("{head} · {}", parts.join(" · "))
}
