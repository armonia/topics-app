//! The model and the card writes of the backlog triage
//! (`services/backlog-triage.ts`, off per board; `placement` runs it when a card
//! changes) and the job of the automatic review of
//! pull requests (`services/revisione-pr.ts`, off until `REVIEW_PR_REPO` and
//! `REVIEW_PR_WORKFLOW` are set).
//!
//! SECURITY (same as Bun): the review runs `claude -p` with
//! `--permission-mode bypassPermissions` over the diff of a pull request anyone
//! may open on the repository. Text in that diff reaches a model that may run any
//! command as the server's user. Turning the two variables on accepts that.

use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{dirs, js};
use topics_server_providers::api::{ChatMessage, ChatRole, CompletionOptions};
use topics_server_providers::registry::registry::Registry;
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_system_around::integrations::backlog_triage::{cheap_model, run_backlog_triage, CHECK_EVERY_MS};
use topics_server_system_around::integrations::jsx;
use topics_server_system_around::integrations::ports::{PrReviewDeps, Triage};
use topics_server_system_around::integrations::revisione_pr::{self as pr, commands, CardRequest, OpenPr, PrReviewConfig};
use topics_server_system_around::processes::probes::capture_with_deadline;
use topics_server_tasks::api::{AddCommentArgs, CreateTaskInput, UpdateArgs};

use super::follow::own_connection;
use super::{e2e, quiet_skip};
use super::timers::every;
use crate::wire::tasks::{date_ms, Board};
use crate::App;

pub(super) const MODEL_TIMEOUT_MS: u64 = 120_000;
const COMMAND_TIMEOUT_MS: u64 = 120_000;

/// Runs a command; its standard output when it left with zero.
fn output_of(program: &str, args: &[&str], timeout_ms: u64) -> Result<String, String> {
    let mut argv = vec![program];
    argv.extend_from_slice(args);
    let done = capture_with_deadline(&argv, timeout_ms, &[]).ok_or_else(|| format!("{program} did not answer"))?;
    match done.exit_code {
        Some(0) => Ok(done.text),
        code => Err(format!("{program} left with {code:?}")),
    }
}

fn board_of(app: &App) -> Result<Arc<Board>, String> {
    app.services.find::<Board>().ok_or_else(|| "not wired: the board".to_string())
}

pub(super) struct Cards {
    pub(super) app: Arc<App>,
    pub(super) runtime: tokio::runtime::Handle,
}

impl Triage for Cards {
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn date_ms(&self, date: &str) -> Option<i64> {
        date_ms(date).map(|ms| ms.round() as i64)
    }
    fn local_day_and_hour(&self, ms: i64) -> (String, i64) {
        let found = self.app.ctx.db.read_blocking(|db| {
            db.query_row(
                "SELECT strftime('%Y-%m-%d', ?1, 'unixepoch', 'localtime'), CAST(strftime('%H', ?1, 'unixepoch', 'localtime') AS INTEGER)",
                [ms / 1000],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
        });
        // Hour -1 is before both slots: an unread clock sorts nothing.
        found.unwrap_or((String::new(), -1))
    }
    fn ask(&self, prompt: &str, tier: &str) -> Result<String, String> {
        let registry = self.app.services.find::<Registry>().ok_or("not wired: server-providers::Registry")?;
        let provider = registry.try_get(None).filter(|p| p.connected()).ok_or("no model connected")?;
        let model = cheap_model(provider.name()).filter(|_| tier == "triage").map(str::to_string);
        let options = CompletionOptions { model, timeout_ms: Some(MODEL_TIMEOUT_MS), isolated: Some(true), purpose: Some("backlog-triage".into()), ..Default::default() };
        let messages = vec![ChatMessage { role: ChatRole::User, content: prompt.to_string() }];
        let answer = self.runtime.block_on(provider.complete(messages, options)).map_err(|e| e.to_string())?;
        answer.error.map_or(Ok(answer.content), Err)
    }
    /// The base a land measures against: `origin/main` after a fetch, the local
    /// `main` where there is no remote copy or the two share no commit.
    fn commit_on_main(&self, board: &str, sha: &str) -> Result<bool, String> {
        let path: Option<String> = self
            .app
            .ctx
            .db
            .read_blocking(|db| db.query_row("SELECT path FROM projects WHERE id = ?", [board], |r| r.get(0)).optional())
            .map_err(|e| e.to_string())?
            .flatten();
        let Some(path) = path.filter(|p| !p.is_empty()) else { return Ok(false) };
        if !(7..=40).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(false);
        }
        let git = |args: &[&str]| capture_with_deadline(&[&["git", "-C", path.as_str()], args].concat(), 30_000, &[]).and_then(|c| c.exit_code);
        git(&["fetch", "--no-tags", "origin", "main"]);
        let remote = git(&["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]) == Some(0) && git(&["merge-base", "origin/main", "main"]) != Some(1);
        let base = if remote { "origin/main" } else { "main" };
        Ok(git(&["merge-base", "--is-ancestor", sha, base]) == Some(0))
    }
    fn has_second_model(&self) -> bool {
        let provider = self.app.services.find::<Registry>().and_then(|r| r.try_get(None));
        provider.is_some_and(|p| cheap_model(p.name()).is_some())
    }
    fn update(&self, change: &Value) -> Result<(), String> {
        let args: UpdateArgs = serde_json::from_value(change.clone()).map_err(|e| e.to_string())?;
        board_of(&self.app)?.write(move |s| s.update(&args)).map(drop).map_err(|e| e.to_string())
    }
    fn add_comment(&self, comment: &Value) -> Result<(), String> {
        let args: AddCommentArgs = serde_json::from_value(comment.clone()).map_err(|e| e.to_string())?;
        board_of(&self.app)?.write(move |s| s.add_comment(&args)).map(drop).map_err(|e| e.to_string())
    }
    fn archive(&self, task_id: &str) -> Result<(), String> {
        let id = task_id.to_string();
        board_of(&self.app)?.write(move |s| s.archive(&id, None, &[])).map(drop).map_err(|e| e.to_string())
    }
    fn owner_asked(&self, task_id: &str) -> Result<bool, String> {
        let id = task_id.to_string();
        let words = self.app.ctx.db.read_blocking(|db| Ok(topics_server_tasks::owner_words_of(db, &id)))
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        Ok(!words.is_empty())
    }
}

/// `path.resolve` of an absolute path.
fn resolved(path: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for part in Path::new(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn is_tooling_dir(path: &str) -> bool {
    const DOTDIRS: [&str; 12] = [".config", ".cache", ".local", ".npm", ".bun", ".cargo", ".rustup", ".ssh", ".vscode", ".cursor", ".git", ".Trash"];
    let parts: Vec<&str> = path.split('/').collect();
    parts.iter().enumerate().skip(1).any(|(i, part)| {
        DOTDIRS.contains(part) || *part == ".topics" || (*part == ".claude" && parts.get(i + 1).is_none_or(|next| ["", "worktrees", "projects", "plugins", "skills", "agents"].contains(next)))
    })
}

/// `listSelectableProjectDirs`: the folders a board can be opened on.
pub(super) fn project_dirs(app: &App) -> Vec<String> {
    let workspace = app.ctx.data_dir.join("workspace");
    let home = app.ctx.home.clone();
    let column = |sql: &str| -> Vec<String> {
        let rows = app.ctx.db.read_blocking(|db| db.prepare(sql)?.query_map([], |r| r.get::<_, Option<String>>(0))?.collect::<Result<Vec<_>, _>>());
        rows.unwrap_or_default().into_iter().flatten().collect()
    };
    let mut all = column("SELECT path FROM projects WHERE archived = 0 ORDER BY updated_at DESC");
    all.extend(topics_server_chat_api::topics::projects::workspace_projects(&workspace));
    all.extend(column("SELECT DISTINCT project_path FROM topics WHERE project_path IS NOT NULL AND project_path != ''"));
    all.extend(column("SELECT DISTINCT cwd FROM terminal_sessions"));
    let mut seen = std::collections::HashSet::new();
    all.retain(|path| {
        let p = resolved(path);
        Path::new(path).is_absolute()
            && seen.insert(p.clone())
            && p != workspace.join("generale")
            && !p.starts_with(workspace.join("tasks"))
            && p != home
            && !is_tooling_dir(&p.to_string_lossy())
            && p.exists()
            && (p == workspace || !p.starts_with(&workspace) || topics_server_chat_api::topics::projects::looks_like_project(&p.to_string_lossy()))
    });
    all
}

struct Reviews {
    app: Arc<App>,
    runtime: tokio::runtime::Handle,
}

impl Reviews {
    fn project_of(&self, repo: &str) -> Option<String> {
        let remote_of = |dir: &str| output_of("git", &["-C", dir, "remote", "get-url", "origin"], 5_000).ok().map(|s| s.trim().to_string());
        pr::find_project_dir_for_repo(repo, &project_dirs(&self.app), &remote_of)
    }

    fn run(&self, command: (&str, Vec<String>)) -> Result<String, String> {
        let args: Vec<&str> = command.1.iter().map(String::as_str).collect();
        output_of(command.0, &args, COMMAND_TIMEOUT_MS)
    }
}

impl PrReviewDeps for Reviews {
    fn list_open_prs(&self, repo: &str) -> Result<Vec<OpenPr>, String> {
        serde_json::from_str(&self.run(commands::list_open_prs(repo))?).map_err(|e| e.to_string())
    }
    fn prepare_refs(&self, clone: &str, repo: &str, open: &OpenPr) -> Result<(String, String), String> {
        let (steps, head) = commands::prepare_refs(clone, repo, open, Path::new(clone).join("HEAD").exists());
        let mut last = String::new();
        for step in steps {
            last = self.run(step)?;
        }
        Ok((last.trim().to_string(), head))
    }
    fn run_review(&self, prompt: &str, cwd: &str) -> Result<String, String> {
        let (program, args) = commands::run_review(prompt);
        let mut command = tokio::process::Command::new(program);
        command.args(args).current_dir(cwd).env(commands::REVIEW_ENV.0, commands::REVIEW_ENV.1).stdin(Stdio::null()).kill_on_drop(true);
        let done = self.runtime.block_on(async move { tokio::time::timeout(Duration::from_millis(pr::REVIEW_TIMEOUT_MS), command.output()).await });
        let output = done.map_err(|_| "the review ran out of time".to_string())?.map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err(format!("claude left with {:?}", output.status.code()));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }
    fn has_board(&self, repo: &str) -> Result<bool, String> {
        Ok(self.project_of(repo).is_some())
    }
    fn open_card(&self, card: &CardRequest) -> Result<(), String> {
        let dir = self.project_of(&card.repo).ok_or_else(|| format!("no project owns {}", card.repo))?;
        let project_id = topics_server_tasks::pure::board_base::project_id_for_path(&dir);
        let input: CreateTaskInput = serde_json::from_value(json!({
            "projectId": project_id, "text": card.title, "description": card.description, "status": "review",
            "createdBy": "cron:revisione-pr", "idempotencyKey": card.idempotency_key,
        }))
        .map_err(|e| e.to_string())?;
        let task = board_of(&self.app)?.write(move |s| s.create(&input)).map_err(|e| e.to_string())?;
        self.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": project_id, "task": task }));
        Ok(())
    }
    fn log(&self, message: &str, error: Option<&str>) {
        eprintln!("[RevisionePR] {message} {}", error.unwrap_or_default());
    }
}

fn pr_review(app: &Arc<App>) {
    if quiet_skip("automatic PR review (GitHub)") {
        return;
    }
    let env: jsx::Env = std::env::vars().collect();
    let Some(config): Option<PrReviewConfig> = pr::read_pr_review_config(&env, &dirs::app_data_dir()) else { return };
    let period = Duration::from_millis(config.interval_ms.max(1_000.0) as u64);
    let deps = Reviews { app: app.clone(), runtime: tokio::runtime::Handle::current() };
    every(Duration::ZERO, period, move || {
        if let Err(error) = pr::tick_pr_review(&config, &deps) {
            deps.log("giro di revisione fallito", Some(&error)); // allow-italian: log line Bun writes
        }
    });
}

/// `startBacklogTriage`: look every ten minutes whether one of the two slots of
/// the day is due for a board that switched the sorting on. Only the server that
/// may resume asks the model.
fn backlog_slots(app: &Arc<App>, first: Duration, svc: impl Triage + Send + 'static) {
    let weak = Arc::downgrade(app);
    every(first, Duration::from_millis(CHECK_EVERY_MS), move || {
        let Some(app) = weak.upgrade() else { return };
        let allowed = app.services.find::<PrimaryRole>().is_none_or(|role| !role.lease_attached() || (!role.is_boot_hold_active() && role.is_primary()));
        if !allowed {
            return;
        }
        if let Err(error) = own_connection(&app).and_then(|db| run_backlog_triage(&db, &svc).map(drop)) {
            eprintln!("[backlog-triage] round failed: {error}");
        }
    });
}

pub(super) fn start(app: &Arc<App>) {
    pr_review(app);
    // The e2e server asks no model by itself.
    if !e2e() && !quiet_skip("backlog triage (model call)") {
        let first = boot_timer_delay(90_000.0, &topics_server_shared::api::process_env());
        backlog_slots(app, Duration::from_millis(first as u64), Cards { app: app.clone(), runtime: tokio::runtime::Handle::current() });
    }
}

#[cfg(test)]
mod backlog_tests {
    use super::*;
    use serde_json::Value;

    /// The real ports at eight in the morning, with a model that always says «todo».
    struct Morning(Cards);

    impl Triage for Morning {
        fn now_ms(&self) -> i64 {
            self.0.now_ms()
        }
        fn date_ms(&self, date: &str) -> Option<i64> {
            self.0.date_ms(date)
        }
        fn local_day_and_hour(&self, _: i64) -> (String, i64) {
            ("2026-01-01".into(), 8)
        }
        fn ask(&self, _: &str, _: &str) -> Result<String, String> {
            Ok(r#"[{"id":"a","action":"todo","reason":"ready"}]"#.into())
        }
        fn commit_on_main(&self, board: &str, sha: &str) -> Result<bool, String> {
            self.0.commit_on_main(board, sha)
        }
        fn has_second_model(&self) -> bool {
            false
        }
        fn owner_asked(&self, task_id: &str) -> Result<bool, String> {
            self.0.owner_asked(task_id)
        }
        fn update(&self, change: &Value) -> Result<(), String> {
            self.0.update(change)
        }
        fn add_comment(&self, comment: &Value) -> Result<(), String> {
            self.0.add_comment(comment)
        }
        fn owner_asked(&self, task_id: &str) -> Result<bool, String> {
            self.0.owner_asked(task_id)
        }
        fn archive(&self, task_id: &str) -> Result<(), String> {
            self.0.archive(task_id)
        }
        fn owner_asked(&self, task_id: &str) -> Result<bool, String> {
            self.0.owner_asked(task_id)
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_armed_slot_round_sorts_the_backlog_of_a_board_that_asked_once() {
        let (_at, app) = crate::wire::switch_on_tests::built("backlog").await;
        app.ctx
            .db
            .write(|db| {
                db.execute("INSERT INTO board_settings (project_id, backlog_triage) VALUES ('p', 1)", [])?;
                db.execute("INSERT INTO tasks (id, text, project_id, status, created_at, updated_at) VALUES ('a', 't', 'p', 'backlog', '2025-12-31T00:00:00.000Z', '2025-12-31T00:00:00.000Z')", []).map(drop)
            })
            .await
            .unwrap();
        backlog_slots(&app, Duration::ZERO, Morning(Cards { app: app.clone(), runtime: tokio::runtime::Handle::current() }));
        let read = |sql: &'static str| app.ctx.db.read_blocking(|db| db.query_row(sql, [], |r| r.get::<_, Option<String>>(0))).unwrap_or_default();
        for _ in 0..200 {
            if read("SELECT summary FROM backlog_triage_runs").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(read("SELECT slot FROM backlog_triage_runs").as_deref(), Some("2026-01-01@07"));
        assert_eq!(read("SELECT status FROM tasks WHERE id = 'a'").as_deref(), Some("todo"));
    }
}
