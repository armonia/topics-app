//! The operations of the parity test: each takes the inputs the TypeScript side
//! takes, with fake ports whose answers travel in the input. The git port here is
//! a plain `git` on the temporary repositories of the test.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::actions::{self, NotifyEvent};
use super::delivery::{deliver_push, DeliveryTarget};
use super::devices::{self, DeliverableSubscription, PushDeviceRow};
use super::transport::HttpTransport;
use super::triggers::{self, AnnounceFact, Question, SilenceableTopic, TurnEndFacts};
use super::webpush::VapidDetails;
use super::{land, log, service, settings};
use crate::api::{NotificationRecordInput, OutgoingPushPayload};
use crate::ports::{FinishedPhrases, GitOutput, HookOutput, LandedState, NotificationPorts, PrePushRunner, PushPorts, TurnWords};

struct Fake(Value);

impl TurnWords for Fake {
    fn notice_promises_resume(&self, _: &str) -> bool {
        self.0["promises"] == true
    }
    fn question_asks_human(&self, _: Option<&Question>) -> bool {
        self.0["asksHuman"] == true
    }
}

impl FinishedPhrases for Fake {
    fn default_phrases(&self) -> Vec<String> {
        strings(&self.0["defaults"])
    }
    fn parse_phrases(&self, raw: &str) -> Vec<String> {
        raw.split(['\n', ',']).map(|p| super::text::trim(p).to_lowercase()).filter(|p| !p.is_empty()).collect()
    }
}

impl NotificationPorts for Fake {
    fn is_topic_archived(&self, topic: &str) -> bool {
        strings(&self.0["archived"]).iter().any(|t| t == topic)
    }
    fn record_notification(&self, input: &NotificationRecordInput) -> Option<Value> {
        serde_json::to_value(input).ok()
    }
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

fn parse<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    serde_json::from_value(value.clone()).map_err(|e| e.to_string())
}

fn out(value: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

fn event<'a>(input: &Value, options: &'a mut Vec<String>) -> NotifyEvent<'a> {
    if input["kind"] == "parked" {
        return NotifyEvent::Parked;
    }
    let question = &input["question"];
    if question.is_null() {
        return NotifyEvent::ReviewReady { question: None };
    }
    *options = strings(&question["options"]);
    NotifyEvent::ReviewReady { question: Some(options) }
}

fn wait<T>(future: impl std::future::Future<Output = T>) -> Result<T, String> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
    Ok(runtime.block_on(future))
}

struct FakePush {
    input: Value,
    removed: Mutex<Vec<String>>,
}

impl PushPorts for FakePush {
    fn quiet_skip(&self, _: &str) -> bool {
        self.input["quiet"] == true
    }
    fn vapid_keys_path(&self) -> PathBuf {
        PathBuf::from(text(&self.input["keysPath"]))
    }
    fn legacy_vapid_keys_path(&self) -> Option<PathBuf> {
        self.input["legacy"].as_str().map(PathBuf::from)
    }
    fn vapid_subject(&self) -> Option<String> {
        self.input["subject"].as_str().map(str::to_string)
    }
    fn deliverable_subscriptions(&self) -> Result<Vec<DeliverableSubscription>, String> {
        let db = topics_server_core::rusqlite::Connection::open(text(&self.input["db"])).map_err(|e| e.to_string())?;
        devices::deliverable_subscriptions(&db).map_err(|e| e.to_string())
    }
    fn with_db(&self, work: &mut dyn FnMut(&topics_server_core::rusqlite::Connection)) -> bool {
        topics_server_core::rusqlite::Connection::open(text(&self.input["db"])).map(|db| work(&db)).is_ok()
    }
    fn remove_subscription(&self, endpoint: &str) {
        self.removed.lock().unwrap_or_else(|p| p.into_inner()).push(endpoint.into());
    }
    fn transport(&self) -> Arc<dyn super::delivery::PushTransport> {
        Arc::new(HttpTransport)
    }
}

pub(crate) struct LocalGit;

impl PrePushRunner for LocalGit {
    fn git(&self, cwd: &Path, args: &[&str], _: Duration, identity: bool) -> GitOutput {
        let mut command = Command::new("git");
        command.arg("-C").arg(cwd);
        if identity {
            command.args(["-c", "user.name=parity", "-c", "user.email=parity@example.com"]);
        }
        match command.args(args).output() {
            Ok(o) => GitOutput { code: o.status.code().unwrap_or(1), stdout: String::from_utf8_lossy(&o.stdout).into(), stderr: String::from_utf8_lossy(&o.stderr).into() },
            Err(e) => GitOutput { code: 1, stdout: String::new(), stderr: e.to_string() },
        }
    }
    fn hook(&self, cwd: &Path, argv: &[String], stdin: &str, _: Duration) -> HookOutput {
        let failed = |e: std::io::Error| HookOutput { spawn_failed: true, exit_code: None, stderr: String::new(), spawn_error: Some(e.to_string()) };
        let Some((program, args)) = argv.split_first() else { return failed(std::io::Error::other("empty argv")) };
        let child = Command::new(program).args(args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn();
        let mut child = match child {
            Ok(child) => child,
            Err(e) => return failed(e),
        };
        if let Some(mut pipe) = child.stdin.take() {
            // A hook may exit without reading what it was given.
            let _ = pipe.write_all(stdin.as_bytes());
        }
        match child.wait_with_output() {
            Ok(o) => HookOutput { spawn_failed: false, exit_code: o.status.code(), stderr: String::from_utf8_lossy(&o.stderr).into(), spawn_error: None },
            Err(e) => failed(e),
        }
    }
}

struct FakeLanded<'a>(&'a Value);

impl LandedState for FakeLanded<'_> {
    fn published_main_ref(&self, _: &Path) -> String {
        "origin/main".into()
    }
    fn commit_is_ancestor(&self, _: &Path, commit: &str, _: &str) -> Option<bool> {
        self.0["ancestors"][commit].as_bool()
    }
    fn has_landed_merge(&self, _: &Path, task: &str, _: &str) -> bool {
        self.0["merges"][task] == true
    }
}

/// Parity driver: one operation of this area, on JSON input.
pub fn drive(op: &str, input: &Value) -> Result<Value, String> {
    let fake = || Fake(input.clone());
    match op {
        "announce" => out(triggers::build_announcement(&fake(), &parse::<AnnounceFact>(&input["fact"])?)),
        "classify" => out(triggers::classify_turn_end(&fake(), &parse::<TurnEndFacts>(&input["end"])?)),
        "silenced" => {
            let topic: Option<SilenceableTopic> = parse(&input["topic"])?;
            Ok(json!(triggers::is_topic_silenced(topic.as_ref(), &strings(&input["muted"]))))
        }
        "parseInput" => out(log::parse_notification_input(&input["raw"])),
        "targetUrl" => Ok(json!([log::notification_target_url(input["kind"].as_str(), input["id"].as_str()), log::default_notification_group_key(input["kind"].as_str(), input["id"].as_str())])),
        "record" => out(log::record_notification_row(&fake(), &parse::<NotificationRecordInput>(&input["row"])?)),
        "actions" => {
            let mut options = Vec::new();
            out(actions::build_notify_action_bundle(&event(&input["event"], &mut options), text(&input["projectId"]), text(&input["taskId"])))
        }
        "decode" => out(actions::decode_notify_action(text(&input["id"]))),
        "boardPath" => Ok(json!(actions::is_board_action_path(text(&input["path"])))),
        "pauseBundle" => out(actions::project_pause_action_bundle(text(&input["projectId"]))),
        "label" => Ok(json!(devices::device_label_from_user_agent(input["ua"].as_str()))),
        "whenOpen" => Ok(json!(input["value"].as_str().and_then(devices::parse_when_open))),
        "deviceView" => out(devices::to_device_view(&parse::<PushDeviceRow>(&input["row"])?, input["thisId"].as_str())),
        "recipients" => {
            let ports = FakePush { input: input.clone(), removed: Mutex::default() };
            out(ports.deliverable_subscriptions()?)
        }
        "dockCount" => Ok(json!(settings::resolve_dock_count(input["settings"].as_object().unwrap_or(&Default::default())))),
        "seenAfter" => {
            let hours = settings::resolve_finished_seen_after_hours(input["settings"].as_object().unwrap_or(&Default::default()));
            Ok(json!(hours))
        }
        "phrases" => out(settings::resolve_finished_session_phrases(&fake(), input["settings"].as_object().unwrap_or(&Default::default()))?),
        "vapid" => {
            let legacy = input["legacy"].as_str().map(PathBuf::from);
            let keys = service::load_vapid(Path::new(text(&input["keysPath"])), legacy.as_deref(), text(&input["subject"]))?;
            out(keys)
        }
        "deliver" => {
            let targets = input["targets"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|t| DeliveryTarget {
                            endpoint: text(&t["endpoint"]).into(),
                            keys_p256dh: text(&t["keys_p256dh"]).into(),
                            keys_auth: text(&t["keys_auth"]).into(),
                            body: text(&t["body"]).into(),
                            label: t["label"].as_str().map(str::to_string),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let vapid = &input["vapid"];
            let vapid = VapidDetails { subject: text(&vapid["subject"]).into(), public_key: text(&vapid["publicKey"]).into(), private_key: text(&vapid["privateKey"]).into() };
            let (lines, gone) = (Mutex::new(Vec::new()), Mutex::new(Vec::new()));
            let summary = wait(deliver_push(
                targets,
                text(&input["tag"]),
                &vapid,
                Arc::new(HttpTransport),
                topics_server_core::js::now_ms() / 1000,
                &|endpoint| gone.lock().unwrap_or_else(|p| p.into_inner()).push(endpoint.to_string()),
                &|line| lines.lock().unwrap_or_else(|p| p.into_inner()).push(line),
            ))?;
            Ok(json!({ "summary": summary, "lines": lines.into_inner().unwrap_or_default(), "gone": gone.into_inner().unwrap_or_default() }))
        }
        "send" => {
            let ports = Arc::new(FakePush { input: input.clone(), removed: Mutex::default() });
            let push = service::PushService::new(ports.clone());
            let payload: OutgoingPushPayload = parse(&input["payload"])?;
            let notice = input["noticeType"].as_str().and_then(crate::notices::types::NoticeType::parse).unwrap_or(crate::notices::types::NoticeType::Finished);
            let summary = wait(push.send_notice(notice, payload, None))??;
            let removed = ports.removed.lock().unwrap_or_else(|p| p.into_inner()).clone();
            Ok(json!({ "summary": summary, "removed": removed }))
        }
        "verdict" => out(land::pre_push_verdict(&LocalGit, Path::new(text(&input["cwd"])), text(&input["base"]), text(&input["sha"]))),
        "mergeRefused" => Ok(json!(land::merge_message_refused(&LocalGit, Path::new(text(&input["cwd"])), text(&input["parent"]), text(&input["message"])))),
        "neutralize" => Ok(json!(land::neutralize_refused_merge_message(&LocalGit, Path::new(text(&input["cwd"])), text(&input["neutral"])))),
        "settle" => {
            let cards: Vec<land::UnpushedCard> = input["cards"]
                .as_array()
                .map(|a| a.iter().map(|c| land::UnpushedCard { id: text(&c["id"]).into(), delivery_commit: c["deliveryCommit"].as_str().map(str::to_string) }).collect())
                .unwrap_or_default();
            let mut calls = Vec::new();
            let counts = land::settle_unpushed_cards(&FakeLanded(input), Path::new("."), &cards, &mut |card, landed| calls.push(json!([card.id, landed])));
            Ok(json!({ "counts": counts, "calls": calls }))
        }
        _ => Err(format!("unknown operation {op}")),
    }
}
