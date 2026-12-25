//! What a channel says while Topics is slowing work to keep its computer cool (`GET /api/machine/heat`).
//!
//! Silence is the rule. Who is waiting for an answer is told nothing: the only time at hand is the end of the heaviest
//! compile, maybe of another project, so any promise would be false. The owner is written to once per episode, only when the
//! remedies have not been enough for ten minutes. The choice is made in the app: the channel speaks to Topics with the
//! agents' credential, which the server rightly refuses for it, so a channel offers none. Where others can read, the line
//! only says that a choice waits in the app.
use serde_json::Value;
use std::path::Path;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Heat {
    pub level: i64,
    /// When the current episode began, ms from the epoch.
    pub since: Option<i64>,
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

const IN_THE_APP: &str = "Serve una tua scelta. È nell'app.";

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
    Some(format!("{head} {weighs}\n{IN_THE_APP}"))
}

/// What the owner reads where others can read too: no reason, no work.
pub fn owner_call(heat: &Heat, fallback_name: Option<&str>) -> Option<String> {
    heat.stuck_since?;
    Some(match heat.owner_name.as_deref().or(fallback_name) {
        Some(name) => format!("{name}, serve una tua scelta. È nell'app."),
        None => IN_THE_APP.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hot() -> Heat {
        Heat { level: 3, since: Some(0), job: Some("swift-build".into()), project: Some("arm-tracker".into()), machine: "Mac".into(), ..Heat::default() }
    }

    #[test]
    fn who_waits_is_never_told_a_time() {
        // The phrases are split so that this test does not find itself.
        let promise = concat!("La risposta ", "arriva");
        for (file, source) in [("heat.rs", include_str!("heat.rs")), ("turn.rs", include_str!("turn.rs")), ("tick.rs", include_str!("tick.rs"))] {
            assert!(!source.contains(promise), "{file} promises when an answer comes");
        }
    }

    #[test]
    fn a_channel_offers_no_choice_it_cannot_carry() {
        let text = owner_alert(&Heat { stuck_since: Some(1), ..hot() }, 720_000).unwrap();
        assert_eq!(text, "Mac carico da 12 minuti. Pesa swift-build di arm-tracker.\nServe una tua scelta. È nell'app.");
        // The app's two buttons are not words a channel reads: the route refuses the channel's credential.
        for source in [include_str!("turn.rs"), include_str!("launch.rs")] {
            assert!(!source.contains(concat!("/api/machine/heat/", "choice")) && !source.contains(concat!("heat_", "choice")));
        }
    }

    #[test]
    fn the_owner_is_asked_only_when_stuck_and_others_read_no_reason() {
        assert_eq!(owner_alert(&hot(), 720_000), None);
        let stuck = Heat { stuck_since: Some(1), ..hot() };
        assert_eq!(owner_call(&stuck, Some("Ada")).unwrap(), "Ada, serve una tua scelta. È nell'app.");
        assert_eq!(owner_call(&Heat { owner_name: Some("Dora".into()), ..stuck.clone() }, Some("Ada")).unwrap(), "Dora, serve una tua scelta. È nell'app.");
    }

    #[test]
    fn reads_the_answer_of_topics() {
        let v = serde_json::json!({"level": 2, "since": 1, "resumeAt": null, "stuckSince": 5, "cause": {"name": "tsc", "project": null}, "machine": "Mac", "ownerName": "Ada"});
        assert_eq!(parse(&v), Some(Heat { level: 2, since: Some(1), stuck_since: Some(5), job: Some("tsc".into()), project: None, machine: "Mac".into(), owner_name: Some("Ada".into()) }));
    }
}
