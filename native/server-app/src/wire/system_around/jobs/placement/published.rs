//! Is the work of a finished card published, and not only merged? What counts,
//! in this order, from facts of the project: its deploy command ran, a release
//! tag holds the commit, the remote's main branch holds it. A commit landed
//! under another sha (a squash) is found by the card tag in its message.
//!
//! The cards of a repository are answered together: one reading of the history and
//! one of what is published, however many they are. Asked card by card, a board with a
//! hundred finished cards started two hundred `git` at every change of any card.

use std::collections::{BTreeSet, HashMap, HashSet};

use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_system_around::processes::probes::capture_with_deadline;

const GIT_TIMEOUT_MS: u64 = 30_000;

#[cfg(test)]
thread_local! {
    /// The `git` this thread started.
    pub(super) static STARTED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn git(repo: &str, args: &[&str]) -> Option<(i32, String)> {
    #[cfg(test)]
    STARTED.set(STARTED.get() + 1);
    let done = capture_with_deadline(&[&["git", "-C", repo], args].concat(), GIT_TIMEOUT_MS, &[])?;
    Some((done.exit_code?, done.text.trim().to_string()))
}

fn ok(repo: &str, args: &[&str]) -> bool {
    git(repo, args).is_some_and(|(code, _)| code == 0)
}

fn said(repo: &str, args: &[&str]) -> Option<String> {
    git(repo, args).filter(|(code, out)| *code == 0 && !out.is_empty()).map(|(_, out)| out)
}

/// The card tags one `git log` looks for: a command line has a length.
const TAGS_PER_LOG: usize = 500;

/// What one repository has published.
struct Repo {
    /// Every commit a release holds, or the main branch as the world sees it. Empty
    /// when merging is not yet publishing.
    out: BTreeSet<String>,
    /// The last commit of the main branch that names a card, by its tag.
    squashed: HashMap<String, String>,
}

fn tag_of(task_id: &str) -> String {
    format!("(card {})", task_id.chars().take(8).collect::<String>())
}

/// The newest commit of `main` that names each of `tags`.
fn commits_naming(path: &str, main: &str, tags: &[String]) -> HashMap<String, String> {
    let mut found = HashMap::new();
    for some in tags.chunks(TAGS_PER_LOG) {
        let mut args = vec!["log", main, "-F", "--format=%H%x00%B%x01"];
        args.extend(some.iter().flat_map(|tag| ["--grep", tag.as_str()]));
        for commit in said(path, &args).unwrap_or_default().split('\u{1}') {
            let Some((sha, message)) = commit.trim_start().split_once('\0') else { continue };
            for tag in some.iter().filter(|tag| message.contains(tag.as_str())) {
                found.entry(tag.clone()).or_insert_with(|| sha.to_string());
            }
        }
    }
    found
}

impl Repo {
    fn open(path: &str, cards: &[String], nothing_to_publish: bool) -> Option<Self> {
        ok(path, &["rev-parse", "--git-dir"]).then_some(())?;
        let remote = said(path, &["remote", "get-url", "origin"]).is_some();
        if remote {
            // Offline, the last known refs answer: never more published than they say.
            git(path, &["fetch", "--quiet", "--tags", "origin"]);
        }
        let names: &[&str] = if remote { &["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"] } else { &["refs/heads/main", "refs/heads/master"] };
        let main = names.iter().find(|r| ok(path, &["rev-parse", "--verify", "--quiet", r]))?.to_string();
        let tagged = said(path, &["tag", "--list"]).is_some();
        let listed = if tagged {
            said(path, &["rev-list", "--tags"])
        } else {
            (remote || nothing_to_publish).then(|| said(path, &["rev-list", &main])).flatten()
        };
        let out = listed.unwrap_or_default().lines().map(str::to_string).collect();
        let mut tags: Vec<String> = cards.iter().map(|id| tag_of(id)).collect();
        tags.sort_unstable();
        tags.dedup();
        Some(Self { out, squashed: commits_naming(path, &main, &tags) })
    }

    /// `commit` may be shortened: it counts only when it can be no other.
    fn is_out(&self, commit: &str) -> bool {
        let mut near = self.out.range(commit.to_string()..).take_while(|sha| sha.starts_with(commit));
        near.next().is_some() && near.next().is_none()
    }

    fn holds(&self, task_id: &str, commit: &str) -> bool {
        if !(7..=40).contains(&commit.len()) || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
            return false;
        }
        self.is_out(&commit.to_ascii_lowercase()) || self.squashed.get(&tag_of(task_id)).is_some_and(|sha| self.is_out(sha))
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
                let repo = opened.get_or_insert_with(|| repo.and_then(|path| Repo::open(path, cards, nothing_to_publish)));
                repo.as_ref().is_some_and(|r| r.holds(id, commit.trim()))
            }
        };
        if yes {
            out.insert(id.clone());
        }
    }
    Ok(out)
}
