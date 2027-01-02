//! What the scheduled review runs of a delivery, and with what: the cases of
//! `server/services/scheduled-review-inspect.test.ts` on a repository made here. Git
//! is real; the test runner is a stand-in that keeps what it was asked (LAND-34).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use topics_server_metering::review::api::{inspect_delivery, is_server_setting, turn_host_path, InspectOptions, InspectionReport};
use topics_server_metering::review::ports::{GitResult, ProcessRequest, ProcessResult, ReviewSystem};

struct Bench {
    base: PathBuf,
    repo: PathBuf,
    commit: String,
    exit: i32,
    asked: Mutex<Vec<ProcessRequest>>,
    /// Was the built host at the path the harness reads, while the test ran?
    lent: Mutex<Vec<bool>>,
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

fn git(dir: &Path, args: &[&str]) -> GitResult {
    let who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"];
    let out = Command::new("git").arg("-C").arg(dir).args(who).args(args).output().expect("git");
    GitResult { code: out.status.code().unwrap_or(124), stdout: String::from_utf8_lossy(&out.stdout).trim().into(), stderr: String::from_utf8_lossy(&out.stderr).into() }
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    std::fs::write(path, text).expect("write");
}

impl Bench {
    /// A repository with `files` delivered over main, published on `origin`.
    fn new(name: &str, files: &[&str], exit: i32) -> Bench {
        let base = std::env::temp_dir().join(format!("scheduled-inspect-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).expect("mkdir");
        let run = |args: &[&str]| assert_eq!(git(&repo, args).code, 0, "git {args:?}");
        run(&["init", "-q"]);
        write(&repo.join("a.txt"), "a");
        write(&repo.join("client/package.json"), "{}");
        run(&["add", "-A"]);
        run(&["commit", "-qm", "main"]);
        assert_eq!(git(&base, &["init", "-q", "--bare", "origin.git"]).code, 0);
        run(&["remote", "add", "origin", &base.join("origin.git").to_string_lossy()]);
        run(&["push", "-q", "origin", "main"]);
        run(&["checkout", "-qb", "work"]);
        for file in files {
            write(&repo.join(file), "x");
        }
        run(&["add", "-A"]);
        run(&["commit", "-qm", "work"]);
        let commit = git(&repo, &["rev-parse", "HEAD"]).stdout;
        // Installed packages, which a fresh checkout does not have.
        write(&repo.join("node_modules/one/index.js"), "");
        write(&repo.join("client/node_modules/two/index.js"), "");
        Bench { base, repo, commit, exit, asked: Mutex::default(), lent: Mutex::default() }
    }

    fn inspect(&self, files: &[&str], options: &InspectOptions) -> InspectionReport {
        let files: Vec<String> = files.iter().map(|f| f.to_string()).collect();
        inspect_delivery(&self.repo, "task-0001", &self.commit, &files, options, self).expect("report")
    }

    fn ran(&self) -> Vec<String> {
        self.asked.lock().expect("asked").iter().map(|r| r.argv[2].clone()).collect()
    }
}

impl ReviewSystem for Bench {
    fn run_git(&self, cwd: &Path, args: &[&str], _: u64, _: &[(&str, &str)]) -> GitResult {
        git(cwd, args)
    }
    fn run(&self, request: ProcessRequest) -> ProcessResult {
        assert!(request.cwd.join("node_modules/one").exists() && request.cwd.join("client/node_modules/two").exists(), "the packages are lent to the checkout");
        self.lent.lock().expect("lent").push(request.cwd.join(turn_host_path()).exists());
        self.asked.lock().expect("asked").push(request);
        ProcessResult { exit_code: Some(self.exit), stdout: "(fail) adds [1ms]\n".into(), ..Default::default() }
    }
    fn claude_bin(&self) -> Option<String> {
        None
    }
    fn scratch_dir(&self, name: &str) -> Result<PathBuf, String> {
        let dir = self.base.join("scratch").join(name);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir)
    }
}

fn green(tested: &[&str]) -> InspectionReport {
    InspectionReport::Green { tested: tested.iter().map(|t| t.to_string()).collect() }
}

/// What the pull request CI already ran green on this commit is not run again; a file
/// outside its suite still is.
#[test]
fn what_the_ci_ran_on_this_commit_is_not_run_again() {
    let files = ["server/a.test.ts", "landing/b.test.ts", "tests/e2e/c.spec.ts", "servers/d.test.ts"];
    let b = Bench::new("ci", &files, 0);
    let ran = InspectOptions { unit_ran_in_ci: true, ..Default::default() };
    assert_eq!(b.inspect(&files, &ran), green(&["server/a.test.ts", "landing/b.test.ts", "servers/d.test.ts"]));
    assert_eq!(b.ran(), ["landing/b.test.ts", "servers/d.test.ts"]);
    // Without that proof everything runs here.
    b.asked.lock().expect("asked").clear();
    assert_eq!(b.inspect(&files, &InspectOptions::default()), green(&["server/a.test.ts", "landing/b.test.ts", "servers/d.test.ts"]));
    assert_eq!(b.ran().len(), 3);
    // Only the CI's own: no checkout at all.
    b.asked.lock().expect("asked").clear();
    assert_eq!(b.inspect(&["server/a.test.ts"], &ran), green(&["server/a.test.ts"]));
    assert_eq!(b.ran(), Vec::<String>::new());
}

#[test]
fn a_test_gets_a_home_of_its_own_and_none_of_the_servers_settings() {
    let b = Bench::new("env", &["server/a.test.ts"], 0);
    b.inspect(&["server/a.test.ts"], &InspectOptions::default());
    let asked = b.asked.lock().expect("asked");
    let of = |name: &str| asked[0].env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
    assert!(of("HOME").is_some_and(|home| home.ends_with(".review-home")));
    // A data folder set here would override the one a test picks for itself.
    assert_eq!((of("APP_DATA_DIR"), of("TOPICS_DATA_DIR"), of("NODE_ENV").as_deref()), (None, None, Some("test")));
    for name in ["TOPICS_DATA_DIR", "TOPICS_LIVE_CHECKOUT", "DATA_DIR", "APP_DATA_DIR"] {
        assert!(is_server_setting(name), "{name}");
    }
    assert!(!is_server_setting("PATH") && !is_server_setting("NODE_ENV"));
}

#[test]
fn the_built_turn_host_is_lent_and_without_one_a_red_says_nothing() {
    let files = ["native/turn-host/Cargo.toml", "server/a.test.ts"];
    let red = Bench::new("host", &files, 1);
    let host = red.base.join("built/turn-host");
    write(&host, "binary");
    let lent = InspectOptions { turn_hosts: vec![red.base.join("missing"), host.clone()], ..Default::default() };
    assert!(matches!(red.inspect(&files, &lent), InspectionReport::Red { failures } if failures[0].test.as_deref() == Some("adds")));
    assert_eq!(*red.lent.lock().expect("lent"), [true]);
    let env = red.asked.lock().expect("asked")[0].env.clone();
    assert!(env.contains(&("TOPICS_TURN_HOST_BIN".into(), host.to_string_lossy().into_owned())));

    let why = match red.inspect(&files, &InspectOptions::default()) {
        InspectionReport::Unmeasured { why } => why,
        other => panic!("a red with no host proves nothing: {other:?}"),
    };
    assert!(why.contains("no turn-host binary"), "{why}");
}

/// `shared.txt` is delivered and main adds its own; `mirror` first makes origin's main a
/// history born again from one commit, with nothing in common with the local one.
fn main_moves(b: &Bench, mirror: bool) {
    let run = |args: &[&str]| assert_eq!(git(&b.repo, args).code, 0, "git {args:?}");
    run(&["checkout", "-q", "main"]);
    if mirror {
        let root = git(&b.repo, &["commit-tree", "HEAD^{tree}", "-m", "mirror"]).stdout;
        run(&["push", "-qf", "origin", &format!("{root}:main")]);
        assert_eq!(b.inspect(&["shared.txt"], &InspectOptions::default()), green(&[]));
    }
    write(&b.repo.join("shared.txt"), "theirs");
    run(&["add", "shared.txt"]);
    run(&["commit", "-qm", "theirs"]);
}

fn conflict(unrelated: bool) -> InspectionReport {
    InspectionReport::Conflict { files: vec!["shared.txt".into()], unrelated }
}

/// @covers KANBAN-CONFLICT-REBASE-01
#[test]
fn under_an_unrelated_origin_a_conflict_with_the_local_main_is_seen() {
    let b = Bench::new("unrelated", &["shared.txt"], 0);
    main_moves(&b, true);
    assert_eq!(b.inspect(&["shared.txt"], &InspectOptions::default()), conflict(true));
}

#[test]
fn a_related_origin_is_still_the_main_of_the_inspection() {
    let b = Bench::new("related", &["shared.txt"], 0);
    main_moves(&b, false);
    // Not published yet: origin's main is what the delivery has to merge into.
    assert_eq!(b.inspect(&["shared.txt"], &InspectOptions::default()), green(&[]));
    assert_eq!(git(&b.repo, &["push", "-q", "origin", "main"]).code, 0);
    assert_eq!(git(&b.repo, &["reset", "-q", "--hard", "HEAD~1"]).code, 0);
    assert_eq!(b.inspect(&["shared.txt"], &InspectOptions::default()), conflict(false));
}
