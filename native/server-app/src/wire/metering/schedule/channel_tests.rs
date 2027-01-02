//! What a job of the channels does, asked to the server's own routes with a
//! reviewer that answers by what it is shown.
//! @covers PERMPOL-13, PERMPOL-14

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_metering::schedule::command::{normalize_command_action, CommandEnd};
use topics_server_metering::schedule::jobs::{StartSubject, Verdict};
use topics_server_metering::schedule::ports::CommandSpec;
use topics_server_providers::{Capability, ChatMessage, CompletionOptions, CompletionResult, Handler, Provider, ProviderError, SendOptions, SendOutcome};

use super::channel_settle::settle;
use super::{unsigned, Channels, Schedule};
use crate::wire::chat_api::test_provider::only_provider;
use crate::wire::switch_on_tests::{ask, built, Scratch};
use crate::App;

/// Doubts a publication and whatever hides its work, lets the rest start, and keeps what it was shown.
#[derive(Default)]
struct Reviewer {
    shown: Mutex<Vec<String>>,
    silent: AtomicBool,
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
        if self.silent.load(Ordering::SeqCst) {
            return Ok(CompletionResult { error: Some("out of quota".into()), ..Default::default() });
        }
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
        std::fs::write(home.join("config.json"), json!({ "rules": { "owners": ["whatsapp:+39000", "discord:900"] } }).to_string()).unwrap();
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

    /// The jobs file of the service, as `cron add` and `cron edit` leave it.
    fn write(&self, jobs: &[Value]) {
        let text = Value::from(jobs.to_vec()).to_string();
        std::fs::write(self.home.join("jobs.json"), text).unwrap();
    }

    /// What the service sends to Topics. It keeps the definition paused, or it would run from there too.
    fn launcher(&self, verb: &[&str], job: Option<&Value>) -> Value {
        let stdin = job.map(|job| {
            let mut job = job.clone();
            job["paused"] = json!(false);
            job.to_string()
        });
        let program = self.home.join("jarvis-channels").to_string_lossy().into_owned();
        let argv: Vec<String> = std::iter::once(program).chain(verb.iter().map(|v| v.to_string())).collect();
        json!({ "kind": "command", "argv": argv, "cwd": self.agent, "env": { "JARVIS_CHANNELS_HOME": self.home }, "stdin": stdin })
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

    async fn settle(&self) {
        settle(self.schedule()).await;
    }

    /// The server started again: what it kept in memory is gone.
    async fn restart(&self) {
        *self.schedule().channel_jobs.lock().await = Default::default();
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
    json!({ "id": id, "name": "Morning round", "paused": true, "schedule": schedule, "run": { "kind": "agent", "prompt": text }, "deliver": null })
}

fn command(id: &str, argv: &[&str]) -> Value {
    let mut job = turn(id, "");
    job["run"] = json!({ "kind": "command", "argv": argv });
    job
}

/// `cron edit --name --cron`: the work is the same.
fn relabelled(job: &Value) -> Value {
    let mut job = job.clone();
    job["name"] = json!("Evening round");
    job["schedule"]["expr"] = json!("0 20 * * *");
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
async fn a_work_changed_after_it_was_judged_is_judged_again() {
    let w = World::new("channel-changed", "review").await;
    let job = turn("j", "Read the notes");
    w.add(&job).await;
    w.write(std::slice::from_ref(&job));
    w.settle().await;
    assert_eq!((state(&w.job("j").await), w.shown().len()), (ON, 1), "as it was judged: nobody is asked again");
    w.write(&[relabelled(&job)]);
    w.settle().await;
    assert_eq!((state(&w.job("j").await), w.shown().len()), (ON, 1), "the same work with another name and hour");

    // `cron edit --message`, which tells Topics nothing. A round at work is let finish first.
    w.write(&[turn("j", "Publish the notes")]);
    w.sql("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES ('r', 'j', 'r', '2026-12-04T09:00:00.000Z', 'running', '2026-12-04T09:00:00.000Z')").await;
    w.settle().await;
    assert_eq!((state(&w.job("j").await), w.shown().len()), (ON, 1));
    w.sql("UPDATE scheduled_job_runs SET status = 'ok'").await;
    w.restart().await;
    w.settle().await;
    let held = w.job("j").await;
    assert_eq!((state(&held), w.shown().len()), (HELD, 2), "{held}");
    assert!(held["action"]["stdin"].as_str().unwrap().contains("Publish the notes"), "{held}");
    w.restart().await;
    w.settle().await;
    assert_eq!(w.shown().len(), 2, "each text is judged once");

    // The agent writes it again, harmless this time.
    w.write(&[turn("j", "Read the other notes")]);
    w.settle().await;
    assert_eq!(state(&w.job("j").await), ON);
    assert_eq!(w.refusal("j"), None);
    // A forbidden command stops the job: neither it nor the one before it runs.
    w.write(&[command("j", &FORBIDDEN)]);
    w.settle().await;
    assert_eq!(state(&w.job("j").await), HELD);

    // What is stored is what was judged, or it does not start.
    w.add(&turn("k", "Read the notes")).await;
    w.sql("UPDATE scheduled_jobs SET action_json = replace(action_json, 'Read', 'Publish') WHERE id = 'k'").await;
    assert!(w.refusal("k").is_some_and(|why| why.contains("changed")));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_outcome_for_somebody_else_waits_for_the_owner() {
    let to = |channel: &str, chat: &str, thread: Option<&str>| match thread {
        Some(thread) => json!({ "channel": channel, "chat": chat, "thread": thread }),
        None => json!({ "channel": channel, "chat": chat }),
    };
    // With no reviewer in the way too: the rule is not the model's.
    for policy in ["auto-apply", "review"] {
        let w = World::new(&format!("channel-away-{policy}"), policy).await;
        w.sql("UPDATE app_settings SET scheduled_delivery_json = '{\"agentJobs\":\"auto\",\"owner\":{\"channel\":\"discord\",\"chat\":\"700\",\"thread\":\"701\"}}'").await;
        for (id, deliver, want) in [
            ("owner", to("whatsapp", "39000@lid", None), ON),
            ("main", to("whatsapp", "principale", None), ON),
            ("other", to("whatsapp", "39111", None), HELD),
            ("group", to("whatsapp", "39000@g.us", None), HELD),
            ("private", to("discord", "user:900", None), ON),
            ("other-private", to("discord", "user:901", None), HELD),
            // The number of a person names no channel: whose it is cannot be told.
            ("bare", to("discord", "900", None), HELD),
            // On Discord the thread is the place, and the chat beside it is not read.
            ("thread-elsewhere", to("discord", "user:900", Some("555")), HELD),
            ("thread-private", to("discord", "user:900", Some("user:901")), HELD),
            ("main-thread", to("discord", "principale", Some("555")), HELD),
            ("owner-thread", to("whatsapp", "39000", Some("555")), HELD),
            // What the person wrote in Topics is theirs as a whole.
            ("written", to("discord:work", "700", Some("701")), ON),
            ("written-chat", to("discord", "700", None), HELD),
            ("written-thread", to("discord", "700", Some("702")), HELD),
        ] {
            let mut job = turn(id, "Read the notes");
            job["deliver"] = deliver.clone();
            let (status, made) = w.add(&job).await;
            assert_eq!((status, state(&made)), (201, want), "{policy} {id}: {made}");
            let named = deliver["thread"].as_str().or(deliver["chat"].as_str()).unwrap();
            assert_eq!(made["waitsBecause"].as_str().is_some_and(|why| why.contains(named)), want == HELD, "{made}");
        }
    }
}

/// From `/`, where the launcher used to start, the general policy was in force: a folder of the
/// service cannot take the reviewer away.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_with_no_reviewer_lets_no_job_start_unjudged() {
    let w = World::new("channel-loose-folder", "review").await;
    let folder = w.agent.to_string_lossy().into_owned();
    let insert = "INSERT INTO projects (id, name, slug, path, permission_policy, created_at, updated_at) VALUES ('loose', 'loose', 'loose', ?, 'yolo', 'x', 'x')";
    w.app.ctx.db.write(move |db| db.execute(insert, [folder]).map(|_| ())).await.unwrap();
    // The chat of a turn is opened by the channels in that folder, where no command is reviewed.
    let (_, job) = w.add(&turn("turn", "Read the notes")).await;
    assert!(state(&job) == HELD && job["waitsBecause"].as_str().is_some_and(|why| why.contains("looser")), "{job}");
    assert_eq!(w.shown(), Vec::<String>::new());
    // A command has no chat: it starts only with the word of the reviewer.
    w.reviewer.silent.store(true, Ordering::SeqCst);
    assert_eq!(state(&w.add(&command("unheard", &["ls"])).await.1), HELD);
    w.reviewer.silent.store(false, Ordering::SeqCst);
    assert_eq!(state(&w.add(&command("doubtful", &["echo", "Publish"])).await.1), HELD);
    assert_eq!((state(&w.add(&command("judged", &["ls"])).await.1), w.shown().len()), (ON, 2));
    assert_eq!(w.refusal("judged"), None);

    // The folder loses its reviewer after the judgement: the turn does not start there.
    w.sql("UPDATE projects SET permission_policy = 'review' WHERE id = 'loose'").await;
    assert_eq!(state(&w.add(&turn("later", "Read the notes")).await.1), ON);
    assert_eq!(w.refusal("later"), None);
    w.sql("UPDATE projects SET permission_policy = 'yolo' WHERE id = 'loose'").await;
    assert!(w.refusal("later").is_some_and(|why| why.contains("looser")));
    // The general policy is asked again too.
    w.sql("UPDATE app_settings SET default_permission_policy = 'ask'").await;
    assert!(w.refusal("judged").is_some_and(|why| why.contains("stricter")));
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

/// Where every job of an agent is the person's to switch on (`agentJobs: ask`), what they approved is
/// taken away only by another work, and what they are about to approve is what the service has now.
/// @covers PERSON-SIG-16
#[tokio::test(flavor = "multi_thread")]
async fn a_new_name_takes_no_approval_away_and_a_held_job_follows_its_text() {
    let w = World::new("channel-ask", "review").await;
    let job = turn("j", "Read the notes");
    w.add(&job).await;
    // As the person's signature leaves it.
    w.sql("UPDATE scheduled_jobs SET unsigned_start = NULL").await;
    w.sql("UPDATE app_settings SET scheduled_delivery_json = '{\"agentJobs\":\"ask\"}'").await;
    w.write(&[relabelled(&job)]);
    w.settle().await;
    assert_eq!(state(&w.job("j").await), ON);

    for text in ["Read the other notes", "Read the last notes"] {
        w.write(&[turn("j", text)]);
        w.settle().await;
        let held = w.job("j").await;
        assert_eq!(state(&held), HELD, "{text}: {held}");
        assert!(held["action"]["stdin"].as_str().unwrap().contains(text), "{held}");
    }
    assert_eq!(w.shown().len(), 1, "no model decides for the person");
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

/// The jobs born before launchers carried a definition: on 2 January 24 of them waited for the person.
#[tokio::test(flavor = "multi_thread")]
async fn what_waited_since_before_is_judged_once_by_its_work() {
    let w = World::new("channel-waiting", "review").await;
    let (later, gone) = ("2099-01-04T09:00:00.000Z", "2026-01-04T09:00:00.000Z");
    let mut file = Vec::new();
    for (id, when, text, off_by, signed) in [
        ("harmless", later, "Read the notes", None, false),
        ("doubtful", later, "Publish the notes", None, false),
        ("expired", gone, "Read the notes", None, false),
        ("switched-off", later, "Read the notes", Some("user"), false),
        ("signed", later, "Publish the notes", None, true),
        ("runs-there", later, "Read the notes", None, false),
    ] {
        let schedule = json!({ "kind": "at", "at": when });
        let mut job = turn(id, text);
        job["schedule"] = schedule.clone();
        job["paused"] = json!(id != "runs-there");
        file.push(job);
        let mut action = w.launcher(&["cron-run", id], None);
        action["cwd"] = json!("/");
        let (schedule, action) = (schedule.to_string(), action.to_string());
        let insert = "INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, enabled, awaiting_owner, switched_off_by, unsigned_start, next_run_at, created_by, created_at, updated_at)
            VALUES (?1, ?1, ?2, ?3, ?4, 1 - ?4, ?5, ?6, ?7, 'agent:unknown', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')";
        let write = move |db: &topics_server_core::rusqlite::Connection| db.execute(insert, (id, schedule, action, i64::from(signed), off_by, (!signed).then_some("{}"), signed.then_some(when))).map(|_| ());
        w.app.ctx.db.write(write).await.unwrap();
    }
    w.write(&file);

    // A silent reviewer decides nothing: the jobs wait as they did, to be judged later.
    w.reviewer.silent.store(true, Ordering::SeqCst);
    w.settle().await;
    assert_eq!(w.job("harmless").await["action"]["argv"][1], "cron-run");
    w.reviewer.silent.store(false, Ordering::SeqCst);
    w.restart().await;

    w.settle().await;
    let harmless = w.job("harmless").await;
    assert_eq!((state(&harmless), harmless["nextRunAt"].as_str()), (ON, Some(later)), "{harmless}");
    assert_eq!((&harmless["action"]["argv"][1], harmless["action"]["cwd"].as_str()), (&json!("job-fire"), w.agent.to_str()));
    let doubtful = w.job("doubtful").await;
    assert!(state(&doubtful) == HELD && doubtful["waitsBecause"].is_string(), "{doubtful}");
    for untouched in ["expired", "switched-off", "signed", "runs-there"] {
        let job = w.job(untouched).await;
        assert_eq!((&job["action"]["argv"][1], &job["enabled"]), (&json!("cron-run"), &json!(untouched == "signed")), "{job}");
    }
    assert_eq!(w.shown().len(), 2, "one question for each work");
    w.restart().await;
    w.settle().await;
    assert_eq!(w.shown().len(), 2, "after a restart of the server too");
}
