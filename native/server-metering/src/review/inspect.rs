//! The inspector behind the scheduled review
//! (`server/services/scheduled-review-inspect.ts`): a throwaway checkout of the
//! delivered commit, main merged in memory, the touched tests run one by one.

use std::path::{Path, PathBuf};

use topics_server_core::{work_branch, worktree_birth};

use super::js::{self, pattern};
use super::nocode::lines;
use super::pass::{InspectionReport, TestFailure};
use super::ports::{ProcessRequest, ReviewSystem};
use super::sense::{LONG_MS, QUERY_MS, WRITE_MS};

const TEST_RUN_TIMEOUT_MS: u64 = 5 * 60_000;
const MAX_TEST_FILES: usize = 12;

pattern!(TEST_FILE, r"\.(test|spec)\.[jt]sx?$");
// E2E specs need a browser, which a scheduled pass never launches.
pattern!(E2E_FOLDER, "(^|/)e2e/");

/// Folders of the repository with installed packages of their own: the root and the web client.
const PACKAGE_DIRS: [&str; 2] = ["", "client"];
/// The roots of the unit suite the CI runs (`SUITE_ROOTS` of `scripts/test-unit-shards.ts`).
const CI_UNIT_ROOTS: [&str; 9] = ["client/src", "server", "runtime", "shared", "relay", "tests/unit", "tests/integration", "scripts", "cli"];
const TURN_HOST_CRATE: &str = "native/turn-host";

/// Where a checkout has its own turn host, once built.
pub fn turn_host_path() -> String {
    format!("{TURN_HOST_CRATE}/target/release/turn-host{}", std::env::consts::EXE_SUFFIX)
}

#[derive(Debug, Clone, Default)]
pub struct InspectOptions {
    /// The pull request CI ran the unit suite green on this very commit.
    pub unit_ran_in_ci: bool,
    /// Where to look for a built turn host, first match wins.
    pub turn_hosts: Vec<PathBuf>,
}

impl InspectOptions {
    fn turn_host(&self) -> Option<PathBuf> {
        self.turn_hosts.iter().find(|bin| bin.is_file()).cloned()
    }

    /// Ran green in the CI of this commit: not run again.
    fn ran_in_ci(&self, file: &str) -> bool {
        let unit = |f: &str| f.ends_with(".test.ts") || f.ends_with(".test.tsx");
        self.unit_ran_in_ci && unit(file) && CI_UNIT_ROOTS.iter().any(|root| file.strip_prefix(root).is_some_and(|rest| rest.starts_with('/')))
    }
}

fn is_runnable(file: &str) -> bool {
    TEST_FILE.is_match(file) && !E2E_FOLDER.is_match(file)
}

/// The test files of a delivery a reviewer runs, the first dozen.
pub(super) fn runnable_tests(files: &[String]) -> Vec<String> {
    files.iter().filter(|f| is_runnable(f)).take(MAX_TEST_FILES).cloned().collect()
}

/// A setting of the server itself: a delivery's test never gets one, nor a data folder
/// that would override its own. Whoever starts `bun` leaves these out.
pub fn is_server_setting(name: &str) -> bool {
    name.starts_with("TOPICS_") || name == "DATA_DIR" || name == "APP_DATA_DIR"
}
pattern!(FAIL_LINE, format!(r"^\(fail\)[{s}]+([^\n\r\u{{2028}}\u{{2029}}]+?)(?:[{s}]+\[[0-9.]+m?s\])?[{s}]*$", s = js::SPACE));
pattern!(TREE_LINE, "^[0-9a-f]{40,64}");

/// Names of the failed tests in a `bun test` log.
pub fn failed_test_names(output: &str) -> Vec<String> {
    lines(output).filter_map(|line| Some(FAIL_LINE.captures(line)?.get(1)?.as_str().to_string())).collect()
}

/// The conflicting files `git merge-tree --write-tree --name-only` lists after the tree line.
pub fn conflicted_files(stdout: &str) -> Vec<String> {
    let all: Vec<&str> = lines(stdout).collect();
    match all.iter().position(|l| l.is_empty()) {
        Some(blank) if blank > 1 => all[1..blank].iter().filter(|l| !l.is_empty()).map(|l| l.to_string()).collect(),
        _ => Vec::new(),
    }
}

pub fn inspect_delivery(repo: &Path, task_id: &str, commit: &str, files: &[String], options: &InspectOptions, system: &(impl ReviewSystem + ?Sized)) -> Result<InspectionReport, String> {
    let git = |args: &[&str], timeout: u64| system.run_git(repo, args, timeout, &[]);
    let unmeasured = |why: String| Ok(InspectionReport::Unmeasured { why });
    // A fetch that fails inspects against the main this machine has.
    let work = work_branch::of(repo);
    git(&["fetch", "--quiet", "origin", &work], WRITE_MS);
    let unrelated = work_branch::origin_is_unrelated(&work, |args| git(args, QUERY_MS).code);
    let main = if unrelated { work.clone() } else { format!("origin/{work}") };
    let merge = git(&["merge-tree", "--write-tree", "--name-only", &main, commit], QUERY_MS);
    if merge.code == 1 && TREE_LINE.is_match(&merge.stdout) {
        return Ok(InspectionReport::Conflict { files: conflicted_files(&merge.stdout), unrelated });
    }
    if merge.code != 0 {
        return unmeasured(format!("merge-tree: {}", js::head(js::trim(&merge.stderr), 200)));
    }

    let (mut tested, tests): (Vec<String>, Vec<String>) = files.iter().filter(|f| is_runnable(f)).cloned().partition(|f| options.ran_in_ci(f));
    let tests: Vec<String> = tests.into_iter().take(MAX_TEST_FILES).collect();
    if tests.is_empty() {
        return Ok(InspectionReport::Green { tested });
    }

    let dir = system.scratch_dir("node-checks")?.join(format!("review-{}", js::head(task_id, 8)));
    let at = dir.to_string_lossy().into_owned();
    let report = (|| {
        let (code, stderr) = match worktree_birth::by_turn_host(repo, &dir, &["--detach", &at, commit]) {
            Some(born) => (born.code, born.stderr),
            None => {
                let add = git(&["worktree", "add", "--detach", &at, commit], LONG_MS);
                (add.code, add.stderr)
            }
        };
        if code != 0 {
            return unmeasured(format!("worktree add: {}", js::head(js::trim(&stderr), 200)));
        }
        // The checkout has no installed packages of its own: the repository's are reused.
        for package in PACKAGE_DIRS {
            let (modules, link) = (repo.join(package).join("node_modules"), dir.join(package).join("node_modules"));
            if modules.exists() && dir.join(package).exists() && !link.exists() {
                link_dir(&modules, &link).map_err(|e| e.to_string())?;
            }
        }
        // Code not reviewed yet runs with a home of its own, never the live folders.
        let home = dir.join(".review-home");
        std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
        // A checkout has no built turn host: the machine's one is lent, by variable and
        // at the path the harness reads.
        let needs_host = dir.join(TURN_HOST_CRATE).join("Cargo.toml").exists();
        let turn_host = options.turn_host();
        if let Some(bin) = turn_host.as_ref().filter(|_| needs_host) {
            let lent = dir.join(turn_host_path());
            lent.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| link_file(bin, &lent)).map_err(|e| e.to_string())?;
        }
        let home = home.to_string_lossy();
        let mut env: Vec<(String, String)> = [("HOME", &*home), ("USERPROFILE", &*home), ("NODE_ENV", "test")].map(|(k, v)| (k.to_string(), v.to_string())).to_vec();
        if let Some(bin) = &turn_host {
            env.push(("TOPICS_TURN_HOST_BIN".into(), bin.to_string_lossy().into_owned()));
        }
        let mut failures = Vec::new();
        for file in &tests {
            if !dir.join(file).exists() {
                continue; // deleted by the delivery
            }
            let run = system.run(ProcessRequest {
                argv: vec!["bun".to_string(), "test".to_string(), file.clone()],
                cwd: dir.clone(),
                env: env.clone(),
                stdin: None,
                timeout_ms: TEST_RUN_TIMEOUT_MS,
            });
            if run.spawn_failed {
                return unmeasured(format!("bun test: {}", run.spawn_error.as_deref().unwrap_or("did not start")));
            }
            if run.timed_out {
                return unmeasured(format!("bun test {file}: timeout"));
            }
            if run.exit_code != Some(0) {
                // Without the host a red says nothing about the delivery.
                if needs_host && turn_host.is_none() {
                    return unmeasured(format!("bun test {file}: red with no turn-host binary on this machine"));
                }
                let names = failed_test_names(&format!("{}\n{}", run.stdout, run.stderr));
                if names.is_empty() {
                    failures.push(TestFailure { file: file.clone(), test: None });
                } else {
                    failures.extend(names.into_iter().take(3).map(|test| TestFailure { file: file.clone(), test: Some(test) }));
                }
            }
        }
        tested.extend(tests);
        Ok(if failures.is_empty() { InspectionReport::Green { tested } } else { InspectionReport::Red { failures } })
    })();
    git(&["worktree", "remove", "--force", &at], LONG_MS);
    let _ = std::fs::remove_dir_all(&dir); // the scratch sweep takes what stays
    report
}

#[cfg(unix)]
pub fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
pub fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_dir(target, link)
}

#[cfg(unix)]
fn link_file(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn link_file(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_file(target, link)
}
