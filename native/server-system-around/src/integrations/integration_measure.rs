//! `server/services/integration-measure.ts`: one CI run over a batch of cards
//! merged on top of main.

use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::work_branch;
use topics_server_core::worktree_birth;

use super::jsx;
use super::ports::{GitOut, IntegrationHost};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationCard {
    pub task_id: String,
    pub commit: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub task_id: String,
    pub why: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct IntegrationMeasure {
    pub measured: Vec<String>,
    pub conflicts: Vec<Conflict>,
    pub verdict: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fault: Option<String>,
}

static LEFTOVER: LazyLock<Regex> = LazyLock::new(|| Regex::new("(^|/)topics-integrazione-[^/]+$").expect("constant"));

fn flag(run: &Value, key: &str) -> bool {
    run[key].as_bool().unwrap_or(false)
}

fn red(runs: &[Value]) -> bool {
    runs.iter().any(|r| !flag(r, "ok") && !flag(r, "notMeasured") && !flag(r, "timedOut"))
}

fn non_empty_lines(text: &str) -> impl Iterator<Item = &str> {
    jsx::trim(text).split('\n').filter(|l| !l.is_empty())
}

/// The detached checkout with git alone, git-crypt aware (`addWithGit` of
/// `services/worktree-add.ts`): a new worktree has no key of its own, so it is
/// added without a checkout, given the repository's key folder and then checked
/// out. Answers the exit code and stderr of the step that failed.
fn add_with_git(git: &impl Fn(&str, &[&str], &[(&str, &str)]) -> Result<GitOut, String>, repo: &str, dir: &str, base: &str) -> Result<(i32, String), String> {
    let common = git(repo, &["rev-parse", "--git-common-dir"], &[])?;
    // A git that only answers a code says nothing here: no guessing from the project folder.
    let named = jsx::trim(&common.stdout);
    let keys = (common.code == 0 && !named.is_empty()).then(|| Path::new(repo).join(named).join("git-crypt")).filter(|keys| keys.exists());
    let Some(keys) = keys else {
        let added = git(repo, &["worktree", "add", "--detach", dir, base], &[])?;
        return Ok((added.code, added.stderr));
    };
    let added = git(repo, &["worktree", "add", "--no-checkout", "--detach", dir, base], &[])?;
    if added.code != 0 {
        return Ok((added.code, added.stderr));
    }
    let own = git(dir, &["rev-parse", "--git-dir"], &[])?;
    let failed = if own.code != 0 {
        Some((own.code, own.stderr))
    } else {
        let link = Path::new(dir).join(jsx::trim(&own.stdout)).join("git-crypt");
        // Copy, never link: on Windows `worktree remove` follows a junction and deletes the real key.
        match if link.exists() { Ok(()) } else { copy_tree(&keys, &link) } {
            Err(error) => Some((1, error.to_string())),
            Ok(()) => {
                let reset = git(dir, &["reset", "--hard", "--quiet"], &[])?;
                (reset.code != 0).then_some((reset.code, reset.stderr))
            }
        }
    };
    let Some(failed) = failed else { return Ok((0, String::new())) };
    // Half made: the folder and its registration go.
    git(repo, &["worktree", "remove", "--force", dir], &[])?;
    git(repo, &["worktree", "prune"], &[])?;
    Ok(failed)
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

pub fn measure_integration(host: &dyn IntegrationHost, repo: &str, cards: &[IntegrationCard], checks: &[Value]) -> Result<IntegrationMeasure, String> {
    let git = |cwd: &str, args: &[&str], env: &[(&str, &str)]| -> Result<GitOut, String> { host.git(cwd, args, env) };
    let mut conflicts = Vec::new();
    let mut measured: Vec<String> = Vec::new();
    let unmeasured = |measured: &[String], conflicts: &[Conflict], why: String, commit: Option<String>, fault: Option<String>| IntegrationMeasure {
        measured: if measured.is_empty() { cards.iter().map(|c| c.task_id.clone()).collect() } else { measured.to_vec() },
        conflicts: conflicts.to_vec(),
        verdict: "unmeasured",
        commit: Some(commit),
        why: Some(why),
        fault,
    };
    let work = work_branch::of(Path::new(repo));
    let published = format!("origin/{work}");
    git(repo, &["fetch", "--quiet", "origin", &work], &[])?;
    let base = jsx::trim(&git(repo, &["rev-parse", &published], &[])?.stdout).to_string();
    if base.is_empty() {
        return Ok(unmeasured(&measured, &conflicts, format!("{published} non si risolve in questo repo"), None, None)); // allow-italian: card text Bun writes
    }
    let base_date = jsx::trim(&git(repo, &["show", "-s", "--format=%ct", &base], &[])?.stdout).to_string();
    let date: i64 = if base_date.is_empty() { 0 } else { base_date.parse().map_err(|_| "base date is not a number".to_string())? };
    let listed = git(repo, &["worktree", "list", "--porcelain"], &[])?.stdout;
    for line in listed.split('\n') {
        let path = line.strip_prefix("worktree ").map(jsx::trim).unwrap_or("");
        if !path.is_empty() && LEFTOVER.is_match(path) {
            git(repo, &["worktree", "remove", "--force", path], &[])?;
            let _ = std::fs::remove_dir_all(path);
        }
    }
    git(repo, &["worktree", "prune"], &[])?;
    let dir = super::temp_dir_in(&host.scratch_root()?, "topics-integrazione-").map_err(|e| e.to_string())?;
    let dir = dir.to_string_lossy().into_owned();
    let (code, stderr) = match worktree_birth::by_turn_host(Path::new(repo), Path::new(&dir), &["--detach", &dir, &base]) {
        Some(born) => (born.code, born.stderr),
        None => add_with_git(&git, repo, &dir, &base)?,
    };
    if code != 0 {
        let _ = std::fs::remove_dir_all(&dir);
        let why = format!("il checkout di integrazione non si crea: {}", jsx::head16(jsx::trim(&stderr), 200)); // allow-italian: card text Bun writes
        return Ok(unmeasured(&measured, &conflicts, why, None, None));
    }
    let mut branch = String::new();
    let outcome = (|| -> Result<IntegrationMeasure, String> {
        for (i, card) in cards.iter().enumerate() {
            let when = format!("{} +0000", date + i as i64 + 1);
            let env = [("GIT_AUTHOR_DATE", when.as_str()), ("GIT_COMMITTER_DATE", when.as_str())];
            let message = format!("integrazione: card {}", jsx::head16(&card.task_id, 8));
            let merged = git(&dir, &["merge", "--no-ff", "--no-edit", "-m", &message, &card.commit], &env)?;
            if merged.code == 0 {
                measured.push(card.task_id.clone());
                continue;
            }
            let unmerged = git(&dir, &["diff", "--name-only", "--diff-filter=U"], &[])?.stdout;
            let files: Vec<&str> = non_empty_lines(&unmerged).collect();
            git(&dir, &["merge", "--abort"], &[])?;
            let others = if measured.is_empty() { String::new() } else { format!(" e le {} card fuse prima nel lotto", measured.len()) };
            let why = if files.is_empty() {
                let detail = if merged.stderr.is_empty() { &merged.stdout } else { &merged.stderr };
                format!("Il tuo ramo non si fonde su {work}{others}: {}. Rifai la base su {published} e rimetti in review.", jsx::head16(jsx::trim(detail), 300)) // allow-italian: card text Bun writes
            } else {
                format!("Il tuo ramo va in conflitto con {work}{others} su: {}. Rifai la base del ramo su {published} (`git fetch origin {work} && git rebase {published}`), risolvi, committa e rimetti in review: la card rientra da sola nella fase CI.", files.iter().take(20).copied().collect::<Vec<_>>().join(", ")) // allow-italian: card text Bun writes
            };
            conflicts.push(Conflict { task_id: card.task_id.clone(), why });
        }
        if measured.is_empty() {
            return Ok(IntegrationMeasure { measured: Vec::new(), conflicts: conflicts.clone(), verdict: "empty", commit: None, why: None, fault: None });
        }
        let head = jsx::trim(&git(&dir, &["rev-parse", "HEAD"], &[])?.stdout).to_string();
        if head == base {
            let when = format!("{} +0000", date + cards.len() as i64 + 1);
            let env = [("GIT_AUTHOR_DATE", when.as_str()), ("GIT_COMMITTER_DATE", when.as_str())];
            let empty = git(&dir, &["commit", "--allow-empty", "--quiet", "-m", "integrazione: misura di main"], &env)?;
            if empty.code != 0 {
                let why = format!("il commit di misura non si crea: {}", jsx::head16(jsx::trim(&empty.stderr), 200)); // allow-italian: card text Bun writes
                return Ok(unmeasured(&measured, &conflicts, why, Some(base.clone()), None));
            }
        }
        let sha = jsx::trim(&git(&dir, &["rev-parse", "HEAD"], &[])?.stdout).to_string();
        let prefix = host.integration_branch_prefix();
        branch = format!("{prefix}{}", jsx::head16(&sha, 8));
        let switched = git(&dir, &["switch", "--quiet", "-C", &branch], &[])?;
        if switched.code != 0 {
            let why = format!("il ramo di integrazione non si crea: {}", jsx::head16(jsx::trim(&switched.stderr), 200)); // allow-italian: card text Bun writes
            return Ok(unmeasured(&measured, &conflicts, why, Some(sha), None));
        }
        let pattern = format!("refs/heads/{prefix}*");
        let remote = git(repo, &["ls-remote", "--heads", "origin", &pattern], &[])?.stdout;
        for old in remote.split('\n').filter_map(|l| l.split("refs/heads/").nth(1)).map(jsx::trim).filter(|b| !b.is_empty() && *b != branch) {
            let _ = host.close_draft(repo, old, "Misura di integrazione interrotta (riavvio del server): sostituita da una misura nuova."); // allow-italian: PR text Bun writes
        }
        let local = git(repo, &["for-each-ref", "--format=%(refname:short)", &pattern], &[])?.stdout;
        for old in local.split('\n').map(jsx::trim).filter(|b| !b.is_empty() && *b != branch) {
            git(repo, &["branch", "-D", old], &[])?;
        }
        let task = format!("{}-integrazione", jsx::head16(&sha, 8));
        let short = jsx::head16(&sha, 8);
        let ask = || host.await_ci(&dir, &sha, &task, checks);
        let (mut runs, fault) = match ask() {
            Ok(answer) => answer,
            Err(error) => {
                host.log(&format!("[integration] {short} awaitCi threw: {error}"));
                return Err(error);
            }
        };
        if let Some((step, error)) = fault {
            let fault = format!("{step}: {}", jsx::head16(&error, 300));
            host.log(&format!("[integration] {short} not measured, {fault}"));
            let why = format!("la misura non è partita ({fault})"); // allow-italian: card text Bun writes
            return Ok(unmeasured(&measured, &conflicts, why, Some(sha.clone()), Some(fault)));
        }
        if red(&runs) && host.rerun_failed(&dir, &sha).unwrap_or(false) {
            runs = ask()?.0;
        }
        let done = |verdict, why| IntegrationMeasure { measured: measured.clone(), conflicts: conflicts.clone(), verdict, commit: Some(Some(sha.clone())), why, fault: None };
        if red(&runs) {
            return Ok(done("fail", Some(host.describe_red(&runs, &sha))));
        }
        if runs.len() < checks.len() || runs.iter().any(|r| !flag(r, "ok")) {
            let missing = runs.iter().find(|r| !flag(r, "ok")).and_then(|r| r["name"].as_str()).unwrap_or("una riga");
            let why = format!("`{missing}` non ha un esito della CI"); // allow-italian: card text Bun writes
            return Ok(unmeasured(&measured, &conflicts, why, Some(sha.clone()), None));
        }
        Ok(done("pass", None))
    })();
    if !branch.is_empty() {
        let _ = host.close_draft(repo, &branch, "Misura di integrazione della board conclusa: le card atterrano col land, non da questa PR."); // allow-italian: PR text Bun writes
    }
    git(repo, &["worktree", "remove", "--force", &dir], &[])?;
    if !branch.is_empty() {
        git(repo, &["branch", "-D", &branch], &[])?;
    }
    if Path::new(&dir).exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    outcome
}
