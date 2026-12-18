// Traduce i cron di OpenClaw (`openclaw cron list --json`) nei nostri job. Solo definizioni, mai token.
// Tutto esce in pausa: molti mandano mail, fatture e inviti veri, si accendono solo all'aggancio.

use crate::cron::{Job, Run, Schedule};
use crate::runlog::Deliver;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcJob {
    pub id: String,
    pub name: String,
    pub enabled: Option<bool>,
    pub effective_agent_id: Option<String>,
    #[serde(default)]
    pub schedule: OcSchedule,
    #[serde(default)]
    pub payload: OcPayload,
    #[serde(default)]
    pub delivery: OcDelivery,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcSchedule {
    pub kind: Option<String>,
    pub expr: Option<String>,
    pub tz: Option<String>,
    pub every_ms: Option<u64>,
    pub at: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcPayload {
    pub kind: Option<String>,
    pub argv: Option<Vec<String>>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
    pub timeout_seconds: Option<u64>,
    pub input: Option<String>,
    pub message: Option<String>,
    pub model: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct OcDelivery {
    pub mode: Option<String>,
    pub channel: Option<String>,
    pub to: Option<serde_json::Value>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Skipped {
    #[serde(rename = "name", alias = "nome")]
    pub name_text: String,
    #[serde(rename = "reason", alias = "motivo")]
    pub reason_text: String,
}

fn schedule(s: &OcSchedule, now: DateTime<Utc>) -> Result<Schedule, String> {
    match (s.kind.as_deref(), s) {
        (Some("every"), OcSchedule { every_ms: Some(ms), .. }) => Ok(Schedule::Every { minutes: ((*ms as f64 / 60_000.0).round() as u64).max(1) }),
        (Some("cron"), OcSchedule { expr: Some(e), .. }) => Ok(Schedule::Cron { expr: e.clone(), tz: s.tz.clone() }),
        (Some("at"), OcSchedule { at: Some(at), .. }) => match DateTime::parse_from_rfc3339(at) {
            Ok(t) if t.with_timezone(&Utc) > now => Ok(Schedule::At { at: at.clone() }),
            Ok(_) => Err("scadenza passata".into()),
            Err(e) => Err(format!("data illeggibile {e}")),
        },
        (k, _) => Err(format!("schedule sconosciuta {}", k.unwrap_or("-"))),
    }
}

// «last» di OpenClaw non ha equivalente: va alla chat principale, che si fissa all'aggancio.
fn deliver(d: &OcDelivery) -> Option<Deliver> {
    if d.mode.as_deref() != Some("announce") {
        return None;
    }
    let channel = match d.channel.as_deref() {
        None | Some("last") => "whatsapp".to_string(),
        Some(c) => c.to_string(),
    };
    let to = match &d.to {
        Some(serde_json::Value::String(s)) if !s.is_empty() => s.clone(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        _ => return Some(Deliver { channel, chat: "principale".into(), thread: None }),
    };
    let mut chat = to.rsplit(':').next().unwrap_or("").to_string();
    if channel == "whatsapp" {
        chat = chat.trim_start_matches('+').to_string();
    }
    Some(Deliver { channel, chat, thread: None })
}

pub fn migrate(jobs: Vec<OcJob>, now: DateTime<Utc>) -> (Vec<Job>, Vec<Skipped>) {
    let (mut out, mut skipped) = (vec![], vec![]);
    for j in jobs {
        let skip = |reason_text: String| Skipped { name_text: j.name.clone(), reason_text };
        if j.enabled == Some(false) {
            skipped.push(skip("spento su OpenClaw".into()));
            continue;
        }
        let p = &j.payload;
        if p.kind.as_deref() == Some("heartbeat") {
            skipped.push(skip("battito interno di OpenClaw".into()));
            continue;
        }
        let s = match schedule(&j.schedule, now) {
            Ok(s) => s,
            Err(e) => {
                skipped.push(skip(e));
                continue;
            }
        };
        let run = match (p.kind.as_deref(), &p.argv) {
            (Some("command"), Some(argv)) if !argv.is_empty() => Run::Command {
                argv: argv.clone(),
                cwd: p.cwd.clone(),
                env: p.env.clone().unwrap_or_default(),
                timeout_seconds: p.timeout_seconds,
                input: p.input.clone(),
            },
            (Some("agentTurn"), _) => Run::Agent { prompt: p.message.clone().unwrap_or_default(), agent: j.effective_agent_id.clone(), model: p.model.clone() },
            (k, _) => {
                skipped.push(skip(format!("tipo sconosciuto {}", k.unwrap_or("-"))));
                continue;
            }
        };
        out.push(Job { id: j.id.clone(), name: j.name.clone(), paused: true, schedule: s, run, deliver: deliver(&j.delivery), host: None, host_reason: None });
    }
    (out, skipped)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(v: serde_json::Value) -> OcJob {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn pauses_everything_and_skips_heartbeat_and_past_deadlines() {
        let jobs = vec![
            // tz-fixed: test
            job(serde_json::json!({"id":"a","name":"fatture","schedule":{"kind":"cron","expr":"0 9 1 * *","tz":"Europe/Rome"},"payload":{"kind":"command","argv":["x"]},"delivery":{"mode":"announce","channel":"whatsapp","to":"+39333"}})),
            job(serde_json::json!({"id":"b","name":"brief","schedule":{"kind":"every","everyMs":300000},"payload":{"kind":"agentTurn","message":"m"},"delivery":{"mode":"announce","channel":"discord","to":"channel:42"},"effectiveAgentId":"gtm"})),
            job(serde_json::json!({"id":"c","name":"ultimo","schedule":{"kind":"every","everyMs":60000},"payload":{"kind":"command","argv":["y"]},"delivery":{"mode":"announce","channel":"last"}})),
            job(serde_json::json!({"id":"d","name":"battito","schedule":{"kind":"every","everyMs":60000},"payload":{"kind":"heartbeat"}})),
            job(serde_json::json!({"id":"e","name":"vecchio","schedule":{"kind":"at","at":"2020-01-01T00:00:00Z"},"payload":{"kind":"command","argv":["z"]}})),
        ];
        let (out, skipped) = migrate(jobs, Utc::now());
        assert!(out.iter().all(|j| j.paused));
        let d: Vec<_> = out.iter().map(|j| j.deliver.clone().unwrap()).map(|d| (d.channel, d.chat)).collect();
        let want = [("whatsapp", "39333"), ("discord", "42"), ("whatsapp", "principale")];
        assert_eq!(d, want.map(|(a, b)| (a.to_string(), b.to_string())));
        assert_eq!(out[1].run, Run::Agent { prompt: "m".into(), agent: Some("gtm".into()), model: None });
        assert_eq!(skipped.iter().map(|s| s.name_text.as_str()).collect::<Vec<_>>(), ["battito", "vecchio"]);
    }
}
