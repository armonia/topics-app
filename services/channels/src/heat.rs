//! What a channel says while Topics is slowing work to keep its computer cool (`GET /api/machine/heat`).
//!
//! Silence is the rule. A person who is waiting, and can feel it, gets ONE short line with when the answer comes, and only
//! when Topics has a true estimate. Clients and third parties never read about the computer, its load or the agents; the
//! work is named only to the owner, alone in their own chat. The owner is written to once per episode, and only when the
//! remedies have not been enough for ten minutes.
use serde_json::Value;
use std::future::Future;
use std::path::Path;
use std::time::Duration;

/// How long an answer takes before the wait is felt.
pub const DELAY_FELT: Duration = Duration::from_secs(4 * 60);
/// How often the reading is asked again once the wait is felt.
pub const ASK_EVERY: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Heat {
    pub level: i64,
    /// When the heavy work is expected to end, ms from the epoch.
    pub resume_at: Option<i64>,
    /// When the remedies stopped being enough.
    pub stuck_since: Option<i64>,
    /// The work that weighs most, as a person reads it.
    pub cause: Option<String>,
    pub machine: String,
}

pub fn parse(v: &Value) -> Option<Heat> {
    let cause = v["cause"]["name"].as_str().map(|name| match v["cause"]["project"].as_str() {
        Some(project) => format!("{name} di {project}"),
        None => name.to_string(),
    });
    Some(Heat {
        level: v["level"].as_i64()?,
        resume_at: v["resumeAt"].as_i64(),
        stuck_since: v["stuckSince"].as_i64(),
        cause,
        machine: v["machine"].as_str().unwrap_or("computer").to_string(),
    })
}

/// The reading of the Topics this instance talks to; None when it is off, old or silent.
pub fn read(home: &Path) -> Option<Heat> {
    let base = crate::engine::topics_base_checked(home).ok()?;
    let (code, v) = crate::engine::call(&crate::engine::http(3), "GET", &format!("{base}/api/machine/heat"), None).ok()?;
    if code == 200 { parse(&v) } else { None }
}

fn clock(ms: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms).map(|t| t.with_timezone(&chrono::Local).format("%H:%M").to_string())
}

/// The line for who is waiting. `owner_alone`: the owner in a private chat, who may read what weighs.
pub fn delay_note(heat: &Heat, now: i64, owner_alone: bool) -> Option<String> {
    if heat.level == 0 {
        return None;
    }
    let at = clock(heat.resume_at.filter(|at| *at > now)?)?;
    Some(match (&heat.cause, owner_alone) {
        (Some(cause), true) => format!("La risposta arriva verso le {at}: il {} è molto carico per {cause}.", heat.machine),
        _ => format!("La risposta arriva verso le {at}."),
    })
}

/// The one message to the owner when the remedies have not been enough, with the work and a choice.
pub fn owner_alert(heat: &Heat) -> Option<String> {
    heat.stuck_since?;
    let cause = heat.cause.as_deref().unwrap_or("un lavoro che non riesco a nominare");
    Some(format!(
        "Il {} resta molto carico da oltre 10 minuti, anche dopo averlo rallentato. Pesa di più {cause}. Lo metto in pausa o lo lascio finire?",
        heat.machine
    ))
}

/// Runs beside a person's turn and says the delay at most once. The caller drops it when the answer is ready.
pub async fn watch_delay<R, F>(felt: Duration, every: Duration, mut read: R, owner_alone: bool, say: impl FnOnce(String))
where
    R: FnMut() -> F,
    F: Future<Output = Option<Heat>>,
{
    tokio::time::sleep(felt).await;
    loop {
        let now = chrono::Utc::now().timestamp_millis();
        if let Some(text) = read().await.and_then(|heat| delay_note(&heat, now, owner_alone)) {
            say(text);
            return;
        }
        tokio::time::sleep(every).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn hot() -> Heat {
        let later = chrono::Utc::now().timestamp_millis() + 600_000;
        Heat { level: 3, resume_at: Some(later), stuck_since: None, cause: Some("swift-build di arm-tracker".into()), machine: "Mac".into() }
    }

    /// The turn takes `turn`, the wait is felt after 40 ms.
    async fn said(turn: u64, heat: Heat, owner_alone: bool) -> Vec<String> {
        let out = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&out);
        let watch = watch_delay(Duration::from_millis(40), Duration::from_millis(10), move || std::future::ready(Some(heat.clone())), owner_alone, move |t| sink.lock().unwrap().push(t));
        tokio::select! {
            _ = async { watch.await; std::future::pending::<()>().await } => {}
            _ = tokio::time::sleep(Duration::from_millis(turn)) => {}
        }
        let lines = out.lock().unwrap().clone();
        lines
    }

    #[tokio::test]
    async fn a_short_wait_says_nothing_and_a_long_one_says_it_once() {
        assert!(said(10, hot(), false).await.is_empty());
        assert_eq!(said(200, hot(), false).await.len(), 1);
    }

    #[tokio::test]
    async fn a_client_reads_only_when_the_answer_comes() {
        let line = said(200, hot(), false).await.remove(0);
        for word in ["Mac", "caric", "agent", "swift", "arm-tracker", "Topics"] {
            assert!(!line.contains(word), "{line}");
        }
        assert!(said(200, hot(), true).await[0].contains("swift-build di arm-tracker"));
    }

    #[test]
    fn no_true_estimate_no_message_and_the_alert_only_when_stuck() {
        assert_eq!(delay_note(&Heat { resume_at: None, ..hot() }, 0, true), None);
        assert_eq!(delay_note(&Heat { level: 0, ..hot() }, 0, true), None);
        assert_eq!(owner_alert(&hot()), None);
        assert!(owner_alert(&Heat { stuck_since: Some(1), ..hot() }).unwrap().contains("swift-build di arm-tracker"));
    }

    #[test]
    fn reads_the_answer_of_topics() {
        let v = serde_json::json!({"level": 2, "resumeAt": null, "stuckSince": 5, "cause": {"name": "tsc", "project": null}, "machine": "Mac"});
        assert_eq!(parse(&v), Some(Heat { level: 2, resume_at: None, stuck_since: Some(5), cause: Some("tsc".into()), machine: "Mac".into() }));
    }
}
