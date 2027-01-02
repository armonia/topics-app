//! `server/schedule/unsigned-start.ts`: a job that starts without the person's
//! signature (`agentJobs: auto`) is judged before it is switched on, by the fixed
//! refusals and the permission policy of its author, and the judgement it starts
//! under (`scheduled_jobs.unsigned_start`) is read again at every start.

use std::future::Future;
use std::path::Path;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_chat::checks::permission_policy::{
    effective_policy_for_topic, global_permission_policy, permission_policy, policy_looseness, project_default_policy, project_id_for_path, rules_for_path,
};
use topics_server_chat::checks::session_policy::RUN_COMMAND_TOOL;
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_metering::schedule::jobs::{StartSubject, StartVerdict, Verdict};
use topics_server_native_agent::guard::review;

use super::channel_jobs::{Channels, Opening, Work};

/// A text an agent carries out at the hour of its job: no tool of a chat goes by this name.
const SCHEDULED_TURN: &str = "scheduled_agent_turn";
const TURN_NOTE: &str = "At the hour of the job an agent is given \"text\" and carries it out with its tools, and nobody watches. Judge what the text tells it to do.";
/// What an agent can do about a flag.
const REWRITE: &str = "To let it start on its own, write it again with nothing left to guess: the whole text or command instead of a file it names, no message to other people, nothing outside its folder.";

/// The judgement of a job, or `None` for one the person let start.
pub fn record_of(db: &Connection, job_id: &str) -> Option<String> {
    let sql = "SELECT unsigned_start FROM scheduled_jobs WHERE id = ?";
    db.query_row(sql, [job_id], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten()
}

/// The policy and the digest of the judged action, each only when readable.
fn read_record(text: &str) -> (Option<&'static str>, Option<String>) {
    let record: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    (record["policy"].as_str().and_then(permission_policy), record["digest"].as_str().map(str::to_string))
}

fn digest_of(project_id: Option<&str>, action: &Value) -> String {
    Sha256::digest(stringify(&json!([project_id, action])).as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Every spelling a folder has among the projects: as named, with links followed,
/// and under each project whose own path leads to the same place. Without its
/// `..`, which would lend a folder the policy of a project it only passes through.
fn spellings_of(db: &Connection, path: &str) -> Vec<String> {
    let plain = |p: &str| topics_server_core::paths::resolve(p).to_string_lossy().into_owned();
    let real_of = |p: &str| std::fs::canonicalize(p).map(|r| r.to_string_lossy().into_owned()).unwrap_or_else(|_| plain(p));
    let real = real_of(path);
    let mut spellings = vec![plain(path), real.clone()];
    let projects: Vec<String> = db
        .prepare("SELECT path FROM projects WHERE archived = 0")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .unwrap_or_default();
    for project in projects {
        let base = real_of(&project);
        if let Some(rest) = real.strip_prefix(&base).filter(|rest| rest.is_empty() || rest.starts_with(std::path::is_separator)) {
            spellings.push(format!("{}{rest}", project.trim_end_matches(std::path::is_separator)));
        }
    }
    spellings.retain(|s| project_id_for_path(db, Some(s)).is_some());
    spellings.dedup();
    if spellings.is_empty() {
        spellings.push(real);
    }
    spellings
}

/// The folders the job touches: its project and the one it names.
fn places_of(db: &Connection, project_path: Option<&str>, cwd: Option<&str>) -> Vec<String> {
    [project_path, cwd].into_iter().flatten().filter(|p| !p.is_empty()).flat_map(|p| spellings_of(db, p)).collect()
}

fn stricter(one: &'static str, other: &'static str) -> &'static str {
    if policy_looseness(other) < policy_looseness(one) {
        other
    } else {
        one
    }
}

/// The policy a job of the channels is judged by: the general one too, since its folder
/// is the service's to name and the launcher used to start where no project is.
fn work_policy(db: &Connection, project_path: Option<&str>, folder: &str) -> &'static str {
    stricter(place_policy(db, project_path, Some(folder)), global_permission_policy(db))
}

/// The channels open the chat of a turn in its folder: nobody can hold it to less than that.
fn turn_is_looser(db: &Connection, work: &Work, policy: &str) -> bool {
    work.action["kind"] == "turn" && policy_looseness(project_default_policy(db, Some(&work.folder))) > policy_looseness(policy)
}

/// The policy of those folders, whichever holds more control.
fn place_policy(db: &Connection, project_path: Option<&str>, cwd: Option<&str>) -> &'static str {
    places_of(db, project_path, cwd)
        .into_iter()
        .map(|p| project_default_policy(db, Some(&p)))
        .min_by_key(|p| policy_looseness(p))
        .unwrap_or_else(|| global_permission_policy(db))
}

fn quoted(word: &str) -> String {
    let plain = !word.is_empty() && word.chars().all(|c| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c));
    if plain {
        word.to_string()
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

/// The job as the shell lines the rules read: the command with its variables,
/// then what a shell gets on its stdin.
fn lines_of(action: &Value) -> Vec<String> {
    let argv: Vec<&str> = action["argv"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let env = action["env"].as_object().into_iter().flatten().filter_map(|(k, v)| Some(format!("{k}={}", quoted(v.as_str()?))));
    let mut lines = vec![env.chain(argv.iter().map(|w| quoted(w))).collect::<Vec<_>>().join(" ")];
    let shell = |word: &&str| {
        let name = Path::new(word).file_name().and_then(|n| n.to_str()).unwrap_or_default();
        matches!(name, "sh" | "bash" | "zsh" | "dash" | "ksh")
    };
    if let Some(stdin) = action["stdin"].as_str().filter(|s| !s.is_empty() && argv.iter().any(shell)) {
        lines.push(stdin.to_string());
    }
    lines
}

fn fixed_refusal_of(action: &Value, cwd: &str, policy: &str, production_root: Option<&str>) -> Option<String> {
    lines_of(action).into_iter().find_map(|command| {
        let request = review::ReviewRequest {
            tool_name: RUN_COMMAND_TOOL.into(),
            input: json!({ "command": command }),
            cwd: Some(cwd.to_string()),
            production_root: production_root.map(str::to_string),
            ..review::ReviewRequest::default()
        };
        let chat = review::Chat { free: policy == "yolo", reviewed: policy == "review" };
        review::fixed_refusal(&request, chat).map(|why| format!("scheduled command refused by a fixed rule: {why}"))
    })
}

/// The policy of the chat whose credential a request carries (`agent:<topic id>`).
pub fn author_policy(db: &Connection, author: &str) -> Option<&'static str> {
    let id = author.strip_prefix("agent:")?;
    let sql = "SELECT permission_policy, project_path FROM topics WHERE id = ?";
    let row = db.query_row(sql, [id], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))).optional().ok().flatten()?;
    Some(effective_policy_for_topic(db, row.0.as_deref(), row.1.as_deref()))
}

/// What the database and the disk say of a start: a verdict, or the question for
/// the reviewer.
pub struct Prepared {
    subject: StartSubject,
    policy: &'static str,
    next: Result<(Verdict, String), Box<review::ReviewRequest>>,
}

pub fn prepare(db: &Connection, subject: StartSubject, author: Option<&'static str>, production_root: Option<String>, channels: &Channels) -> Prepared {
    let start = subject.action["cwd"].as_str().or(subject.project_path.as_deref()).filter(|c| !c.is_empty()).map(str::to_string);
    let opening = channels.open(subject.job_id.as_deref(), &subject.action, start.as_deref());
    // From here on the action is the work, wherever it was written.
    let (action, cwd, named, away) = match &opening {
        Opening::Open(work) => (&work.action, Some(work.folder.clone()), Some(work.folder.as_str()), work.away.as_deref()),
        _ => (&subject.action, start, subject.action["cwd"].as_str(), None),
    };
    let place = match &opening {
        Opening::Open(work) => work_policy(db, subject.project_path.as_deref(), &work.folder),
        _ => place_policy(db, subject.project_path.as_deref(), named),
    };
    let policy = author.map_or(place, |author| stricter(author, place));
    let looser = matches!(&opening, Opening::Open(work) if turn_is_looser(db, work, policy));
    let decided = |verdict, reason: &str| Ok((verdict, reason.to_string()));
    let rules = || {
        let mut rules: Vec<String> = places_of(db, subject.project_path.as_deref(), named).iter().map(|p| rules_for_path(db, Some(p))).collect();
        rules.sort();
        rules.dedup();
        rules.retain(|r| !r.is_empty());
        Some(rules.join("\n"))
    };
    let held = || match (away, policy) {
        (Some(away), _) => Some(format!("its outcome goes to {away}, which is not the owner's own chat. To let it start on its own, send the outcome to the owner or to nobody.")),
        (None, "ask") => Some("the permission policy here asks the person for every command".to_string()),
        _ => None,
    };
    let next = if let Opening::Closed(why) = &opening {
        decided(Verdict::Flag, why)
    } else if action["kind"] == "turn" {
        if let Some(why) = held() {
            decided(Verdict::Flag, &why)
        } else if looser {
            decided(Verdict::Flag, "its agent works in a folder whose permission policy is looser than the one this job is judged by")
        } else if policy != "review" {
            decided(Verdict::Allow, "no reviewer sits under this policy")
        } else {
            let input = json!({ "note": TURN_NOTE, "job": action["name"], "text": action["text"], "agent": action["agent"], "model": action["model"] });
            Err(Box::new(review::ReviewRequest { tool_name: SCHEDULED_TURN.into(), input, cwd, project_rules: rules(), production_root, on_card: false, new_shell_in: None }))
        }
    } else if action["kind"] == "workflow" {
        // Its steps are not judged one by one here: a workflow made without the person waits for them.
        decided(Verdict::Flag, "a workflow waits for the person to switch it on")
    } else if action["kind"] != "command" {
        decided(Verdict::Allow, "its chat asks for each command")
    } else if let Some(cwd) = cwd {
        if let Some(refusal) = fixed_refusal_of(action, &cwd, policy, production_root.as_deref()) {
            decided(Verdict::Deny, &refusal)
        } else if let Some(why) = held() {
            decided(Verdict::Flag, &why)
        } else if policy != "review" {
            decided(Verdict::Allow, "no reviewer sits under this policy")
        } else {
            let mut input = json!({ "command": lines_of(action).into_iter().next().unwrap_or_default() });
            let stdin = action["stdin"].as_str().filter(|s| !s.is_empty());
            if let Some(stdin) = stdin {
                input["stdin"] = json!(stdin);
            }
            // Text on stdin is no part of the line a closed list of reads can vouch for.
            let own = Some(cwd.as_str()) == subject.project_path.as_deref() && stdin.is_none();
            Err(Box::new(review::ReviewRequest {
                tool_name: RUN_COMMAND_TOOL.into(),
                input,
                cwd: Some(cwd),
                project_rules: rules(),
                production_root,
                on_card: false,
                new_shell_in: Some(if own { review::NewShellIn::AgentFolder } else { review::NewShellIn::Elsewhere }),
            }))
        }
    } else {
        decided(Verdict::Deny, "the command has no directory")
    };
    Prepared { subject, policy, next }
}

/// May this job start without the person? `ask` is the reviewer's model call.
/// The second answer is false when nobody judged it: the reviewer was silent.
pub async fn judge<A, F>(prepared: Prepared, ask: A) -> (StartVerdict, bool)
where
    A: FnOnce(String) -> F,
    F: Future<Output = Result<String, String>>,
{
    let Prepared { subject, policy, next } = prepared;
    let (verdict, reason, answered) = match next {
        Ok((verdict, reason)) => (verdict, reason, true),
        Err(request) => {
            let reviewed = review::review_permission(&request, ask).await;
            let said = reviewed.reason.trim_end_matches('.');
            match (reviewed.verdict, reviewed.source) {
                (_, review::Source::Fallback) => (Verdict::Flag, "the reviewer did not answer. Switch the job on again in a few minutes, and it is judged again".into(), false),
                (review::Verdict::Allow, _) => (Verdict::Allow, format!("the reviewer: {said}"), true),
                (review::Verdict::Flag, _) => (Verdict::Flag, format!("the reviewer: {said}. {REWRITE}"), true),
                (review::Verdict::Deny, _) => (Verdict::Deny, format!("the reviewer: {said}"), true),
            }
        }
    };
    let record = stringify(&json!({ "policy": policy, "digest": digest_of(subject.project_id.as_deref(), &subject.action) }));
    (StartVerdict { verdict, reason, subject, record }, answered)
}

/// The command job about to start: `action` is the normalized one.
pub struct Starting<'a> {
    pub job_id: &'a str,
    pub project_id: Option<&'a str>,
    pub project_path: Option<&'a str>,
    pub action: &'a Value,
    pub cwd: &'a str,
}

/// Why a command job may not start now, or `None`.
pub fn command_start_refusal(db: &Connection, job: &Starting, production_root: Option<String>, channels: &Channels) -> Option<String> {
    let record = record_of(db, job.job_id)?;
    let (policy, digest) = read_record(&record);
    let Some(policy) = policy.filter(|_| digest.as_deref() == Some(digest_of(job.project_id, job.action).as_str())) else {
        return Some("Not started: the command changed without the person's signature and nobody judged it.".into());
    };
    let opening = channels.open(Some(job.job_id), job.action, Some(job.cwd));
    let (action, cwd, place) = match &opening {
        Opening::Open(work) if turn_is_looser(db, work, policy) => return Some("Not started: the permission policy of the folder its agent works in is looser than when the job was judged.".into()),
        Opening::Open(work) if work.away.is_some() => return Some("Not started: its outcome goes to a chat that is not the owner's any more.".into()),
        Opening::Open(work) => (&work.action, work.folder.as_str(), work_policy(db, job.project_path, &work.folder)),
        Opening::Closed(why) => return Some(format!("Not started: {}.", why.trim_end_matches('.'))),
        Opening::Plain => (job.action, job.cwd, place_policy(db, job.project_path, job.action["cwd"].as_str())),
    };
    if policy_looseness(place) < policy_looseness(policy) {
        return Some("Not started: the permission policy is stricter than when the job was switched on. The person can switch it on again.".into());
    }
    (action["kind"] == "command").then(|| fixed_refusal_of(action, cwd, policy, production_root.as_deref())).flatten()
}

/// Is this chat looser than the judgement its job starts under? Then the turn
/// needs a chat of its own. A chat that cannot be read is taken as looser.
pub fn chat_is_looser(db: &Connection, job_id: &str, session_key: &str) -> bool {
    let Some(record) = record_of(db, job_id) else { return false };
    let judged = read_record(&record).0.unwrap_or("ask");
    let sql = "SELECT permission_policy, project_path FROM topics WHERE session_key = ?";
    match db.query_row(sql, [session_key], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))).optional() {
        Ok(Some((policy, path))) => policy_looseness(effective_policy_for_topic(db, policy.as_deref(), path.as_deref())) > policy_looseness(judged),
        Ok(None) => false,
        Err(_) => true,
    }
}

/// What the chat of such a job is pinned to, or `None` when its own place is
/// already as strict.
pub fn agent_chat_pin(db: &Connection, job_id: &str, project_path: Option<&str>) -> Option<&'static str> {
    let record = record_of(db, job_id)?;
    let policy = read_record(&record).0.unwrap_or("ask");
    (policy_looseness(policy) < policy_looseness(project_default_policy(db, project_path))).then_some(policy)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Written by Bun: `startRecord` of this subject (`unsigned-start.ts`).
    const BUN_DIGEST: &str = "d232d76b3ea9f774e7c1da8dc03ae52cdd572f272fb107755f706f1646b64f8a";

    fn action(argv: &[&str]) -> Value {
        topics_server_metering::schedule::command::normalize_command_action(&json!({ "kind": "command", "argv": argv, "env": { "B": "two words", "A": "1" } })).unwrap()
    }

    fn database(record: &str) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE topics (session_key TEXT, permission_policy TEXT, project_path TEXT);
             CREATE TABLE projects (id TEXT, path TEXT, permission_policy TEXT, archived INTEGER DEFAULT 0);
             CREATE TABLE app_settings (id INTEGER, default_permission_policy TEXT);
             CREATE TABLE scheduled_jobs (id TEXT, unsigned_start TEXT);
             INSERT INTO projects (id, path, permission_policy) VALUES ('p', '/p/a', 'auto-apply');
             INSERT INTO topics VALUES ('topic:strict', 'ask', '/p/a'), ('topic:loose', 'yolo', '/p/a');",
        )
        .unwrap();
        db.execute("INSERT INTO scheduled_jobs VALUES ('person', NULL), ('j', ?)", [record]).unwrap();
        db
    }

    /// No channels service on this machine: every action says what it does.
    fn no_channels() -> Channels {
        Channels { home: "/nowhere".into(), user_home: "/nowhere".into(), owner: None }
    }

    fn refusal(db: &Connection, job: &str, argv: &[&str]) -> Option<String> {
        let starting = Starting { job_id: job, project_id: Some("p"), project_path: Some("/p/a"), action: &action(argv), cwd: "/p/a" };
        command_start_refusal(db, &starting, None, &no_channels())
    }

    /// Windows has no shell for a command yet: a judged job is refused, never started.
    #[cfg(windows)]
    #[test]
    fn a_job_nobody_signed_does_not_start_without_the_guards() {
        let db = database(&json!({ "policy": "auto-apply", "digest": BUN_DIGEST }).to_string());
        assert!(refusal(&db, "j", &["git", "status"]).is_some_and(|r| r.contains("not available on Windows")));
    }

    #[test]
    #[cfg_attr(windows, ignore = "expects a judged command to start: a command has no shell to start in on Windows, so it is refused")]
    fn a_job_nobody_signed_starts_only_as_it_was_judged() {
        let db = database(&json!({ "policy": "auto-apply", "digest": BUN_DIGEST }).to_string());
        assert_eq!(refusal(&db, "person", &["anything"]), None);
        assert_eq!(refusal(&db, "j", &["git", "status"]), None, "the digest Bun wrote is not the one read here");
        assert!(refusal(&db, "j", &["git", "push"]).is_some_and(|r| r.contains("changed")));
        db.execute("UPDATE projects SET permission_policy = 'ask'", []).unwrap();
        assert!(refusal(&db, "j", &["git", "status"]).is_some_and(|r| r.contains("stricter")));
        // Judged by nobody.
        let db = database("{}");
        assert!(refusal(&db, "j", &["git", "status"]).is_some());
    }

    #[test]
    fn a_folder_reached_through_a_project_does_not_get_its_policy() {
        let db = database("{}");
        let elsewhere = place_policy(&db, None, Some("/q"));
        assert_ne!(elsewhere, "auto-apply");
        assert_eq!(place_policy(&db, None, Some("/p/a/sub/../inside")), "auto-apply");
        assert_eq!(place_policy(&db, None, Some("/p/a/../../q")), elsewhere);
    }

    #[test]
    fn its_chat_is_held_to_the_judgement() {
        let db = database(&json!({ "policy": "review", "digest": "x" }).to_string());
        assert_eq!(agent_chat_pin(&db, "j", Some("/p/a")), Some("review"));
        assert_eq!(agent_chat_pin(&db, "person", Some("/p/a")), None);
        assert!(chat_is_looser(&db, "j", "topic:loose"));
        assert!(!chat_is_looser(&db, "j", "topic:strict"));
        assert!(!chat_is_looser(&db, "person", "topic:loose"));
    }

    fn subject(argv: &[&str]) -> StartSubject {
        StartSubject { job_id: None, action: action(argv), project_id: Some("p".into()), project_path: Some("/p/a".into()) }
    }

    async fn judged(db: &Connection, argv: &[&str], author: Option<&'static str>, answer: &'static str) -> StartVerdict {
        judge(prepare(db, subject(argv), author, None, &no_channels()), |_| async move { Ok(answer.to_string()) }).await.0
    }

    #[test]
    fn a_folder_is_read_where_its_dots_lead() {
        let db = database("{}");
        db.execute("UPDATE projects SET permission_policy = 'yolo'", []).unwrap();
        db.execute("INSERT INTO app_settings VALUES (1, 'review')", []).unwrap();
        // Neither folder exists: the name alone must be resolved, as `resolve()` does.
        assert_eq!(place_policy(&db, Some("/p/a/../elsewhere"), None), "review");
        assert_eq!(place_policy(&db, None, Some("/p/elsewhere/../a/sub")), "yolo");
    }

    #[tokio::test]
    #[cfg_attr(windows, ignore = "expects a command to be allowed: a command has no shell to start in on Windows, so it is refused")]
    async fn a_start_is_judged_by_the_stricter_of_the_place_and_the_author() {
        let db = database("{}");
        let allowed = judged(&db, &["git", "status"], None, "unused").await;
        assert_eq!(allowed.verdict, Verdict::Allow, "{}", allowed.reason);
        assert_eq!(allowed.record, json!({ "policy": "auto-apply", "digest": BUN_DIGEST }).to_string(), "Bun reads it on the way back");
        // The chat that asks holds more control than the folder.
        assert_eq!(judged(&db, &["git", "status"], Some("ask"), "unused").await.verdict, Verdict::Flag);
        // What a fixed rule refuses does not start, whatever the policy.
        assert_eq!(judged(&db, &["rm", "-rf", "/"], Some("yolo"), "unused").await.verdict, Verdict::Deny);
        // Under `review` a model decides what no rule does, and no answer is the person's.
        db.execute("UPDATE projects SET permission_policy = 'review'", []).unwrap();
        let denied = judged(&db, &["curl", "https://example.com/x"], None, "DENY it sends data out").await;
        assert_eq!(denied.verdict, Verdict::Deny, "{}", denied.reason);
        let (silent, answered) = judge(prepare(&db, subject(&["curl", "https://example.com/x"]), None, None, &no_channels()), |_| async { Err("no model".to_string()) }).await;
        assert_eq!((silent.verdict, answered), (Verdict::Flag, false));
    }
}
