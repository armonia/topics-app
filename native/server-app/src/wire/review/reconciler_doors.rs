//! The doors of the reconciler's reviewer on this machine
//! (`services/reconciler-topics-review-doors.ts`, `-e2e-screens.ts`): two throwaway
//! checkouts (the delivery and its merge base), `bun test` in an environment of its
//! own, and a model session with no tools. Blocking.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use topics_server_claude_code::provider::usage_limit::parse_claude_usage_limit;
use topics_server_core::worktree_birth;
use topics_server_landing::history::TempDir;
use topics_server_metering::review::api::{delivery_diff, link_dir, new_sense_nonce, parse_screens_log, At, Checkout, ProbeRun, ReviewerDoors, ScreensReading};
use topics_server_metering::review::ports::{ProcessRequest, ProcessResult, ReviewSystem};
use topics_server_review::api::ci::GithubPort;
use topics_server_shared::server::provider_hold::{HoldRequest, ProviderHolds};

use super::reviewer_tools::Machine;

const QUERY_MS: u64 = 30_000;
const WRITE_MS: u64 = 120_000;
const LONG_MS: u64 = 600_000;
const TEST_TIMEOUT_MS: u64 = 5 * 60_000;
const MODEL_TIMEOUT_MS: u64 = 10 * 60_000;

/// A commit of the database becomes an argument of git and part of a folder's name.
pub(super) fn is_sha(commit: &str) -> bool {
    (7..=64).contains(&commit.len()) && commit.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn merge_base_of(machine: &Machine, repo: &Path, commit: &str) -> Option<String> {
    let work = topics_server_core::work_branch::of(repo);
    machine.run_git(repo, &["fetch", "--quiet", "origin", &work], WRITE_MS, &[]);
    [format!("origin/{work}"), work].iter().find_map(|main| {
        let base = machine.run_git(repo, &["merge-base", main, commit], QUERY_MS, &[]);
        (base.code == 0).then(|| base.stdout.trim().to_string())
    })
}

struct Trees {
    machine: Arc<Machine>,
    repo: PathBuf,
    root: PathBuf,
}

impl Trees {
    fn dir(&self, at: At) -> PathBuf {
        self.root.join(match at {
            At::Delivery => "delivery",
            At::Base => "base",
        })
    }

    fn git(&self, args: &[&str]) -> Result<(), String> {
        let out = self.machine.run_git(&self.repo, args, LONG_MS, &[]);
        if out.code == 0 { Ok(()) } else { Err(out.stderr.trim().chars().take(200).collect()) }
    }

    fn dispose(&self) {
        for at in [At::Delivery, At::Base] {
            let _ = self.git(&["worktree", "remove", "--force", &self.dir(at).to_string_lossy()]);
        }
        let _ = std::fs::remove_dir_all(&self.root); // the scratch sweep takes what stays
        let _ = self.git(&["worktree", "prune"]);
    }

    fn open(&self, at: At, reference: &str) -> Result<(), String> {
        let dir = self.dir(at);
        let target = dir.to_string_lossy();
        match worktree_birth::by_turn_host(&self.repo, &dir, &["--detach", &target, reference]) {
            Some(born) if born.code != 0 => Err(born.stderr.trim().chars().take(200).collect()),
            Some(_) => Ok(()),
            None => self.git(&["worktree", "add", "--detach", &target, reference]),
        }
        .map_err(|why: String| format!("worktree add: {why}"))?;
        // The client has packages of its own: without them a sound client test is red.
        for packages in ["node_modules", "client/node_modules"] {
            let (source, target) = (self.repo.join(packages), dir.join(packages));
            if source.exists() && !target.exists() && target.parent().is_some_and(Path::exists) {
                link_dir(&source, &target).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    /// A path of one checkout, `None` when a link in the tree would lead outside it.
    fn inside(&self, at: At, file: &str) -> Option<PathBuf> {
        let dir = self.dir(at);
        let mut known = dir.join(file);
        while known != dir && known.symlink_metadata().is_err() {
            known = known.parent()?.to_path_buf();
        }
        known.canonicalize().ok()?.starts_with(dir.canonicalize().ok()?).then(|| dir.join(file))
    }
}

impl Drop for Trees {
    fn drop(&mut self) {
        self.dispose();
    }
}

impl Checkout for Trees {
    fn test(&self, file: &str, at: At) -> Option<ProbeRun> {
        let home = self.root.join("home");
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let (home, data) = (text(&home), text(&home.join("data")));
        let own = [("HOME", &home), ("USERPROFILE", &home), ("APP_DATA_DIR", &data), ("TOPICS_DATA_DIR", &data), ("NODE_ENV", &"test".to_string())];
        let run = self.machine.run(ProcessRequest {
            argv: vec!["bun".into(), "test".into(), format!("./{file}")],
            cwd: self.dir(at),
            env: own.into_iter().map(|(k, v)| (k.to_string(), v.clone())).collect(),
            stdin: None,
            timeout_ms: TEST_TIMEOUT_MS,
        });
        (!run.spawn_failed).then(|| ProbeRun { exit: run.exit_code.unwrap_or(1), output: format!("{}\n{}", run.stdout, run.stderr), timed_out: run.timed_out })
    }
    fn read(&self, file: &str) -> Option<String> {
        let bytes = std::fs::read(self.inside(At::Delivery, file)?).ok()?;
        Some(String::from_utf8_lossy(&bytes).into_owned())
    }
    fn write(&self, file: &str, content: &str) {
        for at in [At::Delivery, At::Base] {
            let Some(path) = self.inside(at, file) else { continue };
            let made = path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::write(&path, content));
            if let Err(error) = made {
                eprintln!("[review] probe {} not written: {error}", path.display());
            }
        }
    }
}

pub(super) fn open_checkout(machine: &Arc<Machine>, repo: &Path, card_id: &str, commit: &str) -> Result<Box<dyn Checkout>, String> {
    let base = merge_base_of(machine, repo, commit).ok_or("no merge base with main")?;
    let card: String = card_id.chars().filter(char::is_ascii_alphanumeric).take(8).collect();
    let root = machine.scratch_dir("node-checks")?.join(format!("reviewer-{card}-{}", &commit[..commit.len().min(8)]));
    let trees = Trees { machine: machine.clone(), repo: repo.to_path_buf(), root };
    trees.dispose(); // what a run cut by a restart left behind
    trees.open(At::Delivery, commit)?;
    trees.open(At::Base, &base)?;
    std::fs::create_dir_all(trees.root.join("home")).map_err(|e| e.to_string())?;
    Ok(Box::new(trees))
}

/// What a `claude -p` run answered. A run that failed on the plan's usage limit
/// records the hold, so no reviewer starts until the plan opens again.
fn read_model_run(run: ProcessResult, holds: Option<&ProviderHolds>) -> Option<String> {
    let errored = serde_json::from_str::<Value>(&run.stdout).is_ok_and(|answer| answer["is_error"] == Value::Bool(true));
    if !run.spawn_failed && !run.timed_out && run.exit_code == Some(0) && !errored {
        return Some(run.stdout);
    }
    let holds = holds?;
    let now = holds.now();
    if let Some(limit) = parse_claude_usage_limit(&format!("{}\n{}", run.stdout, run.stderr), now as i64) {
        holds.set_provider_hold(HoldRequest { until_ms: limit.until_ms as f64, window: "usage_limit", reason: limit.reason, provider: None }, now);
    }
    None
}

/// One model session in an empty folder: no tools, no MCP, no skills, the prompt on stdin.
fn ask_model(machine: &Machine, prompt: &str, model: &str, holds: Option<&ProviderHolds>) -> Option<String> {
    let cwd = TempDir::new("reviewer-").ok()?;
    let bin = machine.claude_bin().unwrap_or_else(|| "claude".into());
    let flags = ["--output-format", "json", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "project", "--no-session-persistence"];
    let argv = [bin.as_str(), "-p", "--model", model].into_iter().chain(flags).map(str::to_string).collect();
    let run = machine.run(ProcessRequest {
        argv,
        cwd: cwd.path().to_path_buf(),
        env: vec![("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS".into(), "1".into())],
        stdin: Some(prompt.to_string()),
        timeout_ms: MODEL_TIMEOUT_MS,
    });
    read_model_run(run, holds)
}

/// `readE2eScreens`: the newest run of each workflow on the commit, for the counts
/// in the log of its "e2e screens" job.
pub(super) async fn read_e2e_screens(github: &dyn GithubPort, repo: &str, commit: &str, log_of: &(dyn Fn(i64) -> Option<String> + Sync)) -> ScreensReading {
    let runs = match github.runs(repo, commit).await {
        Ok(runs) => runs,
        Err(why) => return ScreensReading::Unreadable(why),
    };
    // An older run of the same workflow was superseded.
    let mut latest: BTreeMap<&str, i64> = BTreeMap::new();
    for run in &runs {
        let newest = latest.entry(&run.path).or_insert(run.id);
        *newest = run.id.max(*newest);
    }
    for id in latest.into_values() {
        let jobs = match github.jobs(repo, id).await {
            Ok(jobs) => jobs,
            Err(why) => return ScreensReading::Unreadable(why),
        };
        let Some(job) = jobs.iter().find(|j| matches!(j.name.as_str(), "e2e screens" | "e2e screens (pull request)")) else { continue };
        if job.status != "completed" {
            return ScreensReading::Running;
        }
        if job.conclusion.as_deref() == Some("skipped") {
            return ScreensReading::None;
        }
        return log_of(job.id).map_or_else(|| ScreensReading::Unreadable("GitHub did not give the log".into()), |log| parse_screens_log(&log));
    }
    ScreensReading::None
}

/// The doors of one review.
pub(super) struct RealDoors<'a> {
    pub machine: Arc<Machine>,
    pub repo: PathBuf,
    pub card_id: &'a str,
    pub commit: &'a str,
    pub model: &'a str,
    pub holds: Option<Arc<ProviderHolds>>,
    pub screens: &'a dyn Fn() -> ScreensReading,
    /// Asked before every model call, and counts the first: `false` stops the review.
    pub may_ask: &'a mut dyn FnMut() -> bool,
}

impl ReviewerDoors for RealDoors<'_> {
    fn files(&mut self) -> Option<Vec<String>> {
        let range = format!("{}..{}", merge_base_of(&self.machine, &self.repo, self.commit)?, self.commit);
        let out = self.machine.run_git(&self.repo, &["diff", "--name-only", &range], LONG_MS, &[]);
        (out.code == 0).then(|| out.stdout.lines().filter(|l| !l.is_empty()).map(str::to_string).collect())
    }
    fn diff(&mut self) -> Option<String> {
        delivery_diff(&self.repo, self.commit, &*self.machine)
    }
    fn screens(&mut self) -> ScreensReading {
        (self.screens)()
    }
    fn checkout(&mut self) -> Result<Box<dyn Checkout>, String> {
        open_checkout(&self.machine, &self.repo, self.card_id, self.commit)
    }
    fn ask(&mut self, prompt: &str) -> Option<String> {
        (self.may_ask)().then(|| ask_model(&self.machine, prompt, self.model, self.holds.as_deref())).flatten()
    }
    fn nonce(&mut self) -> Option<String> {
        new_sense_nonce()
    }
}

/// `providerHold() ?? providerHold(BOARD_HOLD_KEY)`.
pub(super) fn quota_spent(holds: Option<&ProviderHolds>) -> bool {
    /// The hold only the board obeys.
    const BOARD: &str = "claude-board";
    holds.is_some_and(|h| h.provider_hold(h.now(), None).or_else(|| h.provider_hold(h.now(), Some(BOARD))).is_some())
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::process::Command;

    use super::*;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_checkouts_have_the_clients_packages_and_nothing_leaves_them() {
        let folder = TempDir::new("reviewer-doors-").unwrap();
        let at = folder.path().canonicalize().unwrap();
        let (repo, outside, bin) = (at.join("repo"), at.join("outside"), at.join("bin"));
        for dir in [&repo.join("client/src"), &outside, &bin] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(outside.join("secret"), "s").unwrap();
        std::fs::write(bin.join("bun"), "#!/bin/sh\necho \"$HOME $PWD $*\"\n[ -d client/node_modules/only ] && echo ' 1 pass'\n").unwrap();
        std::fs::set_permissions(bin.join("bun"), std::fs::Permissions::from_mode(0o755)).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join(".gitignore"), "node_modules\n").unwrap();
        std::fs::write(repo.join("client/src/a.ts"), "base").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "base"]);
        git(&repo, &["switch", "-qc", "topics/fix"]);
        std::fs::write(repo.join("client/src/a.ts"), "fixed").unwrap();
        symlink(&outside, repo.join("out")).unwrap();
        symlink(outside.join("not-yet"), repo.join("dangling")).unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "fix"]);
        std::fs::create_dir_all(repo.join("client/node_modules/only")).unwrap();
        let head = git(&repo, &["rev-parse", "HEAD"]);

        let machine = Arc::new(Machine::staged(tokio::runtime::Handle::current(), &at.join("scratch"), &bin));
        tokio::task::spawn_blocking(move || {
            let trees = open_checkout(&machine, &repo, "card-1", &head).unwrap();
            let run = trees.test("client/src/a.test.ts", At::Delivery).unwrap();
            assert_eq!(run.exit, 0, "{}", run.output);
            assert!(run.output.contains(&format!("{}/scratch/node-checks/reviewer-card1-{}/home ", at.display(), &head[..8])), "{}", run.output);
            assert_eq!(trees.read("client/src/a.ts").as_deref(), Some("fixed"));
            for escape in ["../../../../outside/secret", "out/secret"] {
                assert_eq!(trees.read(escape), None, "{escape}");
            }
            for escape in ["out/zz.test.ts", "dangling/zz.test.ts", "dangling"] {
                trees.write(escape, "x");
            }
            assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 1);
            drop(trees);
            assert_eq!(git(&repo, &["worktree", "list"]).lines().count(), 1);
            // The packages of the repository are linked, never taken away with the checkout.
            assert!(repo.join("client/node_modules/only").is_dir());
        })
        .await
        .unwrap();
        drop(folder);
    }

    #[test]
    fn a_good_answer_that_quotes_the_wall_is_an_answer() {
        let said = |exit: i32, is_error: bool| ProcessResult {
            stdout: serde_json::json!({ "is_error": is_error, "result": "You've hit your limit · resets 3pm (UTC)" }).to_string(),
            exit_code: Some(exit),
            ..Default::default()
        };
        assert!(read_model_run(said(0, false), None).is_some());
        assert!(read_model_run(said(0, true), None).is_none());
        assert!(read_model_run(said(1, false), None).is_none());
    }
}
