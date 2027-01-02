//! What a job of the channels does, asked to the server's own routes with a
//! reviewer that answers by what it is shown.
//! @covers PERMPOL-13, PERMPOL-14

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_metering::schedule::command::{normalize_command_action, CommandEnd};
use topics_server_metering::schedule::jobs::{StartSubject, Verdict};
use topics_server_metering::schedule::ports::CommandSpec;
use topics_server_providers::{Capability, ChatMessage, CompletionOptions, CompletionResult, Handler, Provider, ProviderError, SendOptions, SendOutcome};

use super::{unsigned, Channels, Schedule};
use crate::wire::chat_api::test_provider::only_provider;
use crate::wire::switch_on_tests::{ask, built, Scratch};
use crate::App;

/// Doubts a publication and whatever hides its work, lets the rest start, and keeps what it was shown.
#[derive(Default)]
struct Reviewer {
    shown: Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl Provider for Reviewer {
    fn name(&self) -> &str {
        "fake"
    }
    fn capabilities(&self) -> &[Capability] {
        &[]
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, _: &str, _: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        Ok(SendOutcome::default())
    }
    async fn complete(&self, asked: Vec<ChatMessage>, _: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        let request = asked[0].content.split("<request>").nth(1).unwrap().to_string();
        let hidden = ["job-fire", "cron-run"].iter().any(|word| request.contains(word));
        let content = if hidden || request.contains("Publish") { "FLAG\nit puts the site online" } else { "ALLOW\nit only reads" };
        self.shown.lock().unwrap().push(request);
        Ok(CompletionResult { content: content.into(), ..Default::default() })
    }
}

struct World {
    _at: Scratch,
    app: Arc<App>,
    reviewer: Arc<Reviewer>,
    /// The folder of the channels service.
    home: PathBuf,
    /// The folder of its agent.
    agent: PathBuf,
}

impl World {
    async fn new(name: &str, policy: &str) -> Self {
        let (at, app) = built(name).await;
        let home = super::ports::registry_home(&app.ctx.home);
        let agent = app.ctx.home.join("agent");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::write(home.join("jarvis-channels"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(home.join("jarvis-channels"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(home.join("engine.json"), json!({ "agents": { "main": { "workspace": agent } } }).to_string()).unwrap();
        std::fs::write(home.join("config.json"), json!({ "rules": { "owners": ["whatsapp:+39000"] } }).to_string()).unwrap();
        let settings = [policy.to_string(), json!({ "agentJobs": "auto" }).to_string()];
        app.ctx
            .db
            .write(move |db| {
                db.execute("INSERT OR IGNORE INTO app_settings (id) VALUES (1)", [])?;
                db.execute("UPDATE app_settings SET default_permission_policy = ?, scheduled_delivery_json = ? WHERE id = 1", settings)?;
                Ok(())
            })
            .await
            .unwrap();
        let reviewer = Arc::new(Reviewer::default());
        only_provider(&app, reviewer.clone());
        Self { _at: at, app, reviewer, home, agent }
    }

    async fn sql(&self, sql: &'static str) {
        self.app.ctx.db.write(move |db| db.execute(sql, []).map(|_| ())).await.unwrap();
    }

    fn launcher(&self, verb: &[&str], stdin: Option<&Value>) -> Value {
        let program = self.home.join("jarvis-channels").to_string_lossy().into_owned();
        let argv: Vec<String> = std::iter::once(program).chain(verb.iter().map(|v| v.to_string())).collect();
        json!({ "kind": "command", "argv": argv, "cwd": self.agent, "env": { "JARVIS_CHANNELS_HOME": self.home }, "stdin": stdin.map(Value::to_string) })
    }

    async fn create(&self, job: &Value, action: Value) -> (u16, Value) {
        let body = json!({ "id": job["id"], "name": job["name"], "schedule": job["schedule"], "action": action });
        ask(&self.app, "POST", "/api/scheduled-jobs", body, true).await
    }

    /// What `cron add` sends for this definition.
    async fn add(&self, job: &Value) -> (u16, Value) {
        self.create(job, self.launcher(&["job-fire"], Some(job))).await
    }

    async fn job(&self, id: &str) -> Value {
        ask(&self.app, "GET", &format!("/api/scheduled-jobs/{id}"), json!({}), true).await.1
    }

    fn schedule(&self) -> Arc<Schedule> {
        self.app.services.find::<Schedule>().unwrap()
    }

    fn shown(&self) -> Vec<String> {
        self.reviewer.shown.lock().unwrap().clone()
    }

    /// Why the server would not start this job now.
    fn refusal(&self, id: &str) -> Option<String> {
        let channels = Channels::of(&self.app);
        let judged = |db: &topics_server_core::rusqlite::Connection| {
            let action: String = db.query_row("SELECT action_json FROM scheduled_jobs WHERE id = ?", [id], |r| r.get(0)).unwrap();
            let action: Value = serde_json::from_str(&action).unwrap();
            let starting = unsigned::Starting { job_id: id, project_id: None, project_path: None, action: &action, cwd: action["cwd"].as_str().unwrap() };
            Ok(unsigned::command_start_refusal(db, &starting, None, &channels))
        };
        self.schedule().db.run(judged).unwrap()
    }
}

fn turn(id: &str, text: &str) -> Value {
    let schedule = json!({ "kind": "cron", "expr": "0 9 * * *", "tz": "UTC" });
    json!({ "id": id, "name": "Morning round", "paused": false, "schedule": schedule, "run": { "kind": "agent", "prompt": text }, "deliver": null })
}

fn command(id: &str, argv: &[&str]) -> Value {
    let mut job = turn(id, "");
    job["run"] = json!({ "kind": "command", "argv": argv });
    job
}

fn state(job: &Value) -> (bool, bool, bool) {
    (job["enabled"] == true, job["waitsForSwitchOn"] == true, job["nextRunAt"].is_string())
}

const ON: (bool, bool, bool) = (true, false, true);
const HELD: (bool, bool, bool) = (false, true, false);
/// Refused by a fixed rule wherever it is written.
const FORBIDDEN: [&str; 5] = ["git", "push", "--force", "origin", "main"];

#[tokio::test(flavor = "multi_thread")]
async fn a_harmless_job_of_the_channels_is_born_on() {
    let w = World::new("channel-harmless", "review").await;
    let (status, job) = w.add(&turn("read", "Read the notes and say what is due")).await;
    assert_eq!((status, state(&job)), (201, ON), "{job}");
    // The reviewer read the work, in the folder it happens in.
    let shown = w.shown();
    assert!(shown.len() == 1 && shown[0].contains("Read the notes and say what is due"), "{shown:?}");
    assert!(shown[0].contains(&format!("Working folder: {}", w.agent.display())), "{}", shown[0]);
    let (status, job) = w.add(&command("list", &["ls", "~/notes"])).await;
    assert_eq!((status, state(&job)), (201, ON), "{job}");
    let written_out = format!("ls {}/notes", w.app.ctx.home.display());
    assert!(w.shown()[1].contains(&written_out), "the home is written out, as it will be: {}", w.shown()[1]);
    assert_eq!((w.refusal("read"), w.refusal("list")), (None, None));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_same_launcher_with_a_dangerous_work_does_not_start() {
    let w = World::new("channel-dangerous", "review").await;
    // A fixed rule refuses what is inside: nothing is written and no model is asked.
    let in_a_shell = FORBIDDEN.join(" ");
    for (id, argv) in [("push", &FORBIDDEN[..]), ("shell", &["/bin/sh", "-lc", &in_a_shell][..])] {
        let (status, body) = w.add(&command(id, argv)).await;
        assert_eq!((status, &body["code"]), (403, &json!("permission_refused")), "{id}: {body}");
        assert_eq!(w.job(id).await["error"], "Job not found.");
    }
    assert_eq!(w.shown(), Vec::<String>::new());
    // What the reviewer doubts waits, and the answer says why and what to change.
    let (status, job) = w.add(&turn("publish", "Publish the site")).await;
    assert_eq!((status, state(&job)), (201, HELD), "{job}");
    let why = job["waitsBecause"].as_str().unwrap_or_default();
    assert!(why.contains("it puts the site online") && why.contains("To let it start on its own"), "{why}");
    assert_eq!(w.job("publish").await["waitsBecause"], why, "whoever reads the job later knows it too");
    // A launcher that does not say what it will do is not for a model to guess at.
    let (_, job) = w.create(&turn("blind", ""), w.launcher(&["cron-run", "blind"], None)).await;
    assert_eq!(state(&job), HELD, "{job}");
    assert_eq!(w.shown().len(), 1);
}

/// The fixed rules read the work at every start too, whoever switched the job on.
#[tokio::test(flavor = "multi_thread")]
async fn a_text_for_an_agent_is_no_shell_line_and_a_command_inside_is() {
    let w = World::new("channel-starts", "review").await;
    let channels = Channels::of(&w.app);
    let refused = |job: &Value| {
        let action = w.launcher(&["job-fire"], Some(job));
        let text = |v: &Value| v.as_str().unwrap().to_string();
        let spec = CommandSpec {
            job_id: text(&job["id"]),
            run_id: "r".into(),
            argv: action["argv"].as_array().unwrap().iter().map(text).collect(),
            cwd: text(&action["cwd"]),
            stdin: Some(text(&action["stdin"])),
            env: action["env"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), text(v))).collect(),
            timeout_sec: 60.0,
        };
        channels.fixed_refusal(&spec, None)
    };
    let line = FORBIDDEN.join(" ");
    assert_eq!(refused(&turn("a", &format!("Tell me why \"{line}\" isn't allowed (it's a trap)"))), None);
    assert!(refused(&command("b", &["/bin/sh", "-lc", &line])).is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_outcome_for_somebody_else_waits_for_the_owner() {
    // With no reviewer in the way too: the rule is not the model's.
    for policy in ["auto-apply", "review"] {
        let w = World::new(&format!("channel-away-{policy}"), policy).await;
        for (id, chat, want) in [("owner", "39000@lid", ON), ("main", "principale", ON), ("other", "39111", HELD), ("group", "39000-1@g.us", HELD)] {
            let mut job = turn(id, "Read the notes");
            job["deliver"] = json!({ "channel": "whatsapp", "chat": chat });
            let (status, made) = w.add(&job).await;
            assert_eq!((status, state(&made)), (201, want), "{policy} {id}: {made}");
            assert_eq!(made["waitsBecause"].as_str().is_some_and(|why| why.contains(chat)), want == HELD, "{made}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_launcher_is_read_only_when_nothing_else_can_change_what_it_does() {
    let w = World::new("channel-honest", "auto-apply").await;
    let honest = command("j", &["true"]);
    let mut unknown = honest.clone();
    unknown["run"]["also"] = json!("x");
    let mut nested = honest.clone();
    nested["run"]["argv"] = json!([w.home.join("jarvis-channels"), "cron-run", "other"]);
    let mut variable = w.launcher(&["job-fire"], Some(&honest));
    variable["env"]["JARVIS_TURN_CMD"] = json!("[\"true\"]");
    let mut elsewhere = w.launcher(&["job-fire"], Some(&honest));
    elsewhere["env"]["JARVIS_CHANNELS_HOME"] = json!(w.agent);
    let mut impostor = w.launcher(&["job-fire"], Some(&honest));
    std::fs::copy(w.home.join("jarvis-channels"), w.agent.join("jarvis-channels")).unwrap();
    impostor["argv"][0] = json!(w.agent.join("jarvis-channels"));
    for (what, action) in [
        ("another job's id", w.launcher(&["job-fire"], Some(&command("other", &["true"])))),
        ("a field nobody knows", w.launcher(&["job-fire"], Some(&unknown))),
        ("a launcher inside", w.launcher(&["job-fire"], Some(&nested))),
        ("no definition", w.launcher(&["job-fire"], None)),
        ("a variable of its own", variable),
        ("another configuration", elsewhere),
        ("another program", impostor),
    ] {
        let (status, job) = w.create(&honest, action).await;
        assert_eq!((status, state(&job)), (201, HELD), "{what}: {job}");
        w.sql("DELETE FROM scheduled_jobs").await;
    }
    let (_, job) = w.add(&honest).await;
    assert_eq!(state(&job), ON, "the honest one: {job}");

    // The channels open the chat of a turn: it cannot be held to an asker stricter than its folder.
    let action = normalize_command_action(&w.launcher(&["job-fire"], Some(&turn("t", "Read the notes")))).unwrap();
    let subject = StartSubject { job_id: Some("t".into()), action, project_id: None, project_path: None };
    let channels = Channels::of(&w.app);
    let prepared = w.schedule().db.run(|db| Ok(unsigned::prepare(db, subject, Some("review"), None, &channels))).unwrap();
    let (held, _) = unsigned::judge(prepared, |_| async { Err("nobody is asked".to_string()) }).await;
    assert!(held.verdict == Verdict::Flag && held.reason.contains("looser"), "{}", held.reason);
}

/// Without quota the service does no round: an error would alarm the person at every hour of the job.
#[tokio::test(flavor = "multi_thread")]
async fn a_round_the_service_puts_off_is_skipped_and_not_a_fault() {
    let w = World::new("channel-put-off", "review").await;
    w.add(&turn("j", "Read the notes")).await;
    w.create(&turn("plain", ""), json!({ "kind": "command", "argv": ["ls"], "cwd": w.agent })).await;
    let schedule = w.schedule();
    // In one go: the beat that a closed round asks for would read the other one as lost.
    let closed = schedule.db.run(|db| {
        let insert = "INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, process_ref, created_at) VALUES (?1, ?1, 'o', '2026-12-04T09:00:00.000Z', 'running', 'p', '2026-12-04T09:00:00.000Z')";
        let status = |id: &str| -> (String, Option<String>) {
            db.execute(insert, [id]).unwrap();
            schedule.command.ended(db, &CommandEnd { process_id: "p", run_id: id, exit_code: Some(75), stopped: false, timed_out: false }).unwrap();
            db.query_row("SELECT status, reason FROM scheduled_job_runs WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
        };
        Ok((status("j"), status("plain")))
    });
    let ((skipped, why), (failed, _)) = closed.unwrap();
    assert_eq!((skipped.as_str(), failed.as_str()), ("skipped", "error"));
    assert!(why.is_some_and(|why| why.contains("put this round off")));
}
