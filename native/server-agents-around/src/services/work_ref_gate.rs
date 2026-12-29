//! A delivery names the requirement it changes, or it is not a delivery
//! (`server/services/work-ref-gate.ts`). Fail open, as the TypeScript.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::js;
use crate::ports::WorkRefRunner;

#[derive(Debug, Clone, PartialEq)]
pub struct WorkRefRun {
    pub code: Option<i32>,
    pub output: String,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct BoundedOutput {
    pub spawn_failed: bool,
    pub timed_out: bool,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// The project asks for the check when one of its CI workflows runs it.
pub fn ci_requires_work_ref(worktree: &Path) -> bool {
    let dir = worktree.join(".github").join("workflows");
    let Ok(entries) = fs::read_dir(&dir) else { return false };
    let mut names: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    names.sort();
    for path in names {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !name.ends_with(".yml") && !name.ends_with(".yaml") {
            continue;
        }
        match fs::read(&path) {
            Ok(bytes) if String::from_utf8_lossy(&bytes).contains("check-work-ref") => return true,
            Ok(_) => {}
            Err(_) => return false,
        }
    }
    false
}

/// The spec-flow CLI installed for the server living in `server_dir`.
pub fn spec_flow_cli(server_dir: &Path) -> Option<PathBuf> {
    let pkg = server_dir
        .ancestors()
        .map(|d| d.join("node_modules/@armonia-io/spec-flow/package.json"))
        .find(|p| p.is_file())?;
    let parsed: Value = serde_json::from_str(&fs::read_to_string(&pkg).ok()?).ok()?;
    let bin = parsed.get("bin")?;
    let rel = bin.as_str().or_else(|| bin.as_object()?.values().next()?.as_str()).filter(|r| !r.is_empty())?;
    let cli = pkg.parent()?.join(rel);
    cli.exists().then_some(cli)
}

/// origin's main, else the local one.
pub(super) fn default_base(runner: &dyn WorkRefRunner, worktree: &Path) -> Option<String> {
    ["refs/remotes/origin/main", "refs/heads/main"]
        .into_iter()
        .find(|r| runner.git(worktree, &["rev-parse", "--verify", "--quiet", &format!("{r}^{{commit}}")]).code == 0)
        .map(str::to_owned)
}

/// Runs spec-flow's check; every way of not getting a verdict is `None`.
pub fn default_check(runner: &dyn WorkRefRunner, worktree: &Path, base: &str) -> Option<WorkRefRun> {
    let at = worktree.display();
    let Some(cli) = runner.spec_flow_cli() else {
        eprintln!("[work-ref-gate] spec-flow CLI not installed with the server: check skipped for {at}");
        return None;
    };
    let r = runner.run_check(&cli, worktree, base);
    if r.spawn_failed {
        eprintln!("[work-ref-gate] spec-flow could not be spawned in {at}: check skipped");
        return None;
    }
    if r.timed_out {
        eprintln!("[work-ref-gate] spec-flow check-work-ref timed out in {at}: check skipped");
        return None;
    }
    let output = js::trim(&format!("{}\n{}", r.stderr, r.stdout)).to_owned();
    Some(WorkRefRun { code: r.exit_code, output })
}

/// spec-flow's own reasons, then the one gesture that fixes them.
pub fn work_ref_reason(output: &str) -> String {
    format!(
        "no commit of your branch declares the requirement it changes (spec-flow D24, the same `check-work-ref` the CI `gates` job runs):\n\
         {}\n\
         add a commit on your branch, even an empty one, whose message ends with the trailer `Req: <ID>` \
         (a `### Requirement:` of openspec/specs) or `Change: <name>` (a folder of openspec/changes), \
         e.g. `git commit --allow-empty -m \"Declare the requirement\" -m \"Req: <ID>\"`; \
         a reference that does not resolve is fixed the same way, naming one that exists. THEN set status='review'",
        js::trim(output)
    )
}

/// The refusal for the move to review; `None` lets the delivery go on.
pub fn work_ref_refusal(runner: &dyn WorkRefRunner, worktree: &Path) -> Option<String> {
    if !ci_requires_work_ref(worktree) {
        return None;
    }
    let base = default_base(runner, worktree)?;
    let run = default_check(runner, worktree, &base)?;
    (run.code == Some(1)).then(|| work_ref_reason(&run.output))
}

/// The same for a branch with no worktree: a detached throwaway checkout.
pub fn work_ref_refusal_for_branch(runner: &dyn WorkRefRunner, repo: &Path, branch: &str) -> std::io::Result<Option<String>> {
    let mut unique = [0u8; 6];
    getrandom::fill(&mut unique).map_err(|e| std::io::Error::other(e.to_string()))?;
    let unique: String = unique.iter().map(|b| format!("{b:02x}")).collect();
    let tmp = std::env::temp_dir().join(format!("work-ref-branch-{unique}"));
    fs::create_dir(&tmp)?;
    let dir = tmp.join("wt");
    let text = dir.to_string_lossy().into_owned();
    let added = runner.git(repo, &["worktree", "add", "--detach", "--quiet", &text, branch]).code == 0;
    let refusal = if added { work_ref_refusal(runner, &dir) } else { None };
    runner.git(repo, &["worktree", "remove", "--force", &text]);
    let _ = fs::remove_dir_all(&tmp);
    Ok(refusal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::GitOutput;
    use crate::services::mac_bridge::tests::Scratch;

    struct Fake(Option<BoundedOutput>);
    impl WorkRefRunner for Fake {
        fn git(&self, _: &Path, args: &[&str]) -> GitOutput {
            let code = i32::from(args.last().is_some_and(|a| a.starts_with("refs/remotes")));
            GitOutput { code, stdout: String::new(), stderr: String::new() }
        }
        fn git_write(&self, cwd: &Path, args: &[&str]) -> GitOutput {
            self.git(cwd, args)
        }
        fn spec_flow_cli(&self) -> Option<PathBuf> {
            self.0.as_ref().map(|_| "cli".into())
        }
        fn run_check(&self, _: &Path, _: &Path, base: &str) -> BoundedOutput {
            assert_eq!(base, "refs/heads/main");
            self.0.clone().unwrap_or_default()
        }
    }

    #[test]
    fn only_a_red_verdict_refuses() {
        let dir = Scratch::new("workref");
        let red = BoundedOutput { exit_code: Some(1), stderr: " missing ".into(), ..Default::default() };
        let refused = |r: Option<BoundedOutput>| work_ref_refusal(&Fake(r), &dir.0);
        assert_eq!(refused(Some(red.clone())), None, "CI does not ask");
        fs::create_dir_all(dir.0.join(".github/workflows")).expect("dir");
        fs::write(dir.0.join(".github/workflows/ci.yml"), "run: spec-flow check-work-ref").expect("ci");
        assert!(refused(Some(red.clone())).is_some_and(|m| m.contains("\nmissing\n")));
        for open in [
            None,
            Some(BoundedOutput { exit_code: Some(2), ..red.clone() }),
            Some(BoundedOutput { timed_out: true, ..red.clone() }),
            Some(BoundedOutput { spawn_failed: true, ..red }),
        ] {
            assert_eq!(refused(open), None);
        }
    }
}
