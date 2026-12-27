//! `server/services/discord-activity.ts`, with the words of
//! `shared/presence-phrase.ts` it cannot do without.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::jsx;

const APP_NAME: &str = "Topics";
const MAX: usize = 128;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PresenceSnapshot {
    pub open_sessions: i64,
    pub working_sessions: i64,
    pub active_tasks: i64,
    pub focus_project: Option<String>,
    pub external_sessions: i64,
    pub external_working: i64,
    pub since: i64,
}

fn cut(s: &str) -> String {
    if jsx::len16(s) <= MAX {
        s.to_string()
    } else {
        format!("{}…", jsx::head16(s, MAX - 1))
    }
}

fn lines(s: &PresenceSnapshot, it: bool) -> (String, String) {
    let n = s.open_sessions;
    let w = s.working_sessions;
    let mut details = vec![match (w > 0, it) {
        (true, true) => format!("{w} al lavoro · {n} chat apert{}", if n == 1 { "a" } else { "e" }),
        (true, false) => format!("{w} working · {n} chats open"),
        (false, true) if n == 1 => "1 chat aperta".into(),
        (false, true) => format!("{n} chat aperte"),
        (false, false) if n == 1 => "1 chat open".into(),
        (false, false) => format!("{n} chats open"),
    }];
    let (e, ew) = (s.external_sessions, s.external_working);
    if e != 0 {
        details.push(match (ew != 0, it) {
            (true, true) => format!("{ew} al lavoro fuori da Topics (su {e})"),
            (true, false) => format!("{ew} working outside Topics (of {e})"),
            (false, true) => format!("{e} fuori da Topics"),
            (false, false) => format!("{e} outside Topics"),
        });
    }
    let t = s.active_tasks;
    let state = if t > 0 {
        match it {
            true if t == 1 => "1 task in corso".into(),
            true => format!("{t} task in corso"),
            false if t == 1 => "1 task running".into(),
            false => format!("{t} tasks running"),
        }
    } else if w > 0 || ew > 0 {
        APP_NAME.into()
    } else if it {
        "Nessun agente al lavoro".into() // allow-italian: the status Bun publishes
    } else {
        "No agent working".into()
    };
    (details.join(" · "), state)
}

/// The activity to publish, or `None` when there is nothing to say.
pub fn build_activity(s: &PresenceSnapshot, level: &str, lang: &str, image: Option<&str>) -> Option<Value> {
    if level != "minimal" && s.open_sessions <= 0 && s.active_tasks <= 0 {
        return None;
    }
    let it = lang == "it";
    let mut activity = serde_json::Map::new();
    if level == "minimal" {
        activity.insert("details".into(), json!(APP_NAME));
    } else {
        let (details, mut state) = lines(s, it);
        if level != "activity" {
            if let Some(project) = s.focus_project.as_deref().filter(|p| !p.is_empty()) {
                state = format!("{} {project}", if it { "su" } else { "on" });
            }
        }
        activity.insert("details".into(), json!(cut(&details)));
        activity.insert("state".into(), json!(cut(&state)));
    }
    activity.insert("timestamps".into(), json!({ "start": s.since.div_euclid(1000) }));
    if let Some(image) = image.filter(|i| !i.is_empty()) {
        activity.insert("assets".into(), json!({ "large_image": image, "large_text": APP_NAME }));
    }
    Some(Value::Object(activity))
}
