//! Is the work of a finished card published, and not only merged? What counts,
//! in this order, from facts of the project: its deploy command ran, a release
//! tag holds the commit, the remote's main branch holds it. A commit landed
//! under another sha (a squash) is found by the card tag in its message.

use std::collections::HashSet;

use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_system_around::processes::probes::capture_with_deadline;

const GIT_TIMEOUT_MS: u64 = 30_000;

fn git(repo: &str, args: &[&str]) -> Option<(i32, String)> {
    let done = capture_with_deadline(&[&["git", "-C", repo], args].concat(), GIT_TIMEOUT_MS, &[])?;
    Some((done.exit_code?, done.text.trim().to_string()))
}

fn ok(repo: &str, args: &[&str]) -> bool {
    git(repo, args).is_some_and(|(code, _)| code == 0)
}

fn said(repo: &str, args: &[&str]) -> Option<String> {
    git(repo, args).filter(|(code, out)| *code == 0 && !out.is_empty()).map(|(_, out)| out)
}

/// What one repository publishes with.
struct Repo {
    path: String,
    remote: bool,
    tagged: bool,
    /// The main branch as the world sees it: the remote's where there is one.
    main: String,
}

impl Repo {
    fn open(path: &str) -> Option<Self> {
        ok(path, &["rev-parse", "--git-dir"]).then_some(())?;
        let remote = said(path, &["remote", "get-url", "origin"]).is_some();
        if remote {
            // Offline, the last known refs answer: never more published than they say.
            git(path, &["fetch", "--quiet", "--tags", "origin"]);
        }
        let names: &[&str] = if remote { &["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"] } else { &["refs/heads/main", "refs/heads/master"] };
        let main = names.iter().find(|r| ok(path, &["rev-parse", "--verify", "--quiet", r]))?.to_string();
        let tagged = said(path, &["tag", "--list"]).is_some();
        Some(Self { path: path.into(), remote, tagged, main })
    }

    fn holds(&self, task_id: &str, commit: &str, nothing_to_publish: bool) -> bool {
        if !(7..=40).contains(&commit.len()) || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
            return false;
        }
        let tag = format!("(card {})", task_id.chars().take(8).collect::<String>());
        let squashed = said(&self.path, &["log", &self.main, "-n", "1", "-F", "--grep", &tag, "--format=%H"]);
        std::iter::once(commit.to_string()).chain(squashed).any(|sha| {
            if self.tagged {
                said(&self.path, &["tag", "--contains", &sha]).is_some()
            } else {
                (self.remote || nothing_to_publish) && ok(&self.path, &["merge-base", "--is-ancestor", &sha, &self.main])
            }
        })
    }
}

/// Which of these finished cards of a board are published. `repo` is the
/// project's folder, `None` when nobody knows it: then nothing with code is.
pub(super) fn published(db: &Connection, project: &str, repo: Option<&str>, cards: &[String]) -> rusqlite::Result<HashSet<String>> {
    let deploy: Option<String> =
        db.query_row("SELECT deploy_command FROM board_settings WHERE project_id = ?", [project], |r| r.get(0)).optional()?.flatten();
    let deploys = deploy.is_some_and(|c| !c.trim().is_empty());
    let nothing_to_publish = match repo {
        Some(path) => db.query_row("SELECT publish_mode FROM projects WHERE path = ?", [path], |r| r.get::<_, Option<String>>(0)).optional()?.flatten().as_deref() == Some("none"),
        None => false,
    };
    let mut opened: Option<Option<Repo>> = None;
    let mut out = HashSet::new();
    for id in cards {
        let row = db
            .query_row("SELECT delivery_commit, deploy_state, completed_at FROM tasks WHERE id = ? AND status = 'done'", [id], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
            })
            .optional()?;
        let Some((commit, state, completed)) = row else { continue };
        let yes = match commit.filter(|c| !c.trim().is_empty()) {
            // Nothing delivered: nothing to publish.
            None => true,
            // A deploy publishes the whole checkout: one run after this card finished carries it.
            Some(_) if deploys => {
                state.as_deref() == Some("deployed")
                    || db
                        .query_row(
                            "SELECT 1 FROM tasks WHERE project_id = ?1 AND deploy_state = 'deployed' AND updated_at >= ?2 LIMIT 1",
                            rusqlite::params![project, completed],
                            |_| Ok(()),
                        )
                        .optional()?
                        .is_some()
            }
            Some(commit) => {
                let repo = opened.get_or_insert_with(|| repo.and_then(Repo::open));
                repo.as_ref().is_some_and(|r| r.holds(id, commit.trim(), nothing_to_publish))
            }
        };
        if yes {
            out.insert(id.clone());
        }
    }
    Ok(out)
}
