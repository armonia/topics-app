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

/// «Mac busy · build · ~4 min», in Italian. An unknown cause leaves the first part alone.
pub fn heat_signal_it(heat: &HeatSnapshot, now_ms: i64) -> String {
    let mut machine = heat.machine.chars();
    let first: String = machine.next().into_iter().flat_map(char::to_uppercase).collect();
    let head = format!("{first}{} carico", machine.as_str()); // allow-italian: the IT catalogue
    let Some(kind) = heat.cause.as_ref().and_then(|c| c.kind) else { return head };
    [Some(head), Some(cause_it(kind).to_string()), time_left(heat.resume_at, now_ms)].into_iter().flatten().collect::<Vec<_>>().join(" · ")
}
