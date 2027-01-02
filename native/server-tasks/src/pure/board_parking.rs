//! `shared/board-parking.ts`: the notes of a parked card, its action labels and
//! who is working a subtask.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use super::board_base::is_agent_working;
use super::js_text::{collapse_spaces, days_in_month, pattern, trim, utc_ms};

pub const HUMAN_AUTHOR: &str = "user";
pub const NOTE_STOPPED_BY_HUMAN: &str = "Fermato da te: agent interrotto. Rimetti il task in Todo per ripartire.";
pub const NOTE_UNQUEUED_BY_HUMAN: &str = "Tolto dalla coda da te: nessun agent era ancora partito. Rimetti il task in Todo per ripartire.";
pub const NOTE_ARCHIVED_BY_HUMAN: &str = "Archiviato da te mentre l'agent lavorava: turno interrotto.";
pub const PARKED_REQUEUE_NOTE_LIKE: &str = "%sottotask rimessi in coda.%";
pub const TURN_ERROR_PREFIX: &str = "\u{26a0}\u{fe0f}";
pub const WAIT_STREAK_CAP: i64 = 6;
pub const WAIT_SERIES_MAX_MS: i64 = 4 * 60 * 60 * 1000;
const WAIT_UNTIL_STALE_MS: i64 = 60 * 24 * 60 * 60 * 1000;
pub const WAIT_UNTIL_MAX_MINUTES: i64 = 14 * 24 * 60;

pub const PLAN_APPROVE_LABEL: &str = "Approva il piano";
pub const PLAN_REVISE_LABEL: &str = "Da rivedere";
pub const LAND_ACTION_LABEL: &str = "Landa su main";
pub const PUBLISH_ACTION_LABEL: &str = "Landa e pubblica";
pub const REQUEUE_PARKED_LABEL: &str = "Rimetti in coda i sottotask";
pub const ARCHIVE_PARKED_LABEL: &str = "Archivia i sottotask";
pub const TAKE_OVER_PARKED_LABEL: &str = "La prendo in mano io";
pub const PROMOTE_PARKED_LABEL: &str = "Promuovi i sottotask a task";

/// `decision`: `requeue`, `archive` or `promote`.
pub fn note_parked_children_resolved(decision: &str, count: i64) -> String {
    match decision {
        "requeue" => format!("Sbloccato: {count} sottotask rimessi in coda. Torno in coda anch'io e riparto quando hanno finito."),
        "promote" => format!("Sbloccato: {count} sottotask promossi a task indipendenti. Li serve la coda, non io: torno in coda anch'io."),
        _ => format!("Sbloccato: {count} sottotask archiviati. Torno in coda: non c'è più niente ad aspettarmi."),
    }
}

pub fn is_machine_note(content: &str) -> bool {
    static PARKED: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"^Sbloccato: [0-9]+ sottotask (?:rimessi in coda|archiviati|promossi a task indipendenti)\."));
    let text = trim(content);
    text == NOTE_STOPPED_BY_HUMAN || text == NOTE_UNQUEUED_BY_HUMAN || text == NOTE_ARCHIVED_BY_HUMAN || PARKED.is_match(text)
}

pub fn wait_reason_key(reason: &str) -> String {
    static NUMBER: LazyLock<Regex> = LazyLock::new(|| pattern("[0-9]+(?:[/.:-][0-9]+)*"));
    trim(&collapse_spaces(&NUMBER.replace_all(&reason.to_lowercase(), "#"))).to_string()
}

/// The date a wait reason names, when it is in the future.
pub fn parse_wait_until(reason: &str, now_ms: i64) -> Option<i64> {
    static DATE: LazyLock<Regex> = LazyLock::new(|| {
        // `fino al`, `fino a`, `dal`, `dopo il`, `entro il`, `al`, in either case.
        let words = "[fF][iI][nN][oO][{S}]+[aA][lL]|[fF][iI][nN][oO][{S}]+[aA]|[dD][aA][lL]|[dD][oO][pP][oO][{S}]+[iI][lL]|[eE][nN][tT][rR][oO][{S}]+[iI][lL]|[aA][lL]";
        let date = r"(?:([0-9]{1,2})/([0-9]{1,2})(?:/([0-9]{2,4}))?|([0-9]{1,2})\.([0-9]{1,2})\.([0-9]{4}))";
        pattern(&format!(r"(?-u:\b)(?:{words})[{{S}}]+{date}"))
    });
    let mut from = 0;
    let m = loop {
        let m = DATE.captures_at(reason, from)?;
        let all = m.get(0)?;
        // The lookahead `(?![\d./])`: every shorter match of the same start fails it too.
        if !reason[all.end()..].starts_with(|c: char| c.is_ascii_digit() || c == '.' || c == '/') {
            break m;
        }
        from = all.start() + 1;
    };
    let number = |a: usize, b: usize| m.get(a).or_else(|| m.get(b)).and_then(|g| g.as_str().parse::<i64>().ok());
    let (day, month) = (number(1, 4)?, number(2, 5)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let this_year = year_of(now_ms);
    let stated = number(3, 6);
    let mut year = stated.unwrap_or(this_year);
    if year < 100 {
        year += 2000;
    }
    if day > days_in_month(year, month) {
        return None;
    }
    let mut at = utc_ms(year, month, day);
    if stated.is_none() && at <= now_ms {
        if now_ms - at < WAIT_UNTIL_STALE_MS || day > days_in_month(this_year + 1, month) {
            return None;
        }
        at = utc_ms(this_year + 1, month, day);
    }
    (at > now_ms).then_some(at)
}

fn year_of(ms: i64) -> i64 {
    let iso = topics_server_core::js::iso_time(ms);
    iso.get(..4).and_then(|y| y.parse().ok()).unwrap_or(1970)
}

/// A label without what decorates it: letters and single spaces, lower case.
pub fn normalize_action_label(s: &str) -> String {
    static OTHER: LazyLock<Regex> = LazyLock::new(|| pattern(r"[^\p{L}{S}]"));
    trim(&collapse_spaces(&OTHER.replace_all(s, " "))).to_lowercase()
}

fn is_label(text: Option<&str>, label: &str) -> bool {
    text.is_some_and(|t| !t.is_empty() && normalize_action_label(t) == normalize_action_label(label))
}

pub fn has_plan_approve_option<S: AsRef<str>>(options: &[S]) -> bool {
    let want = normalize_action_label(PLAN_APPROVE_LABEL);
    options.iter().any(|o| normalize_action_label(o.as_ref()) == want)
}

pub fn is_land_action_label(text: Option<&str>) -> bool {
    is_label(text, LAND_ACTION_LABEL)
}
pub fn is_publish_action_label(text: Option<&str>) -> bool {
    is_label(text, PUBLISH_ACTION_LABEL)
}
pub fn is_requeue_parked_label(text: Option<&str>) -> bool {
    is_label(text, REQUEUE_PARKED_LABEL)
}
pub fn is_archive_parked_label(text: Option<&str>) -> bool {
    is_label(text, ARCHIVE_PARKED_LABEL)
}
pub fn is_take_over_parked_label(text: Option<&str>) -> bool {
    is_label(text, TAKE_OVER_PARKED_LABEL)
}
pub fn is_promote_parked_label(text: Option<&str>) -> bool {
    is_label(text, PROMOTE_PARKED_LABEL)
}
/// Every reply the board runs itself. A new label joins this list, and the rules
/// and tests that walk it cover it.
pub const BOARD_ACTION_LABELS: [&str; 6] =
    [LAND_ACTION_LABEL, PUBLISH_ACTION_LABEL, REQUEUE_PARKED_LABEL, ARCHIVE_PARKED_LABEL, TAKE_OVER_PARKED_LABEL, PROMOTE_PARKED_LABEL];

pub fn is_board_action_label(text: Option<&str>) -> bool {
    BOARD_ACTION_LABELS.iter().any(|label| is_label(text, label))
}

/// Is one of these answers an order the server carries out itself: the approval of a plan, or an action of the board? What
/// offers one is a plan or a delivery, not a question to read in a list. Told by the very comparison that runs the order:
/// words that only resemble one («Landa su main dopo la prova») order nothing.
pub fn offers_server_order<S: AsRef<str>>(options: &[S]) -> bool {
    has_plan_approve_option(options) || options.iter().any(|o| is_board_action_label(Some(o.as_ref())))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AncestorAtWork {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SubtaskWork {
    ParentTurn { ancestor: AncestorAtWork },
    Unattended,
}

/// The fields of a card or of one of its ancestors that decide who works it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkRow {
    pub id: String,
    pub text: String,
    pub status: String,
    pub parent_task_id: Option<String>,
    pub assigned_topic_id: Option<String>,
    pub dispatch_state: Option<String>,
    pub archived: bool,
}

pub fn is_ancestor_at_work(a: &WorkRow) -> bool {
    !a.archived && a.status == "in_progress" && is_agent_working(a.dispatch_state.as_deref())
}

pub fn is_unattributed_subtask(t: &WorkRow) -> bool {
    let none = |v: &Option<String>| v.as_deref().unwrap_or("").is_empty();
    t.status == "in_progress" && !none(&t.parent_task_id) && none(&t.assigned_topic_id) && none(&t.dispatch_state)
}

pub fn derive_subtask_work(task: &WorkRow, ancestors: &[WorkRow]) -> Option<SubtaskWork> {
    if !is_unattributed_subtask(task) {
        return None;
    }
    Some(match ancestors.iter().find(|a| is_ancestor_at_work(a)) {
        Some(a) => SubtaskWork::ParentTurn { ancestor: AncestorAtWork { id: a.id.clone(), text: a.text.clone() } },
        None => SubtaskWork::Unattended,
    })
}
