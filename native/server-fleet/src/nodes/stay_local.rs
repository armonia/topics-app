//! The decision behind a permanent "this Mac only" pin, and the sweep that
//! applies it (`services/stay-local-sweep.ts`). `tasks` and `task_comments` are
//! the tasks slice's: writes go through [`PinWriter`].

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use topics_server_core::rusqlite::{self, Connection};

use crate::nodes::jsval::{iso_time, now_ms, uuid_v4};
use crate::ports::nodes::PinWriter;

/// Names this Mac's own features, not just its paths.
static MAC_ONLY_WORK: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i-u)\btray\b|\bmenu ?bar\b|\bsystray\b|\bhub\b|:3360\b|\blaunchd\b|\blaunchagents\b|\blaunchctl\b|\bdock\b|\bkeychain\b|\bfinder\b").ok()
});

pub const STAY_LOCAL_CLEARED_PREFIX: &str = "Pin «solo Mac» tolto:";

pub const PERMANENT_PINS_SQL: &str = "SELECT id, text, description FROM tasks WHERE stay_local = 1 AND stay_local_until IS NULL";

/// Permanent pins on a card that is only waiting and has no node run open.
pub fn sweepable_pins_sql() -> String {
    format!("{PERMANENT_PINS_SQL} AND status IN ('todo', 'backlog') AND COALESCE(node_run_open, 0) = 0 AND COALESCE(archived, 0) = 0")
}

#[derive(Debug, Clone, Default)]
pub struct PinComment {
    pub kind: Option<String>,
    pub content: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum StayLocalVerdict {
    Keep,
    Drop,
}

/// The word of this Mac's own features the text names (`stayLocalMatch`, after the paths).
pub fn mac_only_word(text: &str) -> Option<String> {
    MAC_ONLY_WORK.as_ref()?.find(text).map(|m| m.as_str().to_string())
}

/// `names_mac_only_paths` is the dispatcher's own test on the text.
pub fn classify_stay_local(text: &str, description: &str, names_mac_only_paths: bool) -> StayLocalVerdict {
    let haystack = format!("{text}\n{description}");
    if names_mac_only_paths || mac_only_word(&haystack).is_some() {
        StayLocalVerdict::Keep
    } else {
        StayLocalVerdict::Drop
    }
}

/// `dispatcher`, `person` or `unknown`.
pub fn classify_origin(comments: &[PinComment]) -> &'static str {
    let service = || comments.iter().filter(|c| c.kind.as_deref() == Some("service"));
    if service().any(|c| c.content.contains("usa file che stanno solo su questo Mac")) {
        "dispatcher"
    } else if service().any(|c| c.content.starts_with("«Solo Mac», senza scadenza:")) {
        "person"
    } else {
        "unknown"
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StayLocalDecision {
    /// `keep` or `clear`.
    pub verdict: &'static str,
    pub reason: String,
}

pub fn decide_stay_local(verdict: StayLocalVerdict, comments: &[PinComment]) -> StayLocalDecision {
    let origin = match classify_origin(comments) {
        "dispatcher" => "pin messo dal dispatcher",
        "person" => "pin messo da una persona",
        _ => "non si sa chi abbia messo il pin",
    };
    match verdict {
        StayLocalVerdict::Keep => StayLocalDecision {
            verdict: "keep",
            reason: format!("Pin «solo Mac» tenuto: il testo nomina qualcosa che sta solo su questo Mac ({origin})."),
        },
        StayLocalVerdict::Drop => StayLocalDecision {
            verdict: "clear",
            reason: format!("{STAY_LOCAL_CLEARED_PREFIX} il testo non nomina niente che stia solo su questo Mac ({origin}). Rimettilo con un clic se serve."),
        },
    }
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct StayLocalSweep {
    pub scanned: usize,
    pub kept: usize,
    pub cleared: usize,
    pub skipped: usize,
}

/// One pass. A pin a person set is never lifted.
pub fn run_stay_local_sweep(db: &Connection, writer: &impl PinWriter) -> rusqlite::Result<StayLocalSweep> {
    let rows: Vec<(String, Option<String>, Option<String>)> = db
        .prepare(&sweepable_pins_sql())?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut result = StayLocalSweep { scanned: rows.len(), ..Default::default() };
    for (id, text, description) in rows {
        let comments: Vec<PinComment> = db
            .prepare("SELECT kind, content FROM task_comments WHERE task_id = ? ORDER BY created_at ASC")?
            .query_map([&id], |r| Ok(PinComment { kind: r.get(0)?, content: r.get::<_, Option<String>>(1)?.unwrap_or_default() }))?
            .collect::<rusqlite::Result<_>>()?;
        let decided = comments.iter().any(|c| c.content.starts_with(STAY_LOCAL_CLEARED_PREFIX));
        if decided || classify_origin(&comments) == "person" {
            result.skipped += 1;
            continue;
        }
        let (text, description) = (text.unwrap_or_default(), description.unwrap_or_default());
        let paths = writer.names_mac_only_paths(&text, &description);
        let decision = decide_stay_local(classify_stay_local(&text, &description, paths), &comments);
        if decision.verdict == "keep" {
            result.kept += 1;
            continue;
        }
        let stamp = iso_time(now_ms());
        writer.clear_pin(&id, &stamp)?;
        writer.add_service_comment(&uuid_v4(), &id, &decision.reason, &stamp)?;
        result.cleared += 1;
        writer.cleared(&id);
    }
    Ok(result)
}
