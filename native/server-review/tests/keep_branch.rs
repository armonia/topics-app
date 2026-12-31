//! `keep_branch` closes the pull request and leaves the branch on origin.  @covers LAND-36

use std::sync::{Arc, Mutex};

use topics_server_review::api::ci::{close_ci_draft, Gh, Spawn, Spawned};

#[derive(Default)]
struct Shell(Mutex<Vec<String>>);

#[async_trait::async_trait]
impl Spawn for Shell {
    async fn run(&self, argv: &[String], _cwd: &str, _cap_ms: u64) -> Spawned {
        let line = argv.join(" ");
        self.0.lock().unwrap().push(line.clone());
        let out = if line.starts_with("git symbolic-ref") {
            "main"
        } else if line.starts_with("git remote get-url") {
            "https://github.com/o/r.git"
        } else if line.starts_with("gh pr list") {
            r#"[{"number":7,"url":"u"}]"#
        } else {
            ""
        };
        Spawned { code: 0, out: out.into(), err: String::new() }
    }
}

#[tokio::test]
async fn a_kept_branch_is_never_deleted_and_its_pull_request_is_closed() {
    for close_pr in [true, false] {
        let shell = Arc::new(Shell::default());
        let gh = Gh { spawn: shell.clone(), home: "/".into() };
        let done = close_ci_draft(&gh, "/checkout", "topics/x", "why", close_pr, true).await;
        let ran = shell.0.lock().unwrap().join("\n");
        assert!(!ran.contains("--delete"), "{ran}");
        assert_eq!(ran.contains("gh pr close 7"), close_pr, "{ran}");
        assert_eq!((done.pr.map(|p| p.number), done.branch_deleted), (close_pr.then_some(7), false));
    }
}
