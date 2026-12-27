//! The paths a land would bring to main: what the merge carries, commits other
//! branches share included. `None` = git could not answer, and a land that does
//! not know what it changes does not happen.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;

use super::text::{is_hex, lines, names, trim};
use super::Git;

/// `tip` is the commit the land will merge, or a branch name.
pub fn landing_files(git: Git<'_>, repo: &str, tip: &str, main_ref: &str) -> Option<Vec<String>> {
    let target = trim(tip);
    if target.is_empty() {
        return None;
    }
    let commit_of = |name: &str| {
        let out = git.run(
            repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{name}^{{commit}}"),
            ],
        );
        (out.code == 0)
            .then(|| trim(&out.stdout).to_owned())
            .filter(|sha| !sha.is_empty())
    };
    // `refs/heads/`: a branch named like a file must not make the range ambiguous.
    let end = Some(target)
        .filter(|t| is_hex(t, 7..=64))
        .and_then(commit_of)
        .unwrap_or_else(|| format!("refs/heads/{target}"));
    // A local main that is merely behind origin's would charge the card with every
    // commit in between; one that is ahead or diverged stays the base.
    let mut base = format!("refs/heads/{main_ref}");
    let remote = format!("refs/remotes/origin/{main_ref}");
    if commit_of(&remote).is_some()
        && git
            .run(repo, &["merge-base", "--is-ancestor", &base, &remote])
            .code
            == 0
    {
        base = remote;
    }
    let out = git.run(
        repo,
        &[
            "diff",
            "--name-only",
            "--no-renames",
            "-z",
            &format!("{base}...{end}"),
            "--",
        ],
    );
    (out.code == 0).then(|| names(&out.stdout))
}

/// What runs or configures the checks: a file named in any of these is part of the judge.
const JUDGE_PLACES: [&str; 4] = ["bunfig.toml", "scripts", "package.json", ".github"];
/// Data lists name most of the repo without configuring anything; editing one
/// still counts, because loosening a baseline is loosening the bar.
const JUDGE_DATA_LEFT_OUT: &str = ":(exclude)scripts/*.json";
const CHUNK: usize = 40;

#[allow(clippy::expect_used)]
static CODE_EXTENSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(?:tsx?|jsx?|mjs|cjs)$").expect("constant pattern"));

fn is_judge_data(path: &str) -> bool {
    path.starts_with("scripts/") && path.ends_with(".json") && path.len() >= "scripts/.json".len()
}

/// Imports name code without its extension.
fn searched_name(path: &str) -> &str {
    CODE_EXTENSION
        .find(path)
        .map_or(path, |m| &path[..m.start()])
}

/// Which of `files` the checks name, as of `commit`. `None` = git could not answer.
pub fn referenced_by_the_judge(
    git: Git<'_>,
    repo: &str,
    commit: &str,
    files: &[String],
) -> Option<Vec<String>> {
    if files.is_empty() {
        return Some(Vec::new());
    }
    let resolved = git.run(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{}^{{commit}}", trim(commit)),
        ],
    );
    let sha = trim(&resolved.stdout);
    if resolved.code != 0 || sha.is_empty() {
        return None;
    }
    let mut named: HashSet<&str> = files
        .iter()
        .map(String::as_str)
        .filter(|f| is_judge_data(f))
        .collect();
    for chunk in files.chunks(CHUNK) {
        let mut args = vec!["grep", "-h", "-o", "-F"];
        args.extend(chunk.iter().flat_map(|f| ["-e", searched_name(f)]));
        args.extend([sha, "--"]);
        args.extend(JUDGE_PLACES);
        args.push(JUDGE_DATA_LEFT_OUT);
        let out = git.run(repo, &args);
        match out.code {
            0 => {}
            1 => continue,
            _ => return None,
        }
        let hits: HashSet<&str> = lines(&out.stdout).collect();
        named.extend(
            chunk
                .iter()
                .map(String::as_str)
                .filter(|f| hits.contains(searched_name(f))),
        );
    }
    Some(
        files
            .iter()
            .filter(|f| named.contains(f.as_str()))
            .cloned()
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::super::fakes::Scripted;
    use super::*;

    fn range(calls: &[Vec<String>]) -> String {
        calls
            .iter()
            .find(|a| a[0] == "diff")
            .map(|a| a[4].clone())
            .unwrap_or_default()
    }

    #[test]
    fn an_empty_tip_asks_git_nothing() {
        let runner = Scripted::new(|_| (0, String::new()));
        assert_eq!(landing_files(Git::query(&runner), "/r", "  ", "main"), None);
        assert!(runner.calls().is_empty());
    }

    #[test]
    fn a_missing_or_empty_origin_keeps_the_local_main() {
        for (code, out) in [(1, "abc\n"), (0, " \n")] {
            let runner = Scripted::new(move |a| {
                if a[0] == "rev-parse" {
                    (code, out.into())
                } else {
                    (0, "x.ts\0".into())
                }
            });
            assert_eq!(
                landing_files(Git::query(&runner), "/r", "topics/x", "main"),
                Some(vec!["x.ts".into()])
            );
            assert_eq!(
                range(&runner.calls()),
                "refs/heads/main...refs/heads/topics/x"
            );
            assert!(!runner.calls().iter().any(|a| a[0] == "merge-base"));
        }
    }

    #[test]
    fn a_hex_name_that_is_no_commit_stays_a_branch_and_a_failed_diff_is_unknown() {
        let runner = Scripted::new(|a| {
            if a[0] == "rev-parse" {
                (1, String::new())
            } else {
                (0, String::new())
            }
        });
        landing_files(Git::query(&runner), "/r", "deadbeef", "main");
        assert_eq!(
            range(&runner.calls()),
            "refs/heads/main...refs/heads/deadbeef"
        );
        let runner = Scripted::new(|a| {
            if a[0] == "diff" {
                (128, "x\0".into())
            } else {
                (0, "f".into())
            }
        });
        assert_eq!(
            landing_files(Git::query(&runner), "/r", "topics/x", "main"),
            None
        );
    }

    #[test]
    fn a_judge_that_cannot_be_read_is_never_none_named() {
        for (code, out) in [(128, "abc\n"), (0, "\n")] {
            let runner = Scripted::new(move |_| (code, out.into()));
            assert_eq!(
                referenced_by_the_judge(Git::query(&runner), "/r", "abc1234", &["a.ts".into()]),
                None
            );
        }
        let runner = Scripted::new(|a| {
            if a[0] == "rev-parse" {
                (0, "s\n".into())
            } else {
                (2, String::new())
            }
        });
        assert_eq!(
            referenced_by_the_judge(Git::query(&runner), "/r", "s", &["a.ts".into()]),
            None
        );
    }

    #[test]
    fn files_are_asked_in_chunks_and_only_a_trailing_code_extension_is_dropped() {
        let files: Vec<String> = (0..41).map(|i| format!("server/f{i}.jsx")).collect();
        let runner = Scripted::new(|a| match a[0].as_str() {
            "rev-parse" => (0, "s\n".into()),
            _ if a.iter().any(|x| x == "server/f40") => (0, " server/f40 \n".into()),
            _ => (1, String::new()),
        });
        assert_eq!(
            referenced_by_the_judge(Git::query(&runner), "/r", "s", &files),
            Some(vec!["server/f40.jsx".into()])
        );
        let greps: Vec<usize> = runner
            .calls()
            .iter()
            .filter(|a| a[0] == "grep")
            .map(|a| a.iter().filter(|x| *x == "-e").count())
            .collect();
        assert_eq!(greps, [40, 1]);
        assert_eq!(
            (searched_name("docs/a.ts.md"), searched_name("web/b.jsx")),
            ("docs/a.ts.md", "web/b")
        );
        assert!(
            is_judge_data("scripts/a/b.json")
                && !is_judge_data("scripts/x.json.bak")
                && !is_judge_data("docs/scripts/x.json")
        );
    }
}
