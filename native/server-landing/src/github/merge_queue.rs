//! Is GitHub's merge queue on for `main` of a repo.
//!
//! Three answers, never two: an unreadable answer is not "off". A failed query
//! falls back to the last answer read, however old, and with none it is unknown:
//! callers must then neither merge locally nor push main.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Map, Value};
use topics_server_core::js;

use super::gh;
use crate::ports::{QueueMode, QueueStateFile, Runner};

/// Where the last answers survive a restart, under the state folder.
pub const STATE_FILE: &str = ".state/merge-queue.json";

const TTL_MS: i64 = 5 * 60_000;
/// Two cache lifetimes: one cached answer counts, a fallback from an outage does not.
pub const FRESH_MAX_AGE_MS: i64 = 10 * 60_000;

/// Reason shown on the card when nothing was ever read about the queue.
pub const QUEUE_UNKNOWN_REASON: &str = "stato della merge queue di main sconosciuto (GitHub non risponde): niente merge locale né push di main, il land riprova al giro successivo"; // allow-italian: reason shown on the card

const QUERY: &str = "query=query($o:String!,$n:String!){repository(owner:$o,name:$n){mergeQueue(branch:\"main\"){url}}}";

/// `true`/`false` = GitHub answered; `None` = nobody could tell.
pub type QueueQuery = Box<dyn Fn(&str, &str) -> Option<bool> + Send + Sync>;
pub type Clock = Box<dyn Fn() -> i64 + Send + Sync>;

/// The real question, through `gh api graphql`.
pub fn gh_merge_queue_query(runner: &dyn Runner, cwd: &str, repo: &str) -> Option<bool> {
    let mut parts = repo.split('/');
    let owner = parts.next().filter(|o| !o.is_empty())?;
    let name = parts.next().filter(|n| !n.is_empty())?;
    let (o, n) = (format!("o={owner}"), format!("n={name}"));
    let out = gh::spawn(
        runner,
        &["gh", "api", "graphql", "-f", QUERY, "-f", &o, "-f", &n],
        cwd,
    );
    if out.code != 0 {
        return None;
    }
    let answer: Value = serde_json::from_str(&out.stdout).ok()?;
    let repository = answer
        .get("data")?
        .get("repository")
        .filter(|r| !r.is_null())?;
    Some(
        repository
            .get("mergeQueue")
            .and_then(|q| q.get("url"))
            .and_then(Value::as_str)
            .is_some_and(|u| !u.is_empty()),
    )
}

#[derive(Clone, Copy)]
struct Known {
    on: bool,
    /// `None`: only persisted by an earlier boot, a fallback and never a reason to skip the query.
    at: Option<i64>,
}

#[derive(Default)]
struct Answers {
    loaded: bool,
    known: HashMap<String, Known>,
}

/// One per server: the answers are shared by every land.
pub struct MergeQueue {
    file: Arc<dyn QueueStateFile>,
    query: QueueQuery,
    now: Clock,
    answers: Mutex<Answers>,
}

impl MergeQueue {
    pub fn new(runner: Arc<dyn Runner>, file: Arc<dyn QueueStateFile>) -> Self {
        Self::with(
            file,
            Box::new(move |cwd, repo| gh_merge_queue_query(&*runner, cwd, repo)),
            Box::new(js::now_ms),
        )
    }

    pub fn with(file: Arc<dyn QueueStateFile>, query: QueueQuery, now: Clock) -> Self {
        Self {
            file,
            query,
            now,
            answers: Mutex::default(),
        }
    }

    fn answers(&self) -> MutexGuard<'_, Answers> {
        let mut answers = self.answers.lock().unwrap_or_else(|p| p.into_inner());
        if !answers.loaded {
            answers.loaded = true;
            match self.saved() {
                Ok(saved) => {
                    for (repo, value) in saved {
                        let on = value.get("on").and_then(Value::as_bool).unwrap_or(false);
                        answers.known.entry(repo).or_insert(Known { on, at: None });
                    }
                }
                Err(why) => eprintln!("[merge-queue] cannot read the persisted answers: {why}"),
            }
        }
        answers
    }

    /// The entries of the state file that hold an answer; the others are ignored.
    fn saved(&self) -> Result<Map<String, Value>, String> {
        let mut out = Map::new();
        let data = self.file.read()?;
        if let Some(repos) = data
            .as_ref()
            .and_then(|d| d.get("repos"))
            .and_then(Value::as_object)
        {
            for (repo, value) in repos {
                if let (Some(on), Some(at)) = (
                    value.get("on").and_then(Value::as_bool),
                    value.get("at").filter(|at| at.is_number()),
                ) {
                    out.insert(repo.clone(), json!({ "on": on, "at": at }));
                }
            }
        }
        Ok(out)
    }

    fn persist(&self, repo: &str, on: bool, at: i64) {
        let written = self.saved().and_then(|mut all| {
            all.insert(repo.into(), json!({ "on": on, "at": at }));
            self.file.write(&js::stringify(&json!({ "repos": all })))
        });
        if let Err(why) = written {
            eprintln!("[merge-queue] cannot persist the answer: {why}");
        }
    }

    pub fn mode(&self, cwd: &str, repo: &str) -> QueueMode {
        let hit = self.answers().known.get(repo).copied();
        let word = |on: bool| if on { QueueMode::On } else { QueueMode::Off };
        if let Some(Known { on, at: Some(at) }) = hit {
            if (self.now)() - at < TTL_MS {
                return word(on);
            }
        }
        // The last answer read stays valid past its lifetime: only a successful query may change it.
        let Some(on) = (self.query)(cwd, repo) else {
            return hit.map_or(QueueMode::Unknown, |h| word(h.on));
        };
        let at = (self.now)();
        let mut answers = self.answers();
        answers
            .known
            .insert(repo.into(), Known { on, at: Some(at) });
        if hit.is_none_or(|h| h.on != on || h.at.is_none()) {
            // Under the lock: two answers written together would lose one.
            self.persist(repo, on, at);
        }
        word(on)
    }

    /// For decisions only a queue known to be on may unlock: a stale fallback is unknown here.
    pub fn fresh_mode(&self, cwd: &str, repo: &str) -> QueueMode {
        let mode = self.mode(cwd, repo);
        let at = self.answers().known.get(repo).and_then(|k| k.at);
        // A clock that went back gives a negative age: that answer is not fresh either.
        match at.map(|at| (self.now)() - at) {
            Some(age) if (0..=FRESH_MAX_AGE_MS).contains(&age) => mode,
            _ => QueueMode::Unknown,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering};

    #[derive(Default)]
    pub struct MemoryFile(pub Mutex<Option<Value>>);

    impl QueueStateFile for MemoryFile {
        fn read(&self) -> Result<Option<Value>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn write(&self, json: &str) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(serde_json::from_str(json).unwrap());
            Ok(())
        }
    }

    fn queue(
        file: &Arc<MemoryFile>,
        script: Vec<Option<bool>>,
        clock: &Arc<AtomicI64>,
    ) -> MergeQueue {
        let (left, clock) = (Mutex::new(script), clock.clone());
        let next = move |_: &str, _: &str| {
            let mut left = left.lock().unwrap();
            if left.is_empty() {
                None
            } else {
                left.remove(0)
            }
        };
        MergeQueue::with(
            file.clone(),
            Box::new(next),
            Box::new(move || clock.load(Ordering::SeqCst)),
        )
    }

    #[test]
    fn a_silent_github_with_nothing_ever_read_is_unknown_never_off() {
        let mode = queue(&Arc::default(), vec![], &Arc::default());
        assert_eq!(mode.mode("/r", "o/r"), QueueMode::Unknown);
    }

    #[test]
    fn a_failed_query_keeps_the_last_answer_but_is_not_fresh() {
        let clock = Arc::new(AtomicI64::new(1_000));
        let queue = queue(&Arc::default(), vec![Some(true)], &clock);
        assert_eq!(queue.mode("/r", "o/r"), QueueMode::On);
        clock.fetch_add(FRESH_MAX_AGE_MS, Ordering::SeqCst);
        assert_eq!(queue.fresh_mode("/r", "o/r"), QueueMode::On);
        clock.fetch_add(1, Ordering::SeqCst);
        assert_eq!(
            (queue.mode("/r", "o/r"), queue.fresh_mode("/r", "o/r")),
            (QueueMode::On, QueueMode::Unknown)
        );
        clock.store(0, Ordering::SeqCst);
        assert_eq!(queue.fresh_mode("/r", "o/r"), QueueMode::Unknown);
    }

    #[test]
    fn a_restart_keeps_the_answer_as_a_fallback_and_asks_again() {
        let (file, clock) = (Arc::<MemoryFile>::default(), Arc::new(AtomicI64::new(5)));
        assert_eq!(
            queue(&file, vec![Some(true)], &clock).mode("/r", "o/r"),
            QueueMode::On
        );
        let silent = queue(&file, vec![], &clock);
        assert_eq!(
            (silent.mode("/r", "o/r"), silent.fresh_mode("/r", "o/r")),
            (QueueMode::On, QueueMode::Unknown)
        );
        assert_eq!(
            queue(&file, vec![Some(false)], &clock).mode("/r", "o/r"),
            QueueMode::Off
        );
        assert_eq!(
            *file.0.lock().unwrap(),
            Some(json!({ "repos": { "o/r": { "on": false, "at": 5 } } }))
        );
    }
}
