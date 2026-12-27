//! The inspector behind the scheduled review
//! (`server/services/scheduled-review-inspect.ts`): a throwaway checkout of the
//! delivered commit, main merged in memory, the touched tests run one by one.

use std::path::Path;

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

/// The test files of a delivery a reviewer runs, the first dozen.
pub(super) fn runnable_tests(files: &[String]) -> Vec<String> {
    files.iter().filter(|f| TEST_FILE.is_match(f) && !E2E_FOLDER.is_match(f)).take(MAX_TEST_FILES).cloned().collect()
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

pub fn inspect_delivery(repo: &Path, task_id: &str, commit: &str, files: &[String], system: &(impl ReviewSystem + ?Sized)) -> Result<InspectionReport, String> {
    let git = |args: &[&str], timeout: u64| system.run_git(repo, args, timeout, &[]);
    let unmeasured = |why: String| Ok(InspectionReport::Unmeasured { why });
    // A fetch that fails inspects against the main this machine has.
    git(&["fetch", "--quiet", "origin", "main"], WRITE_MS);
    let merge = git(&["merge-tree", "--write-tree", "--name-only", "origin/main", commit], QUERY_MS);
    if merge.code == 1 && TREE_LINE.is_match(&merge.stdout) {
        return Ok(InspectionReport::Conflict { files: conflicted_files(&merge.stdout) });
    }
    if merge.code != 0 {
        return unmeasured(format!("merge-tree: {}", js::head(js::trim(&merge.stderr), 200)));
    }

    let tests = runnable_tests(files);
    if tests.is_empty() {
        return Ok(InspectionReport::Green { tested: Vec::new() });
    }

    let dir = system.scratch_dir("node-checks")?.join(format!("review-{}", js::head(task_id, 8)));
    let at = dir.to_string_lossy().into_owned();
    let report = (|| {
        let add = git(&["worktree", "add", "--detach", &at, commit], LONG_MS);
        if add.code != 0 {
            return unmeasured(format!("worktree add: {}", js::head(js::trim(&add.stderr), 200)));
        }
        // The checkout has no installed packages of its own: the repository's are reused.
        let modules = repo.join("node_modules");
        if modules.exists() && !dir.join("node_modules").exists() {
            link_dir(&modules, &dir.join("node_modules")).map_err(|e| e.to_string())?;
        }
        // Code not reviewed yet runs with a home and a data folder of its own.
        let home = dir.join(".review-home");
        std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
        let data = home.join("data").to_string_lossy().into_owned();
        let home = home.to_string_lossy().into_owned();
        let env: Vec<(String, String)> = [("HOME", &home), ("USERPROFILE", &home), ("APP_DATA_DIR", &data), ("TOPICS_DATA_DIR", &data), ("NODE_ENV", &"test".to_string())]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect();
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
                let names = failed_test_names(&format!("{}\n{}", run.stdout, run.stderr));
                if names.is_empty() {
                    failures.push(TestFailure { file: file.clone(), test: None });
                } else {
                    failures.extend(names.into_iter().take(3).map(|test| TestFailure { file: file.clone(), test: Some(test) }));
                }
            }
        }
        Ok(if failures.is_empty() { InspectionReport::Green { tested: tests.clone() } } else { InspectionReport::Red { failures } })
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
