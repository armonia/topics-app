//! Is a delivery already on main under other commits (`reconciler-topics-carried.ts`),
//! and is the whole delivered branch there (`branch-outside-main.ts`)?

use serde_json::Value;

use crate::ports::Output;

/// A git or gh command in a folder. A program that could not start answers 127.
pub type Call<'a> = &'a dyn Fn(&[&str], &str) -> Output;

/// Whether everything on a delivered branch is on main.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OutsideMain {
    /// All of it is on main.
    Nothing,
    /// The first commit found outside.
    Commit(String),
    /// Git or GitHub did not say.
    Unknown,
}

/// Rewritten by the board itself inside a realign merge.
const REGENERATED_IN_MERGE: &str = "scripts/lib/db/migrations-embedded.ts";

fn base_name(main_ref: &str) -> &str {
    main_ref.rsplit('/').next().unwrap_or(main_ref)
}

fn json_rows(run: Call<'_>, argv: &[&str], repo: &str) -> Option<Vec<Value>> {
    let out = run(argv, repo);
    (out.code == 0).then(|| serde_json::from_str(&out.stdout).ok()).flatten()
}

/// `#<number>` in the text, not followed by another digit.
fn names_pull(body: &str, number: i64) -> bool {
    let tag = format!("#{number}");
    body.match_indices(&tag).any(|(at, _)| !body[at + tag.len()..].starts_with(|c: char| c.is_ascii_digit()))
}

fn listed_by_merged_pull(run: Call<'_>, repo: &str, sha: &str, branch: &str, main_ref: &str) -> bool {
    let own = json_rows(run, &["gh", "pr", "list", "--head", branch, "--state", "all", "--json", "number", "--limit", "10"], repo).unwrap_or_default();
    for number in own.iter().filter_map(|p| p["number"].as_i64()) {
        let search = format!("{number} in:body");
        let argv = ["gh", "pr", "list", "--state", "merged", "--base", base_name(main_ref), "--search", &search, "--json", "number,body", "--limit", "20"];
        for group in json_rows(run, &argv, repo).unwrap_or_default() {
            let Some(id) = group["number"].as_i64().filter(|id| *id != number) else { continue };
            if !names_pull(group["body"].as_str().unwrap_or(""), number) {
                continue;
            }
            let path = format!("repos/{{owner}}/{{repo}}/pulls/{id}/commits?per_page=100");
            let commits = run(&["gh", "api", &path, "--paginate", "--jq", ".[].sha"], repo);
            if commits.code == 0 && commits.stdout.lines().any(|c| c.trim().starts_with(sha)) {
                return true;
            }
        }
    }
    false
}

/// Did another pull request already bring this commit to main? Two strict proofs:
/// merging it leaves main's tree as it is, or, when that merge conflicts, a merged
/// pull request names the delivery's and holds the commit. Unreadable is "no".
pub fn carried_by_main(run: Call<'_>, repo: &str, sha: &str, branch: &str, main_ref: &str) -> bool {
    let base = run(&["git", "merge-base", main_ref, sha], repo);
    // A commit with no change of its own would add nothing to any tree: it proves nothing.
    if sha.is_empty() || base.code != 0 || run(&["git", "diff", "--quiet", base.stdout.trim(), sha], repo).code != 1 {
        return false;
    }
    let merge = run(&["git", "merge-tree", "--write-tree", "--name-only", main_ref, sha], repo);
    match merge.code {
        0 => {
            let main = run(&["git", "rev-parse", &format!("{main_ref}^{{tree}}")], repo);
            main.code == 0 && merge.stdout.lines().next().map(str::trim) == Some(main.stdout.trim())
        }
        1 => listed_by_merged_pull(run, repo, sha, branch, main_ref),
        _ => false,
    }
}

/// The first parent of `sha` when it is a merge that adds nothing but main to it.
fn behind_main_merge(run: Call<'_>, repo: &str, sha: &str, main_ref: &str) -> Option<String> {
    let listed = run(&["git", "rev-list", "--parents", "-n", "1", sha], repo);
    let words: Vec<&str> = listed.stdout.split_whitespace().collect();
    let [_, first, second] = words[..] else { return None };
    if listed.code != 0 || run(&["git", "merge-base", "--is-ancestor", second, main_ref], repo).code != 0 {
        return None;
    }
    // What git merges by itself: a commit that differs carries something a hand wrote.
    let auto = run(&["git", "merge-tree", "--write-tree", "--name-only", first, second], repo);
    if !matches!(auto.code, 0 | 1) {
        return None;
    }
    let mut lines = auto.stdout.split('\n');
    let tree = lines.next()?.trim();
    let conflicted: Vec<&str> = if auto.code == 1 { lines.take_while(|l| !l.is_empty()).collect() } else { Vec::new() };
    let differs = run(&["git", "diff", "--name-only", tree, &format!("{sha}^{{tree}}")], repo);
    let own = || conflicted.iter().copied().chain(differs.stdout.split('\n')).map(str::trim).filter(|f| !f.is_empty());
    (differs.code == 0 && own().all(|f| f == REGENERATED_IN_MERGE)).then(|| first.to_string())
}

/// [`commit_outside_main`] against the published main, read from origin first: a
/// train may have brought the rest of the branch since the last fetch. A commit
/// outside a main that could not be refreshed proves nothing. `trunk` is what to
/// fetch, `None` where main is not published; `main_ref` is read after the fetch.
pub fn commit_outside_published_main(run: Call<'_>, repo: &str, branch: &str, delivered: Option<&str>, trunk: Option<&str>, main_ref: &dyn Fn() -> String) -> OutsideMain {
    let fetched = trunk.is_none_or(|trunk| run(&["git", "fetch", "--quiet", "--no-tags", "origin", trunk], repo).code == 0);
    let main_ref = main_ref();
    match commit_outside_main(run, repo, branch, delivered, &main_ref, None) {
        // A local main is not fetched from anywhere: what it lacks, it lacks.
        OutsideMain::Commit(_) if !fetched && main_ref.starts_with("refs/remotes/") => OutsideMain::Unknown,
        said => said,
    }
}

/// Every tip of the branch, here and on origin, and the delivered commit are each
/// inside main, or inside the head of a pull request merged into it.
pub fn commit_outside_main(
    run: Call<'_>,
    repo: &str,
    branch: &str,
    delivered: Option<&str>,
    main_ref: &str,
    carried: Option<&dyn Fn(&str) -> bool>,
) -> OutsideMain {
    let mut tips: Vec<String> = delivered.filter(|d| !d.is_empty()).map(str::to_string).into_iter().collect();
    let head = format!("refs/heads/{branch}");
    let local = run(&["git", "rev-parse", "--verify", "--quiet", &head], repo);
    match local.code {
        0 => tips.push(local.stdout.trim().to_string()),
        1 if local.stderr.trim().is_empty() => {}
        _ => return OutsideMain::Unknown,
    }
    // `ls-remote`, not the tracking ref: a push from another machine may never have been fetched.
    let origin = run(&["git", "remote", "get-url", "origin"], repo);
    if origin.code == 0 {
        let remote = run(&["git", "ls-remote", "origin", &head], repo);
        if remote.code != 0 {
            return OutsideMain::Unknown;
        }
        tips.extend(remote.stdout.split_whitespace().next().map(str::to_string));
    } else if !origin.stderr.to_lowercase().contains("no such remote") {
        return OutsideMain::Unknown;
    }
    // Twice the same tip costs the same questions twice.
    let mut seen = Vec::new();
    tips.retain(|tip| {
        let new = !seen.contains(tip);
        seen.push(tip.clone());
        new
    });
    let on_github = origin.code == 0 && origin.stdout.to_lowercase().contains("github.com");
    let mut heads: Option<Vec<String>> = None;
    for tip in &tips {
        let mut at = tip.clone();
        loop {
            let in_main = run(&["git", "merge-base", "--is-ancestor", &at, main_ref], repo);
            if in_main.code == 0 || (in_main.code == 1 && carried.is_some_and(|carried| carried(&at))) {
                break;
            }
            if heads.is_none() {
                let argv = ["gh", "pr", "list", "--head", branch, "--state", "merged", "--base", base_name(main_ref), "--json", "headRefOid", "--limit", "20"];
                let rows = if on_github { json_rows(run, &argv, repo) } else { Some(Vec::new()) };
                let Some(rows) = rows else { return OutsideMain::Unknown };
                heads = Some(rows.iter().filter_map(|p| p["headRefOid"].as_str().map(str::to_string)).collect());
            }
            let merged = heads.as_deref().unwrap_or_default();
            if merged.contains(&at) || merged.iter().any(|h| run(&["git", "merge-base", "--is-ancestor", &at, h], repo).code == 0) {
                break;
            }
            if let Some(before) = behind_main_merge(run, repo, &at, main_ref) {
                at = before;
                continue;
            }
            // 1 = verified "not an ancestor"; anything else is git not knowing the commit.
            return if in_main.code == 1 { OutsideMain::Commit(tip.clone()) } else { OutsideMain::Unknown };
        }
    }
    OutsideMain::Nothing
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::{Command, Runner};
    use crate::testing::LocalRunner;

    fn call(argv: &[&str], cwd: &str) -> Output {
        LocalRunner.run(&Command { argv, cwd: Some(cwd), ..Command::default() })
    }

    fn git(cwd: &str, args: &[&str]) -> String {
        let identity = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=none"];
        let out = call(&[&identity[..], args].concat(), cwd);
        assert_eq!(out.code, 0, "git {args:?}: {}", out.stderr);
        out.stdout.trim().to_owned()
    }

    fn commit(cwd: &str, file: &str) -> String {
        std::fs::write(std::path::Path::new(cwd).join(file), file).unwrap();
        git(cwd, &["add", file]);
        git(cwd, &["commit", "-qm", file]);
        git(cwd, &["rev-parse", "HEAD"])
    }

    /// @covers LAND-05
    #[test]
    fn the_rest_that_a_train_brought_is_found_after_fetching_main() {
        let root = super::super::TempDir::new("outside-published-").unwrap();
        let at = |name: &str| root.path().join(name).to_string_lossy().into_owned();
        let (top, origin, board, train) = (root.path().to_string_lossy().into_owned(), at("origin.git"), at("board"), at("train"));
        git(&top, &["init", "-q", "--bare", "-b", "main", &origin]);
        git(&top, &["clone", "-q", &origin, &board]);
        git(&board, &["switch", "-qc", "main"]);
        commit(&board, "base");
        git(&board, &["push", "-q", "origin", "main"]);
        git(&board, &["switch", "-qc", "topics/card"]);
        let delivered = commit(&board, "one");
        let rest = commit(&board, "two");
        git(&board, &["push", "-q", "origin", "topics/card"]);
        let main_ref = || "refs/remotes/origin/main".to_owned();
        let asked = || commit_outside_published_main(&call, &board, "topics/card", Some(&delivered), Some("main"), &main_ref);
        assert_eq!(asked(), OutsideMain::Commit(delivered.clone()));

        // The train merges the whole branch from another checkout: this one has not fetched.
        git(&top, &["clone", "-q", &origin, &train]);
        git(&train, &["merge", "--no-ff", "-qm", "train", &rest]);
        git(&train, &["push", "-q", "origin", "main"]);
        assert_eq!(asked(), OutsideMain::Nothing);
    }
}
