//! `services/entry-ci-gate.ts`: the pull request CI at the door of review, on a
//! board with no commands of its own. A red pull request goes back to its author
//! and a CI still running keeps the card out of review. The wait runs inside the
//! delivery job, so nobody is held by it; its deadline is written on the card per
//! delivered commit.

use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_review::api::checks::Brakes;
use topics_server_review::api::ci::Spawn;
use topics_server_tasks::reconciler::ReviewCi;

use crate::wire::landing::LandingDesk;
use crate::wire::review_ci::{ci_red_message, read_review_ci, Asked, Read, DEADLINE_MS, NOTE_PREFIX};
use crate::wire::tasks::date_ms;

use super::{git, read, settings, write, Env};

pub(crate) const POLL: Duration = Duration::from_secs(60);
const NAP: Duration = Duration::from_millis(500);
/// Head of the wait key on the card: a delivery holding one only waits on GitHub.
const WAIT_KEY: &str = "pr:";
const CALL_CAP_MS: u64 = 60_000;

/// `null`: the delivery goes on. `{interrupted}`: the card left this delivery, or
/// the server is stopping. `{ok: false, comment, code}`: back to the author.
pub(super) fn gate(env: &Env, task_id: &str, project_id: &str) -> Value {
    let spawner = crate::wire::tasks_api::host::spawner();
    let runtime = tokio::runtime::Handle::try_current().ok();
    let run = move |argv: &[&str], cwd: &str| {
        let Some(runtime) = &runtime else { return (-1, String::new()) };
        let argv = topics_server_review::api::ci::argv(argv);
        let got = runtime.block_on(spawner.run(&argv, cwd, CALL_CAP_MS));
        (i32::try_from(got.code).unwrap_or(-1), got.out)
    };
    waited(env, task_id, project_id, &run, POLL)
}

fn waited(env: &Env, task_id: &str, project_id: &str, run: Read<'_>, poll: Duration) -> Value {
    let Some((repo, branch, commit)) = delivery(env, task_id, project_id) else { return Value::Null };
    match settled(env, task_id, &Delivered { repo: &repo, branch: &branch, commit: &commit }, run, poll) {
        Settled::Left => json!({ "interrupted": true }),
        Settled::Refused(comment) => json!({ "ok": false, "comment": comment, "code": "review_ci_red" }),
        Settled::Enters => Value::Null,
    }
}

pub(crate) struct Delivered<'a> {
    pub repo: &'a str,
    pub branch: &'a str,
    pub commit: &'a str,
}

pub(crate) enum Settled {
    /// The card left this delivery, or the server is stopping.
    Left,
    /// What the author has to read.
    Refused(String),
    Enters,
}

/// Waits until GitHub has settled or the deadline passed.
pub(crate) fn settled(env: &Env, task_id: &str, delivered: &Delivered<'_>, run: Read<'_>, poll: Duration) -> Settled {
    let Delivered { repo, branch, commit } = *delivered;
    let key = format!("{WAIT_KEY}{commit}");
    let kept = card(env, task_id);
    let until = kept.as_ref().filter(|c| c.wait_key.as_deref() == Some(&key)).and_then(|c| c.wait_until.as_deref()).and_then(date_ms).map(|ms| ms as i64);
    let until = until.unwrap_or_else(|| {
        let until = js::now_ms() + DEADLINE_MS;
        store_wait(env, task_id, Some((&key, &js::iso_time(until))));
        until
    });
    let entered = kept.map(|c| c.status);
    let short = commit.get(..8).unwrap_or(commit).to_string();
    let mut said = false;
    let found = loop {
        if is_stopping(env) || card(env, task_id).map(|c| c.status) != entered {
            return Settled::Left;
        }
        let ci = read_review_ci(&Asked { repo, branch, commit, since: Some(until - DEADLINE_MS), now: js::now_ms() }, run);
        let ReviewCi::Waiting { .. } = ci else { break ci };
        if !said {
            let at = js::iso_time(until);
            let at = at.get(11..16).unwrap_or("");
            note(env, task_id, &format!("non conclusa su `{short}`, la card entra in review quando è verde (attesa fino alle {at}Z al massimo).")); // allow-italian: note on the card
            said = true;
        }
        let left = Duration::from_millis(u64::try_from(until - js::now_ms()).unwrap_or(0));
        // In short naps: a stopping server is not waited for a whole poll.
        let end = std::time::Instant::now() + poll.min(left);
        while std::time::Instant::now() < end && !is_stopping(env) {
            std::thread::sleep(end.saturating_duration_since(std::time::Instant::now()).min(NAP));
        }
    };
    // An expired wait stays on the card: the same commit does not wait a second hour.
    if let ReviewCi::Expired { why } = &found {
        note(env, task_id, &format!("attesa scaduta su `{short}` ({why}): entra in review senza verde, tocca a una persona guardare la CI e decidere.")); // allow-italian: note on the card
    } else {
        store_wait(env, task_id, None);
    }
    match found {
        ReviewCi::Unread => note(env, task_id, "non letta (nessuna PR aperta o GitHub non risponde). Entra in review senza."), // allow-italian: note on the card
        ReviewCi::Red { name } => {
            note(env, task_id, &format!("rossa su `{short}` (`{name}`): la consegna torna all'agente.")); // allow-italian: note on the card
            return Settled::Refused(ci_red_message(commit, &name));
        }
        ReviewCi::Go { conflict: true, .. } => {
            note(env, task_id, &format!("la PR di `{short}` è in conflitto col ramo di integrazione: la consegna torna all'agente.")); // allow-italian: note on the card
            let work = topics_server_core::work_branch::of(std::path::Path::new(repo));
            return Settled::Refused(format!("The pull request of `{short}` conflicts with {work}, so GitHub cannot run its CI. Rebase your branch on `origin/{work}`, push and put the card back in review."));
        }
        ReviewCi::Go { .. } if said => note(env, task_id, &format!("conclusa su `{short}`, la card va in review.")), // allow-italian: note on the card
        _ => {}
    }
    Settled::Enters
}

fn is_stopping(env: &Env) -> bool {
    env.app.services.find::<Brakes>().is_some_and(|b| b.stopping())
}

/// `(repo, branch, commit)` of a delivery on a board that declares no checks.
fn delivery(env: &Env, task_id: &str, project_id: &str) -> Option<(String, String, String)> {
    let project = project_id.to_string();
    let raw = read(env, move |c| c.query_row("SELECT review_checks FROM board_settings WHERE project_id = ?1", [project], |r| r.get::<_, Option<String>>(0)).optional()).ok()?;
    if !settings::review_checks(raw.flatten().as_deref()).is_empty() {
        return None;
    }
    let found = env.app.services.find::<LandingDesk>()?.delivery_ref(task_id)?;
    let (code, out) = git(&found.repo_path, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", found.branch)], 30)?;
    let commit = out.trim().to_string();
    (code == 0 && !commit.is_empty()).then_some((found.repo_path, found.branch, commit))
}

struct Card {
    status: String,
    wait_key: Option<String>,
    wait_until: Option<String>,
}

fn card(env: &Env, task_id: &str) -> Option<Card> {
    let task = task_id.to_string();
    read(env, move |c| {
        c.query_row("SELECT status, review_wait_key, review_wait_until FROM tasks WHERE id = ?1", [task], |r| Ok(Card { status: r.get(0)?, wait_key: r.get(1)?, wait_until: r.get(2)? })).optional()
    })
    .ok()
    .flatten()
}

fn store_wait(env: &Env, task_id: &str, wait: Option<(&str, &str)>) {
    let task = task_id.to_string();
    let wait = wait.map(|(key, until)| (key.to_string(), until.to_string()));
    let stored = write(env, move |c| topics_server_tasks::rows::set_review_wait(c, &task, wait.as_ref().map(|(k, u)| (k.as_str(), u.as_str()))));
    if let Err(error) = stored {
        eprintln!("[review-gate] the CI wait was not written: {error}");
    }
}

/// The gate counts more than its note.
fn note(env: &Env, task_id: &str, text: &str) {
    let input = json!({ "taskId": task_id, "author": "system", "kind": "comment", "content": format!("{NOTE_PREFIX} {text}"), "replaces": NOTE_PREFIX, "once": true });
    if let Err(error) = crate::wire::tasks_api::call(env, "svc_add_comment", vec![input]) {
        eprintln!("[review-gate] note on {task_id}: {error}");
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::process::Command;

    use super::*;

    /// An app with one card in progress whose branch is in a repository of a board without checks.
    fn card_with_a_branch(root: &std::path::Path) -> (Env, String) {
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).expect("repository");
        let git = |args: &[&str]| {
            let ok = Command::new("git").arg("-C").arg(&repo).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).status().expect("git").success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["commit", "-q", "--allow-empty", "-m", "base"]);
        git(&["branch", "topics/card"]);
        let data = root.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).expect("database"));
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = topics_server_core::Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: root.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let env = Env { app: crate::App::build(ctx, root.to_path_buf(), 1) };
        let path = repo.to_string_lossy().into_owned();
        let board = topics_server_tasks::pure::board_base::project_id_for_path(&path);
        let card_of = board.clone();
        write(&env, move |c| {
            c.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', ?1, 'now', 'now')", [path])?;
            c.execute("INSERT INTO tasks (id, project_id, text, status, delivery_branch, created_at, updated_at) VALUES ('c', ?1, 'x', 'in_progress', 'topics/card', '2026-01-01', '2026-01-01')", [card_of])
        })
        .expect("rows");
        (env, board)
    }

    fn pull_request(repo: &str, rollup: &str) -> (i32, String) {
        let out = Command::new("git").arg("-C").arg(repo).args(["rev-parse", "topics/card"]).output().expect("git");
        let tip = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (0, format!(r#"{{"state":"OPEN","mergeable":"MERGEABLE","headRefOid":"{tip}","statusCheckRollup":[{rollup}]}}"#))
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_board_with_no_checks_waits_for_the_pull_request_ci() {
        let root = std::env::temp_dir().join(format!("entry-ci-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("folder");
        let at = std::fs::canonicalize(&root).expect("folder");
        tokio::task::spawn_blocking(move || {
            let (env, board) = card_with_a_branch(&at);
            let red = |_: &[&str], cwd: &str| pull_request(cwd, r#"{"name":"e2e","conclusion":"FAILURE","status":"COMPLETED"}"#);
            let refused = waited(&env, "c", &board, &red, Duration::from_millis(10));
            assert_eq!((refused["code"].as_str(), refused["ok"].as_bool()), (Some("review_ci_red"), Some(false)), "{refused}");
            let asked = Cell::new(0);
            let running_then_green = |_: &[&str], cwd: &str| {
                asked.set(asked.get() + 1);
                let state = if asked.get() < 3 { r#""status":"IN_PROGRESS""# } else { r#""status":"COMPLETED","conclusion":"SUCCESS""# };
                pull_request(cwd, &format!(r#"{{"name":"e2e",{state}}}"#))
            };
            assert_eq!(waited(&env, "c", &board, &running_then_green, Duration::from_millis(10)), Value::Null);
            assert_eq!(asked.get(), 3);
            assert_eq!(card(&env, "c").expect("card").wait_key, None);
        })
        .await
        .expect("gate");
        let _ = std::fs::remove_dir_all(&root);
    }
}
