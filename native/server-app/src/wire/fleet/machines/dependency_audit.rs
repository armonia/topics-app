//! `server/boot/dependency-audit-alert.ts`: the daily dependency audit and the
//! channels CI only fail on GitHub. Each hour this asks for the latest finished
//! run of both: red opens one card on the security alerts board, green closes
//! it. The card is tied to the run id, so a card closed by hand never comes
//! back for the same red run. With no board set, or no repository to read from
//! its project, no call is made.

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_fleet::api::machine::ALERT_KEY_PREFIX;
use topics_server_review::ci::api::{github_gate, Lane};
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_shared::server::quiet_mode::is_quiet_mode;
use topics_server_shared::services::app_settings::get_app_settings;
use topics_server_tasks::pure::board_base::project_id_for_path;

use crate::wire::tasks::Board;
use crate::App;

#[cfg(test)]
mod tests;

const FIRST_TICK: Duration = Duration::from_secs(20);
const EVERY: Duration = Duration::from_secs(3_600);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
/// Conclusions that say the audit itself did not run, not that it found something.
const NOT_RUN: [&str; 5] = ["timed_out", "startup_failure", "action_required", "neutral", "stale"];

#[derive(Debug, Clone, PartialEq)]
struct AuditRun {
    id: i64,
    /// `success`, `failure`, or one of [`NOT_RUN`].
    conclusion: String,
    url: String,
}

#[derive(Debug, Clone, PartialEq)]
struct AuditSource {
    repo: String,
    workflow: String,
    /// Only runs of this branch count: the channels workflow also runs on pull requests.
    branch: Option<&'static str>,
}

/// One watched workflow, and what it says on the board when it is red.
struct Topic {
    log: &'static str,
    key: &'static str,
    file: &'static str,
    branch: Option<&'static str>,
    /// Whether `DEPENDENCY_AUDIT_REPO` and `_WORKFLOW` replace the project's own.
    env_overrides: bool,
    red_title: &'static str,
    not_run_title: &'static str,
    what: &'static str,
    bar: &'static str,
}

const CHANNELS_CI: Topic = Topic {
    log: "channels-ci",
    key: "channels-ci",
    file: "channels.yml",
    branch: Some("main"),
    env_overrides: false,
    red_title: "Channels CI is red on main",
    not_run_title: "Channels CI did not run on main: the CI job did not start",
    what: "The channels CI (Linux tests and the macOS wall tests)",
    bar: "The next channels CI run on main is green.",
};

const DEPENDENCY_AUDIT: Topic = Topic {
    log: "dependency-audit",
    key: "dependency-audit",
    file: "dependency-audit.yml",
    branch: None,
    env_overrides: true,
    red_title: "Dependency audit is red: a new advisory",
    not_run_title: "Dependency audit did not run: the CI job did not start",
    what: "The daily dependency audit",
    bar: "The next daily dependency audit run is green.",
};

type Read<'a> = Pin<Box<dyn Future<Output = Option<AuditRun>> + Send + 'a>>;

/// Where a workflow's latest verdict is read from: GitHub, or a test.
trait Runs: Send + Sync {
    fn latest<'a>(&'a self, source: &'a AuditSource) -> Read<'a>;
}

/// `owner/name` out of a GitHub remote URL (ssh or https).
fn parse_github_repo(url: &str) -> Option<String> {
    let at = url.find("github.com")? + "github.com".len();
    let rest = url[at..].strip_prefix([':', '/'])?;
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let mut parts = rest.split('/');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(owner), Some(name), None) if !owner.is_empty() && !name.is_empty() && !rest.contains(char::is_whitespace) => Some(rest.to_string()),
        _ => None,
    }
}

/// The newest run that says something: a cancelled or skipped run is no verdict,
/// the one before it still stands.
fn pick_verdict_run(body: &Value) -> Option<AuditRun> {
    let run = body["workflow_runs"].as_array()?.iter().find(|r| r["conclusion"].as_str().is_some_and(|c| !c.is_empty() && c != "cancelled" && c != "skipped"))?;
    Some(AuditRun {
        id: run["id"].as_i64()?,
        conclusion: run["conclusion"].as_str()?.to_string(),
        url: run["html_url"].as_str().unwrap_or_default().to_string(),
    })
}

/// The standard output of a command that ended well within its deadline.
async fn output_of(program: &str, args: &[&str]) -> Option<String> {
    let mut command = tokio::process::Command::new(program);
    command.args(args).stdin(std::process::Stdio::null()).kill_on_drop(true);
    let done = tokio::time::timeout(COMMAND_TIMEOUT, command.output()).await.ok()?.ok()?;
    done.status.success().then(|| String::from_utf8_lossy(&done.stdout).trim().to_string())
}

fn from_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// Repo and workflow of the board's project: an explicit variable wins, else its
/// git remote and its workflow file.
async fn resolve_source(project: Option<&str>, topic: &Topic) -> Option<AuditSource> {
    let env = |name| topic.env_overrides.then(|| from_env(name)).flatten();
    let on_disk = project.is_some_and(|p| Path::new(p).join(".github/workflows").join(topic.file).exists()).then(|| topic.file.to_string());
    let workflow = env("DEPENDENCY_AUDIT_WORKFLOW").or(on_disk)?;
    let repo = match env("DEPENDENCY_AUDIT_REPO") {
        Some(repo) => repo,
        None => parse_github_repo(&output_of("git", &["-C", project?, "remote", "get-url", "origin"]).await?)?,
    };
    Some(AuditSource { repo, workflow, branch: topic.branch })
}

fn github_token() -> Option<String> {
    from_env("GITHUB_TOKEN").or_else(|| from_env("GH_TOKEN"))
}

/// GitHub, through the one pace every call of the server keeps.
struct Github;

impl Github {
    async fn read(source: &AuditSource) -> Result<Option<AuditRun>, String> {
        github_gate().acquire(Lane::High).await.map_err(|e| format!("{e:?}"))?;
        let token = match github_token() {
            Some(token) => Some(token),
            None => output_of("gh", &["auth", "token"]).await.filter(|t| !t.is_empty()),
        };
        let mut url = format!("https://api.github.com/repos/{}/actions/workflows/{}/runs?status=completed&per_page=10", source.repo, source.workflow);
        if let Some(branch) = source.branch {
            url.push_str(&format!("&branch={branch}&exclude_pull_requests=true"));
        }
        let client = reqwest::Client::builder().timeout(FETCH_TIMEOUT).build().map_err(|e| e.to_string())?;
        let mut request = client.get(url).header("accept", "application/vnd.github+json").header("user-agent", "topics");
        if let Some(token) = &token {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let response = request.send().await.map_err(|e| e.to_string())?;
        if !response.status().is_success() {
            let hint = if token.is_some() { "" } else { " (no token: set GITHUB_TOKEN or sign in with gh)" };
            return Err(format!("GitHub answered {} for {}{hint}", response.status().as_u16(), source.repo));
        }
        let body = response.text().await.map_err(|e| e.to_string())?;
        Ok(pick_verdict_run(&serde_json::from_str(&body).map_err(|e| e.to_string())?))
    }
}

impl Runs for Github {
    fn latest<'a>(&'a self, source: &'a AuditSource) -> Read<'a> {
        Box::pin(async move {
            Self::read(source).await.unwrap_or_else(|error| {
                eprintln!("[dependency-audit] could not read the audit run: {error}");
                None
            })
        })
    }
}

/// The board that receives the cards and the path of its project. The setting
/// holds the board id of the project's path, or the project's own id.
async fn alert_project(app: &App) -> Result<Option<(String, Option<String>)>, String> {
    app.ctx
        .db
        .read(|db| {
            let Some(named) = get_app_settings(db).security_alerts_project_id.filter(|r| !r.is_empty()) else { return Ok(None) };
            let rows: Vec<(String, Option<String>)> = db.prepare("SELECT id, path FROM projects")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
            let of_path = |path: &Option<String>| path.as_deref().filter(|p| !p.is_empty()).map(project_id_for_path);
            let found = rows.iter().find(|(id, _)| *id == named).or_else(|| rows.iter().find(|(_, path)| of_path(path).as_deref() == Some(named.as_str())));
            Ok(found.map(|(id, path)| (of_path(path).unwrap_or_else(|| id.clone()), path.clone())))
        })
        .await
        .map_err(|e| e.to_string())
}

fn input<T: DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|e| e.to_string())
}

/// What the board does with the latest run of one workflow.
async fn settle(app: &Arc<App>, topic: &'static Topic, project: String, run: AuditRun) -> Result<(), String> {
    let board = app.services.find::<Board>().ok_or("not wired: the board")?;
    let key = format!("{ALERT_KEY_PREFIX}{}", topic.key);
    tokio::task::spawn_blocking(move || {
        let run_key = format!("{key}@{}", run.id);
        let (open, seen) = board
            .app
            .ctx
            .db
            .read_blocking(|db| {
                let open: Option<String> = db
                    .query_row("SELECT id FROM tasks WHERE project_id = ? AND claude_task_id LIKE ? AND archived = 0 AND status != 'done'", params![project, format!("{key}@%")], |r| r.get(0))
                    .optional()?;
                let seen = db.query_row("SELECT 1 FROM tasks WHERE project_id = ? AND claude_task_id = ?", params![project, run_key], |_| Ok(())).optional()?.is_some();
                Ok((open, seen))
            })
            .map_err(|e| e.to_string())?;
        let task = if run.conclusion != "success" {
            // Closed by hand or by a fix: the same red run must not reopen it.
            if open.is_some() || seen {
                return Ok(());
            }
            let not_run = NOT_RUN.contains(&run.conclusion.as_str());
            let title = if not_run { topic.not_run_title } else { topic.red_title };
            let (what, url) = (topic.what, &run.url);
            let told = if not_run { format!("ended as {} without checking anything: {url}", run.conclusion) } else { format!("failed; the run says what: {url}") };
            // A card in review with a system ask counts as waiting for a person.
            let new = input(json!({
                "projectId": project, "status": "review", "createdBy": "cron:ci-watch", "idempotencyKey": run_key,
                "humanAsk": title, "humanAskClass": "system", "text": title,
                "description": format!("{what} {told}\n\nThe card closes by itself when it is green again."),
                "bar": topic.bar,
            }))?;
            board.write(move |s| s.create(&new))
        } else {
            let Some(task_id) = open else { return Ok(()) };
            let note = input(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": format!("Back to green: {}", run.url), "projectId": project }))?;
            let done = input(json!({ "taskId": task_id, "actor": "human", "by": "system", "projectId": project, "patch": { "status": "done" } }))?;
            board.write(move |s| {
                s.add_comment(&note)?;
                s.update(&done)
            })
        }
        .map_err(|e| format!("{}: {}", e.code, e.message))?;
        board.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": project, "task": task }));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One round of one workflow. No reading is not a green reading.
async fn round(app: &Arc<App>, topic: &'static Topic, runs: &dyn Runs) -> Result<(), String> {
    let Some((board, path)) = alert_project(app).await? else { return Ok(()) };
    let Some(source) = resolve_source(path.as_deref(), topic).await else { return Ok(()) };
    let Some(run) = runs.latest(&source).await else { return Ok(()) };
    settle(app, topic, board, run).await
}

/// Each workflow on its own hourly timer: a failed round never stops the next.
fn arm(app: &Arc<App>, runs: Arc<dyn Runs>, first: Duration) {
    for topic in [&CHANNELS_CI, &DEPENDENCY_AUDIT] {
        let (weak, runs): (Weak<App>, _) = (Arc::downgrade(app), runs.clone());
        tokio::spawn(async move {
            let mut beat = tokio::time::interval_at(tokio::time::Instant::now() + first, EVERY);
            beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                beat.tick().await;
                let Some(app) = weak.upgrade() else { return };
                if let Err(error) = round(&app, topic, runs.as_ref()).await {
                    eprintln!("[{}] {error}", topic.log);
                }
            }
        });
    }
}

/// Off on a quiet copy (the call is outside) and on the e2e server (it opens cards).
pub(super) fn start(app: &Arc<App>) {
    let env = topics_server_shared::api::process_env();
    if is_quiet_mode(&env) || env.get("TOPICS_E2E").is_some_and(|v| v == "1") {
        return;
    }
    arm(app, Arc::new(Github), Duration::from_millis(boot_timer_delay(FIRST_TICK.as_millis() as f64, &env) as u64));
}

#[cfg(test)]
mod round_tests {
    use super::*;

    struct Red;
    impl Runs for Red {
        fn latest<'a>(&'a self, _: &'a AuditSource) -> Read<'a> {
            Box::pin(async { Some(AuditRun { id: 7, conclusion: "failure".into(), url: "u".into() }) })
        }
    }

    /// The two armed timers: each reads its own workflow and tells the board once.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_red_run_of_either_workflow_opens_its_card() {
        let (_at, app) = crate::wire::switch_on_tests::built("audit").await;
        let path: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT path FROM projects WHERE id = 'p'", [], |r| r.get(0))).unwrap();
        let workflows = Path::new(&path).join(".github/workflows");
        std::fs::create_dir_all(&workflows).unwrap();
        std::fs::write(workflows.join("channels.yml"), "").unwrap();
        std::fs::write(workflows.join("dependency-audit.yml"), "").unwrap();
        for args in [&["init", "-q"][..], &["remote", "add", "origin", "git@github.com:o/n.git"]] {
            assert!(std::process::Command::new("git").arg("-C").arg(&path).args(args).status().unwrap().success());
        }
        app.ctx.db.write(|db| db.execute("INSERT INTO app_settings (id, security_alerts_project_id) VALUES (1, 'p') ON CONFLICT(id) DO UPDATE SET security_alerts_project_id = 'p'", []).map(drop)).await.unwrap();
        arm(&app, Arc::new(Red), Duration::ZERO);
        let opened = || {
            app.ctx
                .db
                .read_blocking(|db| db.prepare("SELECT claude_task_id FROM tasks ORDER BY 1")?.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>())
                .unwrap()
        };
        for _ in 0..200 {
            if opened().len() == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(opened(), [format!("{ALERT_KEY_PREFIX}channels-ci@7"), format!("{ALERT_KEY_PREFIX}dependency-audit@7")]);
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[tokio::test]
    async fn the_variables_name_the_token_the_repository_and_the_workflow() {
        std::env::remove_var("GITHUB_TOKEN");
        std::env::set_var("GH_TOKEN", "gh-t");
        assert_eq!(github_token().as_deref(), Some("gh-t"));
        std::env::remove_var("GH_TOKEN");
        std::env::set_var("DEPENDENCY_AUDIT_REPO", "me/other");
        std::env::set_var("DEPENDENCY_AUDIT_WORKFLOW", "nightly.yml");
        let found = resolve_source(None, &DEPENDENCY_AUDIT).await.expect("a source from the variables alone");
        assert_eq!((found.repo.as_str(), found.workflow.as_str()), ("me/other", "nightly.yml"));
        assert!(resolve_source(None, &CHANNELS_CI).await.is_none(), "they replace the audit's source only");
        std::env::remove_var("DEPENDENCY_AUDIT_REPO");
        std::env::remove_var("DEPENDENCY_AUDIT_WORKFLOW");
    }
}
