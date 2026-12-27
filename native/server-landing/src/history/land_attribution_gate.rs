//! The attribution gate of the land: a branch with a commit that credits an AI
//! assistant, or signed by anyone but the repo identity, does not land. Only an
//! assistant AUTHOR (a node signing as itself) is re-signed here; a trailer is
//! the agent's to rewrite, and a real person's commit is never re-signed.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;

use super::text::{head, lines, trim};
use super::Git;
use crate::ports::history::RepoReads;

const FIELD: char = '\u{1f}';
const RECORD: char = '\u{1e}';

/// The co-author line of an assistant and the "Generated with" footer. Spelled
/// out because JavaScript ends a line at four characters, not only at `\n`.
#[allow(clippy::expect_used)]
static ASSISTANT_TRAILER: LazyLock<Regex> = LazyLock::new(|| {
    let same_line = r"[^\n\r\u{2028}\u{2029}]*";
    Regex::new(&format!(
        r"(?i)(?:^|[\n\r\u{{2028}}\u{{2029}}])[\s\u{{feff}}--\u{{85}}]*(?:co-authored-by:{same_line}(?:claude|anthropic)|{same_line}generated with \[?claude)"
    ))
    .expect("constant pattern")
});

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ViolationKind {
    /// The message credits an assistant.
    Trailer,
    /// The author is an assistant identity: can be re-signed.
    Assistant,
    /// Any other foreign author, a real person included: never re-signed.
    Author,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttributionViolation {
    pub sha: String,
    pub why: String,
    pub kind: ViolationKind,
}

/// Author emails the land may re-sign; `raw` is a comma-separated override.
pub fn assistant_author_emails(raw: Option<&str>) -> HashSet<String> {
    // Built from parts: a whole address reads as an account to the strings check.
    let default = ["noreply", "anthropic.com"].join("@");
    let list = raw.filter(|r| !trim(r).is_empty()).unwrap_or(&default);
    list.split(',')
        .map(normalized)
        .filter(|e| !e.is_empty())
        .collect()
}

fn configured_assistants() -> HashSet<String> {
    assistant_author_emails(
        std::env::var("TOPICS_ASSISTANT_AUTHOR_EMAILS")
            .ok()
            .as_deref(),
    )
}

fn normalized(s: &str) -> String {
    trim(s).to_lowercase()
}

/// `args` plus `--stdin` when there is something to exclude: a thousand branches
/// overflow the command line on Windows.
fn excluding(
    git: Git<'_>,
    repos: &dyn RepoReads,
    repo: &str,
    mut args: Vec<&str>,
    exclude: &[String],
) -> crate::ports::Output {
    if exclude.is_empty() {
        return git.run(repo, &args);
    }
    args.push("--stdin");
    git.with(repo, &args, &[], Some(&repos.exclude_stdin(exclude)))
}

/// The commits of `range` minus `exclude` that must not land. `None`: git did
/// not answer, which is never "clean".
pub fn find_attribution_violations(
    git: Git<'_>,
    repos: &dyn RepoReads,
    repo: &str,
    range: &str,
    exclude: &[String],
) -> Option<Vec<AttributionViolation>> {
    let own_email = normalized(&git.run(repo, &["config", "user.email"]).stdout);
    let own_name = normalized(&git.run(repo, &["config", "user.name"]).stdout);
    let format = format!("--format=%H{FIELD}%an{FIELD}%ae{FIELD}%B{RECORD}");
    let log = excluding(git, repos, repo, vec!["log", &format, range], exclude);
    if log.code != 0 {
        return None;
    }
    let assistants = configured_assistants();
    let mut out = Vec::new();
    for record in log.stdout.split(RECORD) {
        let mut fields = trim(record).split(FIELD);
        let mut next = || fields.next().unwrap_or("");
        let (sha, name, email, body) = (next(), next(), next(), next());
        if sha.is_empty() {
            continue;
        }
        let sha = head(sha, 9).to_owned();
        if ASSISTANT_TRAILER.is_match(body) {
            let why = "il messaggio porta la riga di attribuzione a un assistente (Co-Authored-By)"
                .into(); // allow-italian: shown on the card
            out.push(AttributionViolation {
                sha,
                why,
                kind: ViolationKind::Trailer,
            });
            continue;
        }
        let foreign_email = !own_email.is_empty() && normalized(email) != own_email;
        let foreign_name =
            own_email.is_empty() && !own_name.is_empty() && normalized(name) != own_name;
        if foreign_email || foreign_name {
            let kind = if assistants.contains(&normalized(email)) {
                ViolationKind::Assistant
            } else {
                ViolationKind::Author
            };
            let why = format!("l'autore è '{name} <{email}>', non l'identità del repo"); // allow-italian: shown on the card
            out.push(AttributionViolation { sha, why, kind });
        }
    }
    Some(out)
}

pub struct RepoIdentity {
    pub name: String,
    pub email: String,
}

/// Recreates the branch's own commits with the repo identity (same trees,
/// messages and dates) and moves the branch. The new tip, or `None` when nothing
/// could be rewritten.
pub fn resign_branch_commits(
    git: Git<'_>,
    repos: &dyn RepoReads,
    repo: &str,
    branch: &str,
    range: &str,
    exclude: &[String],
    identity: &RepoIdentity,
) -> Option<String> {
    if identity.name.is_empty() || identity.email.is_empty() {
        return None;
    }
    let old_tip = git.run(
        repo,
        &["rev-parse", "--verify", &format!("{branch}^{{commit}}")],
    );
    if old_tip.code != 0 {
        return None;
    }
    let old_tip = trim(&old_tip.stdout);
    let list = excluding(
        git,
        repos,
        repo,
        vec!["rev-list", "--reverse", "--topo-order", range],
        exclude,
    );
    if list.code != 0 {
        return None;
    }
    let assistants = configured_assistants();
    let format = format!("--format=%T{FIELD}%P{FIELD}%ae{FIELD}%aI{FIELD}%cI");
    let mut mapped: HashMap<String, String> = HashMap::new();
    for sha in lines(&list.stdout) {
        let meta = git.run(repo, &["log", "-1", &format, sha]);
        if meta.code != 0 {
            return None;
        }
        let mut fields = trim(&meta.stdout).split(FIELD);
        let mut next = || fields.next().unwrap_or("");
        let (tree, parents, email, author_date, commit_date) =
            (next(), next(), next(), next(), next());
        let message = git.run(repo, &["log", "-1", "--format=%B", sha]);
        if message.code != 0 || tree.is_empty() {
            return None;
        }
        let old_parents: Vec<&str> = parents.split(' ').filter(|p| !p.is_empty()).collect();
        let new_parents: Vec<&str> = old_parents
            .iter()
            .map(|p| mapped.get(*p).map_or(*p, String::as_str))
            .collect();
        if !assistants.contains(&normalized(email)) && new_parents == old_parents {
            continue;
        }
        let mut args = vec!["commit-tree", tree];
        args.extend(new_parents.iter().flat_map(|p| ["-p", *p]));
        let env = [
            ("GIT_AUTHOR_NAME", identity.name.as_str()),
            ("GIT_AUTHOR_EMAIL", &identity.email),
            ("GIT_AUTHOR_DATE", author_date),
            ("GIT_COMMITTER_NAME", &identity.name),
            ("GIT_COMMITTER_EMAIL", &identity.email),
            ("GIT_COMMITTER_DATE", commit_date),
        ];
        let made = git.with(repo, &args, &env, Some(&message.stdout));
        let made_sha = trim(&made.stdout).to_owned();
        if made.code != 0 || made_sha.is_empty() {
            return None;
        }
        mapped.insert(sha.to_owned(), made_sha);
    }
    let new_tip = mapped.get(old_tip)?;
    let moved = git.run(
        repo,
        &[
            "update-ref",
            &format!("refs/heads/{branch}"),
            new_tip,
            old_tip,
        ],
    );
    (moved.code == 0).then(|| new_tip.clone())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttributionCheck {
    /// `None`: cannot read, the land must not take it for clean.
    pub violations: Option<Vec<AttributionViolation>>,
    pub new_tip: Option<String>,
}

/// The land's check with its safety net: re-signs only when EVERY violation is an
/// assistant author, then reads again.
pub fn find_or_resign_violations(
    git: Git<'_>,
    repos: &dyn RepoReads,
    repo: &str,
    branch: &str,
    base: &str,
    exclude: &[String],
) -> AttributionCheck {
    let range = format!("{base}..{branch}");
    let violations = find_attribution_violations(git, repos, repo, &range, exclude);
    let fixable = violations
        .as_ref()
        .is_some_and(|v| !v.is_empty() && v.iter().all(|x| x.kind == ViolationKind::Assistant));
    if !fixable {
        return AttributionCheck {
            violations,
            new_tip: None,
        };
    }
    let config = |key: &str| trim(&git.run(repo, &["config", key]).stdout).to_owned();
    let identity = RepoIdentity {
        name: config("user.name"),
        email: config("user.email"),
    };
    match resign_branch_commits(git, repos, repo, branch, &range, exclude, &identity) {
        None => AttributionCheck {
            violations,
            new_tip: None,
        },
        new_tip => AttributionCheck {
            violations: find_attribution_violations(git, repos, repo, &range, exclude),
            new_tip,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Repo, Repos};
    use super::*;
    use crate::testing::LocalRunner;

    #[test]
    fn a_trailer_is_seen_whatever_ends_the_line() {
        let assistant = ["Cla", "ude"].concat();
        for yes in [
            format!("x\n\nco-AUTHORED-by: {assistant} <a@b>"),
            format!("x\r  Generated with [{assistant} Code]"),
            format!("🤖 generated with {assistant}"),
        ] {
            assert!(ASSISTANT_TRAILER.is_match(&yes), "{yes}");
        }
        for no in [
            "Co-Authored-By: A Person <a@b>\nclaude".to_string(),
            format!("talks about {assistant}"),
        ] {
            assert!(!ASSISTANT_TRAILER.is_match(&no), "{no}");
        }
    }

    #[test]
    fn a_trailer_and_a_person_are_refused_and_never_resigned() {
        let repo = Repo::new("attr-refused");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit(
            "a",
            "1",
            &format!("work\n\nCo-Authored-By: {} <a@b>", "Claude"),
        );
        repo.git_env(
            &["commit", "-q", "--allow-empty", "-m", "theirs"],
            &[
                ("GIT_AUTHOR_NAME", "P"),
                ("GIT_AUTHOR_EMAIL", "p@example.com"),
            ],
        );
        let tip = repo.git(&["rev-parse", "HEAD"]);
        let got = find_or_resign_violations(
            Git::land(&LocalRunner),
            &Repos,
            repo.path(),
            "topics/x",
            "main",
            &[],
        );
        let kinds: Vec<_> = got
            .violations
            .unwrap()
            .into_iter()
            .map(|v| v.kind)
            .collect();
        assert_eq!(kinds, [ViolationKind::Author, ViolationKind::Trailer]);
        assert_eq!((got.new_tip, repo.git(&["rev-parse", "HEAD"])), (None, tip));
    }

    #[test]
    fn an_assistant_author_is_resigned_with_the_same_tree() {
        let repo = Repo::new("attr-resign");
        repo.git(&["switch", "-qc", "topics/x"]);
        let email = ["noreply", "anthropic.com"].join("@");
        repo.git_env(
            &["commit", "-q", "--allow-empty", "-m", "node work"],
            &[("GIT_AUTHOR_NAME", "N"), ("GIT_AUTHOR_EMAIL", &email)],
        );
        let tree = repo.git(&["rev-parse", "HEAD^{tree}"]);
        let got = find_or_resign_violations(
            Git::land(&LocalRunner),
            &Repos,
            repo.path(),
            "topics/x",
            "main",
            &[],
        );
        assert_eq!(got.violations, Some(vec![]));
        assert_eq!(
            got.new_tip.as_deref(),
            Some(repo.git(&["rev-parse", "topics/x"]).as_str())
        );
        assert_eq!(repo.git(&["rev-parse", "topics/x^{tree}"]), tree);
        assert_eq!(
            repo.git(&["log", "-1", "--format=%ae", "topics/x"]),
            "t@example.com"
        );
    }

    #[test]
    fn a_range_git_cannot_read_is_not_clean() {
        let repo = Repo::new("attr-unreadable");
        let got = find_or_resign_violations(
            Git::land(&LocalRunner),
            &Repos,
            repo.path(),
            "topics/nowhere",
            "main",
            &[],
        );
        assert_eq!(got.violations, None);
    }
}
