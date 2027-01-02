//! A job whose work the channels service does (`jarvis-channels`). Topics keeps
//! its hour and starts a launcher, which gets on stdin the definition it carries
//! out: what was judged is what runs (PERMPOL-13).

use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;

/// Carries out the definition on its stdin.
pub const FIRE: &str = "job-fire";
/// Look the definition up when they start: nobody can say before what they will find.
pub const LOOK_UP: [&str; 2] = ["cron-run", "cron-esegui"];
/// The folder the service keeps its jobs and its configuration in.
pub const HOME_VAR: &str = "JARVIS_CHANNELS_HOME";
/// How a launcher says that the round was not done: no quota left, or the one before is still open.
const PUT_OFF: i64 = 75;
/// The launcher outlives the round it starts, as the channels ask when they create a job.
const MARGIN_SEC: i64 = 3900;
const LAUNCHER_SEC: i64 = 7500;

/// What the service reads of a definition, by part.
const JOB: [&str; 6] = ["id", "name", "schedule", "run", "deliver", "host"];
const COMMAND: [&str; 6] = ["kind", "argv", "cwd", "env", "timeoutSeconds", "input"];
const TURN: [&str; 4] = ["kind", "prompt", "agent", "model"];
const DELIVER: [&str; 3] = ["channel", "chat", "thread"];
/// Beside the definition, and without effect on what runs.
const NOTES: [&str; 2] = ["paused", "host_reason"];

fn run_fields(run: &Value) -> &'static [&'static str] {
    match run["kind"] == "agent" {
        true => &TURN,
        false => &COMMAND,
    }
}

fn only(value: &Value, fields: &[&str]) -> Value {
    let kept = value.as_object().into_iter().flatten().filter(|(k, v)| fields.contains(&k.as_str()) && !v.is_null());
    Value::Object(kept.map(|(k, v)| (k.clone(), v.clone())).collect::<Map<_, _>>())
}

/// Do these two do the same work and tell the same people? The name is a label, and the
/// hour is the one Topics keeps, judged when it is changed there.
pub fn same_work(one: &Value, other: &Value) -> bool {
    let work = |job: &Value| {
        let job = definition_of(job);
        ["id", "run", "deliver", "host"].map(|part| job[part].clone())
    };
    work(one) == work(other)
}

/// The definition with only what the service reads of it.
fn definition_of(job: &Value) -> Value {
    let mut out = only(job, &JOB);
    for (part, fields) in [("run", run_fields(&job["run"])), ("deliver", &DELIVER[..])] {
        if job[part].is_object() {
            out[part] = only(&job[part], fields);
        }
    }
    out
}

/// A field whose effect is not known here: whoever judges would not be told of it.
pub fn unknown_field(job: &Value) -> Option<String> {
    let parts = [(job, [&JOB[..], &NOTES[..]].concat()), (&job["run"], run_fields(&job["run"]).to_vec()), (&job["deliver"], DELIVER.to_vec())];
    parts.into_iter().find_map(|(part, known)| part.as_object()?.keys().find(|k| !known.contains(&k.as_str())).cloned())
}

/// The action of a job of the channels, made to carry this definition out in this folder.
pub fn fire(action: &Value, definition: &Value, folder: &str) -> Value {
    let mut definition = definition_of(definition);
    definition["paused"] = json!(false);
    let mut action = action.clone();
    if let Some(limit) = definition["run"]["timeoutSeconds"].as_i64() {
        action["timeoutSec"] = json!(limit.saturating_add(MARGIN_SEC).max(LAUNCHER_SEC));
    }
    action["argv"] = json!([action["argv"][0], FIRE]);
    action["stdin"] = json!(stringify(&definition));
    action["cwd"] = json!(folder);
    action
}

/// Does this action hand a definition to a launcher, whoever's program it is?
pub fn is_fire(action: &Value) -> bool {
    action["kind"] == "command" && action["argv"].as_array().is_some_and(|argv| argv.len() == 2 && argv[1] == FIRE)
}

/// Did this round end without being done? An error would alarm the person, and «ok» would lie.
pub fn put_off(action: &Value, exit_code: Option<i64>) -> bool {
    exit_code == Some(PUT_OFF) && is_fire(action)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written() -> Value {
        json!({ "id": "j", "name": "Morning", "paused": true, "host_reason": null, "schedule": { "kind": "every", "minutes": 5 },
            "run": { "kind": "agent", "prompt": "Read the notes", "model": null }, "deliver": null })
    }

    /// The service writes the notes and the empty fields of a job its own way: none of them is a change.
    #[test]
    fn two_definitions_that_do_the_same_work_are_the_same() {
        let action = json!({ "kind": "command", "argv": ["/opt/jc", "cron-run", "j"], "cwd": "/", "timeoutSec": 7500 });
        let fired = fire(&action, &written(), "/home/agent");
        assert_eq!((&fired["argv"], &fired["cwd"], &fired["timeoutSec"]), (&json!(["/opt/jc", "job-fire"]), &json!("/home/agent"), &json!(7500)));
        let carried: Value = serde_json::from_str(fired["stdin"].as_str().unwrap()).unwrap();
        assert_eq!(carried["paused"], false, "the launcher refuses a definition without it");
        assert!(same_work(&carried, &written()));
        let mut other = written();
        other["name"] = json!("Evening");
        other["schedule"] = json!({ "kind": "every", "minutes": 60 });
        assert!(same_work(&carried, &other));
        other["run"]["prompt"] = json!("Send the notes");
        assert!(!same_work(&carried, &other));
        let mut other = written();
        other["deliver"] = json!({ "channel": "c", "chat": "x" });
        assert!(!same_work(&carried, &other));
        other["run"] = json!({ "kind": "command", "argv": ["true"], "timeoutSeconds": 12_000 });
        assert_eq!(fire(&action, &other, "/")["timeoutSec"], 15_900);
    }

    #[test]
    fn a_field_nobody_knows_is_named() {
        assert_eq!(unknown_field(&written()), None);
        for (part, field) in [("run", "system"), ("deliver", "also")] {
            let mut job = written();
            job["deliver"] = json!({ "channel": "c", "chat": "x" });
            job[part][field] = json!("x");
            assert_eq!(unknown_field(&job).as_deref(), Some(field));
        }
    }
}
