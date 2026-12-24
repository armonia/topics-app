//! `shared/presence-phrase.ts`: one sentence, two surfaces. The counts are
//! received, not computed here.

use serde::{Deserialize, Serialize};
use topics_server_core::js::number;

pub const PRESENCE_APP_NAME: &str = "Topics";

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceCounts {
    pub open_sessions: f64,
    pub working_sessions: f64,
    pub active_tasks: f64,
    #[serde(default)]
    pub focus_project: Option<String>,
    #[serde(default)]
    pub external_sessions: Option<f64>,
    #[serde(default)]
    pub external_working: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PresenceLines {
    pub details: String,
    pub state: String,
}

/// `presenceProjectPhrase`. `"it"` speaks Italian, anything else English.
pub fn presence_project_phrase(project: &str, lang: &str) -> String {
    if lang == "it" { format!("su {project}") } else { format!("on {project}") }
}

fn idle(it: bool, n: f64) -> String {
    let (one, s) = (n == 1.0, number(n));
    match (it, one) {
        (true, true) => "1 chat aperta".into(),
        (true, false) => format!("{s} chat aperte"),
        (false, true) => "1 chat open".into(),
        (false, false) => format!("{s} chats open"),
    }
}

/// `presenceLines`.
pub fn presence_lines(counts: &PresenceCounts, lang: &str) -> PresenceLines {
    let it = lang == "it";
    let working = counts.working_sessions;
    let truthy = |n: Option<f64>| n.filter(|n| *n != 0.0 && !n.is_nan());
    let mut details = if working > 0.0 {
        let (w, n) = (number(working), number(counts.open_sessions));
        if it {
            format!("{w} al lavoro · {n} chat apert{}", if counts.open_sessions == 1.0 { "a" } else { "e" })
        } else {
            format!("{w} working · {n} chats open")
        }
    } else {
        idle(it, counts.open_sessions)
    };
    if let Some(external) = truthy(counts.external_sessions) {
        let n = number(external);
        let phrase = match truthy(counts.external_working) {
            Some(w) if it => format!("{} al lavoro fuori da Topics (su {n})", number(w)),
            Some(w) => format!("{} working outside Topics (of {n})", number(w)),
            None if it => if external == 1.0 { "1 fuori da Topics".into() } else { format!("{n} fuori da Topics") },
            None => if external == 1.0 { "1 outside Topics".into() } else { format!("{n} outside Topics") },
        };
        details = format!("{details} · {phrase}");
    }
    let tasks = counts.active_tasks;
    let state = if tasks > 0.0 {
        match (it, tasks == 1.0) {
            (true, true) => "1 task in corso".into(),
            (true, false) => format!("{} task in corso", number(tasks)),
            (false, true) => "1 task running".into(),
            (false, false) => format!("{} tasks running", number(tasks)),
        }
    } else if working > 0.0 || counts.external_working.unwrap_or(0.0) > 0.0 {
        PRESENCE_APP_NAME.into()
    } else if it {
        "Nessun agente al lavoro".into()
    } else {
        "No agent working".into()
    };
    PresenceLines { details, state }
}

/// `presenceSummary`: one line for the status bar, or nothing to say.
pub fn presence_summary(counts: &PresenceCounts, lang: &str) -> Option<String> {
    if counts.open_sessions <= 0.0 && counts.active_tasks <= 0.0 {
        return None;
    }
    let PresenceLines { details, state } = presence_lines(counts, lang);
    let mut pieces = vec![details];
    if state != PRESENCE_APP_NAME {
        pieces.push(state);
    }
    if let Some(project) = counts.focus_project.as_deref().filter(|p| !p.is_empty()) {
        pieces.push(presence_project_phrase(project, lang));
    }
    Some(pieces.join(" · "))
}
