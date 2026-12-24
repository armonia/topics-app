//! `shared/task-attempt.ts`: one of the parallel runs of a card.

use serde::{Deserialize, Serialize};

pub const ATTEMPT_STATES: [&str; 5] = ["running", "delivered", "failed", "selected", "discarded"];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskAttempt {
    pub id: String,
    pub task_id: String,
    pub idx: i64,
    pub topic_id: Option<String>,
    pub worktree_id: Option<String>,
    pub branch: Option<String>,
    pub model: Option<String>,
    pub state: String,
    pub commit: Option<String>,
    pub files_changed: Option<i64>,
    pub insertions: Option<i64>,
    pub deletions: Option<i64>,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub agent_ms: i64,
    pub agent_tokens: i64,
    pub created_at: String,
    pub ended_at: Option<String>,
    pub selected_at: Option<String>,
}

fn filled(v: &Option<String>) -> Option<&str> {
    v.as_deref().filter(|s| !s.is_empty())
}

pub fn attempt_has_work(a: &TaskAttempt) -> bool {
    filled(&a.commit).is_some() && a.files_changed.unwrap_or(0) > 0
}

pub fn format_attempt_stat(a: &TaskAttempt) -> String {
    if a.state == "running" {
        return "in corso…".into();
    }
    if !attempt_has_work(a) {
        return filled(&a.error).map_or_else(|| "nessuna modifica".into(), |e| format!("nessuna modifica ({e})"));
    }
    format!("{} file · +{} −{}", a.files_changed.unwrap_or(0), a.insertions.unwrap_or(0), a.deletions.unwrap_or(0))
}

pub fn format_fanout_comment(attempts: &[TaskAttempt]) -> String {
    let mut ordered: Vec<&TaskAttempt> = attempts.iter().collect();
    ordered.sort_by_key(|a| a.idx);
    let total = ordered.len();
    let with_work = ordered.iter().filter(|a| attempt_has_work(a)).count();
    let mut lines = vec![if with_work == 0 {
        format!("Fan-out chiuso: {total} tentativi, **nessuno ha prodotto modifiche**.")
    } else {
        format!("Fan-out chiuso: {total} tentativi, {with_work} con modifiche. Scegli quale tenere. Gli altri (worktree e branch) vengono ripuliti.")
    }];
    for a in ordered {
        lines.push(String::new());
        let first = format!("**Tentativo {}** · {}", a.idx, format_attempt_stat(a));
        lines.push(match filled(&a.branch) {
            Some(branch) => format!("{first} · `{branch}`"),
            None => first,
        });
        if let Some(summary) = filled(&a.summary) {
            lines.push(format!("> {}", summary.replace('\n', "\n> ")));
        } else if let Some(error) = filled(&a.error).filter(|_| a.state == "failed") {
            lines.push(format!("> _fallito: {error}_"));
        }
    }
    lines.join("\n")
}
