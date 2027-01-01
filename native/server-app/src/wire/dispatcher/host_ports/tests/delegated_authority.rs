//! @covers GUEST-15
//!
//! The authority the engine really gets: read from the server's database at
//! every question, never kept.

use super::*;

fn git(folder: &std::path::Path, args: &[&str]) {
    let done = std::process::Command::new("git").arg("-C").arg(folder).args(args).output().unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
}

/// The server's runtime, leaked for the process: `set_main_runtime` keeps the first one it sees.
/// Without it a question that starts git waits for ever on the engine's own thread.
fn server() -> &'static tokio::runtime::Runtime {
    static SERVER: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    SERVER.get_or_init(|| tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap())
}

/// Runs `test` on the engine's kind of thread, over a card a guest's tablet
/// queued on this computer. The project is a real repository in `repo`.
fn with_a_delegated_card(test: impl FnOnce(&Arc<App>, &DispatcherHost, &std::path::Path)) {
    let folder = folder();
    super::super::set_main_runtime(server().handle().clone());
    let app = {
        let _entered = server().enter();
        app(&folder)
    };
    let repo = folder.0.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["remote", "add", "origin", "https://example.com/team/repo.git"]);
    let host = DispatcherHost { app: app.clone() };
    let engine = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    engine.block_on(async {
        // The first question registers this computer.
        assert!(host.delegated_policy_for_task("card").is_none());
        let here: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT id FROM machines WHERE base_url IS NULL", [], |r| r.get(0))).unwrap();
        sql(
            &app,
            &format!(
                "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('project', 'repo', 'repo', '{}', 'x', 'x');
                 INSERT INTO devices (id, name, token_hash, created_at, role) VALUES ('tablet', 'Tablet', 'h', 1, 'guest');
                 INSERT INTO agent_start_capabilities (id, recipient_kind, recipient_id, project_id, machine_id, repository_key, model, effort,
                   max_duration_minutes, granted_by_person_id, granted_at)
                   VALUES ('cap', 'device', 'tablet', 'project', '{here}', 'example.com/team/repo', 'a', 'low', 30, 'owner', 1);
                 INSERT INTO tasks (id, project_id, text, status, machine_id, delegated_start_capability_id, run_initiator_device_id, created_at, updated_at)
                   VALUES ('card', 'project', 'a', 'todo', '{here}', 'cap', 'tablet', '2026-01-01', '2026-01-01');
                 INSERT INTO delegated_run_audit (capability_id, task_id, project_id, initiator_device_id, machine_id, repository_key, model, effort,
                   max_duration_minutes, max_attempts, fanout, phase, created_at, updated_at)
                   VALUES ('cap', 'card', 'project', 'tablet', '{here}', 'example.com/team/repo', 'a', 'low', 30, 1, 1, 'queued', 1, 1);",
                repo.display()
            ),
        );
        assert_eq!(host.delegated_policy_for_task("card").expect("a live policy")["id"], "cap");
        test(&app, &host, &repo);
    });
}

#[test]
fn the_engine_reads_the_authority_again_at_every_question() {
    with_a_delegated_card(|app, host, _| {
        let resume = || host.record_delegated_phase(json!({ "taskId": "card", "phase": "resume" })).unwrap().unwrap();
        assert!(resume().as_i64().is_some(), "a live authority gets its deadline");
        for ended in ["revoked_at = 2", "revoked_at = NULL, expires_at = 2"] {
            sql(app, &format!("UPDATE agent_start_capabilities SET {ended}"));
            assert!(host.delegated_policy_for_task("card").is_none(), "{ended}");
            assert_eq!(resume(), false, "{ended}");
        }
    });
}

/// The repository is the one the project's folder has now, not the one copied
/// into the grant.
#[test]
fn a_project_moved_to_another_repository_ends_a_local_authority() {
    with_a_delegated_card(|_, host, repo| {
        git(repo, &["remote", "set-url", "origin", "https://example.com/team/other.git"]);
        assert!(host.delegated_policy_for_task("card").is_none());
    });
}
