//! What a channel says while Topics is slowing work to keep its computer cool (`GET /api/machine/heat`).
//!
//! Silence is the rule. A person who is waiting, and can feel it, gets ONE short line with the time the answer comes by, and
//! only when Topics has a true estimate. Nobody but the owner, alone in their own chat, reads about the computer or the work.
//! The owner is written to once per episode, only when the remedies have not been enough for ten minutes, with a choice;
//! where others can read, the line only says that a choice waits in the app.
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
    /// When the current episode began, ms from the epoch.
    pub since: Option<i64>,
    /// When the heavy work is expected to end, ms from the epoch.
    pub resume_at: Option<i64>,
    /// When the remedies stopped being enough.
    pub stuck_since: Option<i64>,
    /// The work that weighs most, and its project.
    pub job: Option<String>,
    pub project: Option<String>,
    pub machine: String,
    /// The owner's name in Topics' settings.
    pub owner_name: Option<String>,
}

pub fn parse(v: &Value) -> Option<Heat> {
    let text = |v: &Value| v.as_str().map(str::to_string);
    Some(Heat {
        level: v["level"].as_i64()?,
        since: v["since"].as_i64(),
        resume_at: v["resumeAt"].as_i64(),
        stuck_since: v["stuckSince"].as_i64(),
        job: text(&v["cause"]["name"]),
        project: text(&v["cause"]["project"]),
        machine: v["machine"].as_str().unwrap_or("computer").to_string(),
        owner_name: text(&v["ownerName"]),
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

/// The line for who is waiting. The same for everyone: it says when, never why.
pub fn delay_note(heat: &Heat, now: i64) -> Option<String> {
    if heat.level == 0 {
        return None;
    }
    let at = clock(heat.resume_at.filter(|at| *at > now)?)?;
    Some(format!("La risposta arriva entro le {at}."))
}

/// The one message to the owner, alone in their chat, when the remedies have not been enough.
pub fn owner_alert(heat: &Heat, now: i64) -> Option<String> {
    heat.stuck_since?;
    let minutes = ((now - heat.since.unwrap_or(now) + 30_000) / 60_000).max(1);
    let mut machine = heat.machine.clone();
    if let Some(first) = machine.get_mut(0..1) {
        first.make_ascii_uppercase();
    }
    let head = format!("{machine} carico da {minutes} minuti.");
    let Some(job) = &heat.job else { return Some(head) };
    let weighs = match &heat.project {
        Some(project) => format!("Pesa {job} di {project}."),
        None => format!("Pesa {job}."),
    };
    Some(format!("{head} {weighs}\nRispondi «{PAUSE}» o «{LEAVE}»."))
}

/// What the owner reads where others can read too: no reason, no work.
pub fn owner_call(heat: &Heat, fallback_name: Option<&str>) -> Option<String> {
    heat.stuck_since?;
    Some(match heat.owner_name.as_deref().or(fallback_name) {
        Some(name) => format!("{name}, serve una tua scelta. È nell'app."),
        None => "Serve una tua scelta. È nell'app.".to_string(),
    })
}

const PAUSE: &str = "Metti in pausa";
const LEAVE: &str = "Lascia";

/// The owner's answer to the alert, when the whole message is one of the two choices.
pub fn choice_of(text: &str) -> Option<&'static str> {
    let said = text.trim().trim_matches(|c| c == '«' || c == '»' || c == '.' || c == '!').trim().to_lowercase();
    if said == PAUSE.to_lowercase() {
        Some("pause")
    } else if said == LEAVE.to_lowercase() {
        Some("leave")
    } else {
        None
    }
}

/// Said back to the owner. `None`: Topics did not take it, and the message goes on as a normal one.
pub fn choice_reply(choice: &str, answer: &Value) -> Option<String> {
    if answer["ok"] != true {
        return None;
    }
    Some(if choice == "pause" { "Messo in pausa. Riprende da solo quando il carico scende." } else { "Lo lascio andare." }.to_string())
}

/// Runs beside a person's turn and says the delay at most once. The caller drops it when the answer is ready.
pub async fn watch_delay<R, F>(felt: Duration, every: Duration, mut read: R, say: impl FnOnce(String))
where
    R: FnMut() -> F,
    F: Future<Output = Option<Heat>>,
{
    tokio::time::sleep(felt).await;
    loop {
        let now = chrono::Utc::now().timestamp_millis();
        if let Some(text) = read().await.and_then(|heat| delay_note(&heat, now)) {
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
        Heat { level: 3, since: Some(0), resume_at: Some(later), job: Some("swift-build".into()), project: Some("arm-tracker".into()), machine: "Mac".into(), ..Heat::default() }
    }

    /// The turn takes `turn`, the wait is felt after 40 ms.
    async fn said(turn: u64, heat: Heat) -> Vec<String> {
        let out = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&out);
        let watch = watch_delay(Duration::from_millis(40), Duration::from_millis(10), move || std::future::ready(Some(heat.clone())), move |t| sink.lock().unwrap().push(t));
        tokio::select! {
            _ = async { watch.await; std::future::pending::<()>().await } => {}
            _ = tokio::time::sleep(Duration::from_millis(turn)) => {}
        }
        let lines = out.lock().unwrap().clone();
        lines
    }

    #[tokio::test]
    async fn a_short_wait_says_nothing_and_a_long_one_says_it_once() {
        assert!(said(10, hot()).await.is_empty());
        assert_eq!(said(200, hot()).await.len(), 1);
    }

    #[tokio::test]
    async fn who_waits_reads_only_when_the_answer_comes() {
        let line = said(200, hot()).await.remove(0);
        assert!(line.starts_with("La risposta arriva entro le "), "{line}");
        for word in ["Mac", "caric", "agent", "swift", "arm-tracker", "Topics"] {
            assert!(!line.contains(word), "{line}");
        }
    }

    #[test]
    fn no_true_estimate_no_message() {
        assert_eq!(delay_note(&Heat { resume_at: None, ..hot() }, 0), None);
        assert_eq!(delay_note(&Heat { level: 0, ..hot() }, 0), None);
    }

    #[test]
    fn the_owner_is_asked_only_when_stuck_and_others_read_no_reason() {
        assert_eq!(owner_alert(&hot(), 720_000), None);
        let stuck = Heat { stuck_since: Some(1), ..hot() };
        assert_eq!(owner_alert(&stuck, 720_000).unwrap(), "Mac carico da 12 minuti. Pesa swift-build di arm-tracker.\nRispondi «Metti in pausa» o «Lascia».");
        assert_eq!(owner_call(&stuck, Some("Ada")).unwrap(), "Ada, serve una tua scelta. È nell'app.");
        assert_eq!(owner_call(&Heat { owner_name: Some("Dora".into()), ..stuck.clone() }, Some("Ada")).unwrap(), "Dora, serve una tua scelta. È nell'app.");
    }

    #[test]
    fn only_the_bare_choice_is_an_answer() {
        assert_eq!(choice_of(" «Metti in pausa» "), Some("pause"));
        assert_eq!(choice_of("lascia."), Some("leave"));
        assert_eq!(choice_of("lascia stare la card e fai il resto"), None);
        assert_eq!(choice_reply("pause", &serde_json::json!({"ok": false})), None);
    }

    #[test]
    fn reads_the_answer_of_topics() {
        let v = serde_json::json!({"level": 2, "since": 1, "resumeAt": null, "stuckSince": 5, "cause": {"name": "tsc", "project": null}, "machine": "Mac", "ownerName": "Ada"});
        assert_eq!(parse(&v), Some(Heat { level: 2, since: Some(1), resume_at: None, stuck_since: Some(5), job: Some("tsc".into()), project: None, machine: "Mac".into(), owner_name: Some("Ada".into()) }));
    }
}
