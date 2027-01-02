//! What git already said, kept as long as it cannot have changed. A cleanup round asks
//! the same few things for each of hundreds of folders, one process each: on a loaded
//! machine those births were slower than the work. What decides whether an answer still
//! holds is read from the files of the repository, and anything not understood there
//! (a bare repository, reftable, a folder inside the checkout) asks git as before.
//! An error of git is never kept.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// For what the files read here do not show: a system setting, an included file.
const SETTING_HOLDS: Duration = Duration::from_secs(60);
/// Entries kept; past it the memory starts from empty.
const KEPT: usize = 20_000;

struct Setting {
    from: u64,
    at: Instant,
    said: String,
}

/// The tips of a main that were found to hold a commit, or not to.
#[derive(Default, Clone)]
struct Held {
    yes: Option<String>,
    no: Option<String>,
}

type Kept<K, V> = LazyLock<Mutex<HashMap<K, V>>>;
static SETTINGS: Kept<(PathBuf, String), Setting> = LazyLock::new(Default::default);
static HELD: Kept<(PathBuf, String), Held> = LazyLock::new(Default::default);
static THERE: Kept<(PathBuf, String), ()> = LazyLock::new(Default::default);

fn lock<T>(of: &'static Mutex<T>) -> MutexGuard<'static, T> {
    of.lock().unwrap_or_else(PoisonError::into_inner)
}

fn keep<V>(memory: &'static Mutex<HashMap<(PathBuf, String), V>>, key: (PathBuf, String), value: V) {
    let mut memory = lock(memory);
    if memory.len() >= KEPT {
        memory.clear();
    }
    memory.insert(key, value);
}

/// `Some(None)`: there is no such file. `None`: it could not be read.
fn content(path: &Path) -> Option<Option<Vec<u8>>> {
    match std::fs::read(path) {
        Ok(bytes) => Some(Some(bytes)),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Some(None),
        Err(_) => None,
    }
}

fn print_of(files: &[PathBuf]) -> Option<u64> {
    let mut print = DefaultHasher::new();
    for file in files {
        content(file)?.hash(&mut print);
    }
    Some(print.finish())
}

/// Where a checkout keeps its own files and the ones it shares with the others.
struct Place {
    own: PathBuf,
    shared: PathBuf,
}

impl Place {
    fn of(repo: &Path) -> Option<Place> {
        let dot = repo.join(".git");
        let own = if dot.is_dir() { dot } else { repo.join(std::fs::read_to_string(&dot).ok()?.strip_prefix("gitdir:")?.trim()) };
        let shared = match content(&own.join("commondir"))? {
            Some(text) => own.join(String::from_utf8(text).ok()?.trim()),
            None => own.clone(),
        };
        let shared = shared.canonicalize().ok()?;
        (!shared.join("reftable").exists()).then_some(Place { own, shared })
    }

    fn settings(&self) -> Vec<PathBuf> {
        let env = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
        let home = env("HOME").or_else(|| env("USERPROFILE"));
        let mut files = vec![self.shared.join("config"), self.shared.join("config.worktree"), self.own.join("config.worktree")];
        files.extend(env("GIT_CONFIG_GLOBAL"));
        files.extend(home.as_ref().map(|h| h.join(".gitconfig")));
        files.extend(env("XDG_CONFIG_HOME").or_else(|| home.map(|h| h.join(".config"))).map(|c| c.join("git/config")));
        files
    }

    /// The commit a branch is at, read from its file or from the packed ones.
    fn tip(&self, reference: &str) -> Option<String> {
        let plain = reference.starts_with("refs/heads/") || reference.starts_with("refs/remotes/");
        if !plain || reference.split('/').any(|part| part.is_empty() || part.starts_with('.')) {
            return None;
        }
        if let Some(loose) = content(&self.shared.join(reference))? {
            return String::from_utf8(loose).ok().map(|t| t.trim().to_owned()).filter(|t| is_commit_id(t));
        }
        let packed = String::from_utf8(content(&self.shared.join("packed-refs"))??).ok()?;
        let line = packed.lines().find(|l| l.strip_suffix(reference).is_some_and(|sha| sha.ends_with(' ')))?;
        line.split(' ').next().filter(|t| is_commit_id(t)).map(str::to_owned)
    }
}

fn is_commit_id(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn remembered(place: &Place, question: &str, files: &[PathBuf], ask: &dyn Fn() -> Option<String>) -> Option<String> {
    // Read before git is asked: a change in between makes the next question a new one.
    let Some(from) = print_of(files) else { return ask() };
    let key = (place.shared.clone(), question.to_owned());
    if let Some(known) = lock(&SETTINGS).get(&key).filter(|k| k.from == from && k.at.elapsed() < SETTING_HOLDS) {
        return Some(known.said.clone());
    }
    let said = ask()?;
    keep(&SETTINGS, key, Setting { from, at: Instant::now(), said: said.clone() });
    Some(said)
}

/// A setting of the repository. `ask` answers `None` when git failed, and an empty text
/// when the setting is not there.
pub fn setting(repo: &Path, name: &str, ask: &dyn Fn() -> Option<String>) -> Option<String> {
    match Place::of(repo) {
        // Each checkout may have settings of its own.
        Some(place) => remembered(&place, &format!("{name} {}", place.own.display()), &place.settings(), ask),
        None => ask(),
    }
}

/// What `origin/HEAD` points at, asked as in [`setting`].
pub fn origin_head(repo: &Path, ask: &dyn Fn() -> Option<String>) -> Option<String> {
    match Place::of(repo) {
        Some(place) => remembered(&place, "origin/HEAD", &[place.shared.join("refs/remotes/origin/HEAD")], ask),
        None => ask(),
    }
}

/// Is this full reference at a commit that is here? A yes holds while it stays there.
pub fn reference_is_there(repo: &Path, reference: &str, ask: &dyn Fn() -> bool) -> bool {
    let Some(key) = Place::of(repo).and_then(|p| p.tip(reference).map(|tip| (p.shared, tip))) else { return ask() };
    if lock(&THERE).contains_key(&key) {
        return true;
    }
    let there = ask();
    if there {
        keep(&THERE, key, ());
    }
    there
}

/// Is `commit` in the history of the full reference `of`? Between two commits the answer
/// never changes, so each is kept with the tip it was given for. When the tip moves, a yes
/// needs one answer for all: whether the new tip comes from the old one. A no is asked again.
/// `ask(commit, tip)` is `git merge-base --is-ancestor`, `None` when git cannot tell.
pub fn history_holds(repo: &Path, commit: &str, of: &str, ask: &dyn Fn(&str, &str) -> Option<bool>) -> Option<bool> {
    if !is_commit_id(commit) {
        return ask(commit, of);
    }
    let Some((place, tip)) = Place::of(repo).and_then(|p| p.tip(of).map(|tip| (p, tip))) else { return ask(commit, of) };
    let held = lock(&HELD).get(&(place.shared.clone(), commit.to_owned())).cloned().unwrap_or_default();
    if held.no.as_deref() == Some(&tip) {
        return Some(false);
    }
    if let Some(before) = held.yes {
        if before == tip || between(&place, &before, &tip, ask) == Some(true) {
            return Some(true);
        }
    }
    between(&place, commit, &tip, ask)
}

/// The same between two commits, whatever the references say meanwhile.
fn between(place: &Place, commit: &str, tip: &str, ask: &dyn Fn(&str, &str) -> Option<bool>) -> Option<bool> {
    let key = (place.shared.clone(), commit.to_owned());
    let held = lock(&HELD).get(&key).cloned().unwrap_or_default();
    if held.yes.as_deref() == Some(tip) {
        return Some(true);
    }
    if held.no.as_deref() == Some(tip) {
        return Some(false);
    }
    let said = ask(commit, tip)?;
    let tip = Some(tip.to_owned());
    if said {
        keep(&HELD, key, Held { yes: tip, no: None });
    } else if !place.shared.join("shallow").exists() {
        // A cut history says no to commits it will hold once it is deepened.
        keep(&HELD, key, Held { yes: held.yes, no: tip });
    }
    Some(said)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::process::Command;

    struct Repo(PathBuf, RefCell<usize>);

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    impl Repo {
        fn new(name: &str) -> Repo {
            let repo = Repo(std::env::temp_dir().join(format!("git-known-{name}-{}", std::process::id())), RefCell::default());
            std::fs::create_dir_all(&repo.0).expect("folder");
            repo.git(&["init", "-q", "-b", "main"]);
            repo
        }
        fn git(&self, args: &[&str]) -> String {
            let who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
            let out = Command::new("git").args(who).args(args).current_dir(&self.0).output().expect("git");
            assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        }
        fn commit(&self, word: &str) -> String {
            self.git(&["commit", "-q", "--allow-empty", "-m", word]);
            self.git(&["rev-parse", "HEAD"])
        }
        fn publish(&self, commit: &str) {
            self.git(&["update-ref", MAIN, commit]);
        }
        /// The answer, and how many times git was asked for it.
        fn holds(&self, commit: &str) -> (Option<bool>, usize) {
            *self.1.borrow_mut() = 0;
            let ask = |commit: &str, tip: &str| {
                *self.1.borrow_mut() += 1;
                let code = Command::new("git").args(["merge-base", "--is-ancestor", commit, tip]).current_dir(&self.0).output().ok()?.status.code();
                code.filter(|c| *c < 2).map(|c| c == 0)
            };
            let held = history_holds(&self.0, commit, MAIN, &ask);
            (held, *self.1.borrow())
        }
    }

    const MAIN: &str = "refs/remotes/origin/main";

    /// @covers PERF-GIT-01
    #[test]
    fn a_main_that_moves_is_asked_again_and_one_that_stands_is_not() {
        let repo = Repo::new("moves");
        let (first, second, third) = (repo.commit("1"), repo.commit("2"), repo.commit("3"));
        repo.publish(&second);
        assert_eq!((repo.holds(&first), repo.holds(&third)), ((Some(true), 1), (Some(false), 1)));
        assert_eq!((repo.holds(&first), repo.holds(&third)), ((Some(true), 0), (Some(false), 0)));
        // It moves, also into the packed references: the no becomes a yes.
        repo.publish(&third);
        repo.git(&["pack-refs", "--all"]);
        assert_eq!((repo.holds(&third), repo.holds(&first)), ((Some(true), 1), (Some(true), 1)));
        assert_eq!((repo.holds(&third), repo.holds(&first)), ((Some(true), 0), (Some(true), 0)));
    }

    /// @covers PERF-GIT-01
    #[test]
    fn a_main_rewritten_without_the_commit_takes_the_yes_back() {
        let repo = Repo::new("rewritten");
        let (kept, dropped) = (repo.commit("kept"), repo.commit("dropped"));
        repo.publish(&dropped);
        assert_eq!(repo.holds(&dropped).0, Some(true));
        repo.git(&["reset", "-q", "--hard", &kept]);
        repo.publish(&repo.commit("other"));
        assert_eq!(repo.holds(&dropped).0, Some(false));
    }

    /// @covers PERF-GIT-01
    #[test]
    fn a_git_that_fails_is_never_an_answer_and_is_asked_again() {
        let repo = Repo::new("fails");
        let commit = repo.commit("1");
        repo.publish(&commit);
        assert_eq!(history_holds(&repo.0, &commit, MAIN, &|_, _| None), None);
        assert_eq!(repo.holds(&commit), (Some(true), 1));
        // Once main has moved, the yes of before does not stand on a git that fails.
        repo.publish(&repo.commit("2"));
        assert_eq!(history_holds(&repo.0, &commit, MAIN, &|_, _| None), None);
        assert_eq!(setting(&repo.0, "a.b", &|| None), None);
        assert_eq!(setting(&repo.0, "a.b", &|| Some("x".into())), Some("x".into()));
        assert!(!reference_is_there(&repo.0, MAIN, &|| false));
        assert!(reference_is_there(&repo.0, MAIN, &|| true));
    }

    /// @covers PERF-GIT-01
    #[test]
    fn a_setting_changed_is_read_at_once_from_every_checkout() {
        let repo = Repo::new("setting");
        repo.commit("1");
        let side = repo.0.join("side");
        repo.git(&["worktree", "add", "-q", "--detach", "side"]);
        for (word, asked) in [("trunk", 1), ("trunk", 0), ("other", 1)] {
            repo.git(&["config", "topics.mainBranch", word]);
            for at in [&repo.0, &side] {
                let times = RefCell::new(0);
                let ask = || {
                    *times.borrow_mut() += 1;
                    Some(repo.git(&["config", "--get", "topics.mainBranch"]))
                };
                assert_eq!((setting(at, "topics.mainBranch", &ask).as_deref(), *times.borrow()), (Some(word), asked));
            }
        }
    }
}
