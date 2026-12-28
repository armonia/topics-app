//! `server/services/ci-queue-red-hold.ts`: a pull request thrown out by a red the
//! queue already knows is not its card's.
//!
//! `scripts/ci-quarantine-queue.ts` writes on the `ci-state` branch what each merge
//! group showed and which tests are red on independent pull requests. Here the
//! board reads it for one ejection: an approved card waits while the repair is
//! open, and its pull request goes back in the queue when the repair is on main.
//! Nothing is spared: the next group runs every test again.

use serde::Serialize;
use serde_json::Value;

use super::gh::spawn;
use crate::ports::Runner;

/// How long a card waits for the learner to read its group. Past it, the learner is taken as down.
pub const UNREAD_MINUTES: i64 = 30;
/// `MAX_HOLD_HOURS`: how long a queue red may hold a pull request.
pub const MAX_HOLD_HOURS: i64 = 6;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum QueueRedVerdict {
    None,
    /// The learner has not read this group yet: too early to blame the card.
    Unread,
    Hold { tests: Vec<String> },
    Cured { tests: Vec<String> },
    /// The card waited past the cap for a repair that is not on main: judged as any other.
    Expired { tests: Vec<String> },
}

/// `Date.parse` of the times GitHub, the board and the learner write.
fn millis(at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at).ok().map(|t| t.timestamp_millis())
}

fn items(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

/// `repaired_at(test, since)` = when the board closed the repair card of that red. A group that
/// carried a known red says nothing about the card, unless the card's own diff reaches a red test or a job
/// went red without naming one. A `repair` card is never held: two repairs would wait for each other.
/// A state that cannot be read judges nothing: the queue is judged as before.
pub fn judge_queue_red(state: &str, run_id: u64, ejected_at: Option<&str>, repaired_at: &dyn Fn(&str, &str) -> Option<String>, now: i64, repair: bool) -> QueueRedVerdict {
    let state: Value = serde_json::from_str(state).unwrap_or(Value::Null);
    let runs: Vec<&Value> = items(&state["queueRuns"]).iter().filter(|r| r["id"].is_string() && r["reds"].is_array() && r["members"].is_array()).collect();
    // No run ever read: this repository has no learner.
    if runs.is_empty() {
        return QueueRedVerdict::None;
    }
    let left = ejected_at.and_then(millis);
    let id = run_id.to_string();
    let Some(seen) = runs.iter().find(|r| r["id"] == id.as_str()) else {
        return match left {
            Some(left) if now - left < UNREAD_MINUTES * 60_000 => QueueRedVerdict::Unread,
            _ => QueueRedVerdict::None,
        };
    };
    if !items(&seen["own"]).is_empty() || !items(&seen["unnamed"]).is_empty() {
        return QueueRedVerdict::None;
    }
    let after_left = |at: &str| matches!((millis(at), left), (Some(at), Some(left)) if at > left);
    let mut tests: Vec<&str> = Vec::new();
    for test in items(&seen["reds"]).iter().filter_map(|r| r["test"].as_str()) {
        if !tests.contains(&test) {
            tests.push(test);
        }
    }
    let mut standing = Vec::new();
    let mut cured = Vec::new();
    for test in tests {
        let open = items(&state["queue"]).iter().find(|q| q["id"] == test && q["since"].is_string());
        if let Some(open) = open {
            match repaired_at(test, open["since"].as_str().unwrap_or_default()) {
                None => standing.push(test.to_string()),
                // An ejection later than the repair is not explained by it: judged as any other.
                Some(at) if after_left(&at) => cured.push(test.to_string()),
                Some(_) => {}
            }
        } else if items(&state["queueCured"]).iter().any(|c| c["id"] == test && c["at"].as_str().is_some_and(after_left)) {
            cured.push(test.to_string());
        }
    }
    if !standing.is_empty() {
        if repair {
            QueueRedVerdict::None
        } else if left.is_some_and(|left| now - left >= MAX_HOLD_HOURS * 3_600_000) {
            QueueRedVerdict::Expired { tests: standing }
        } else {
            QueueRedVerdict::Hold { tests: standing }
        }
    } else if cured.is_empty() {
        QueueRedVerdict::None
    } else {
        QueueRedVerdict::Cured { tests: cured }
    }
}

/// `quarantine.json` of the checkout's `origin/ci-state`; `None` when it cannot be read.
pub fn ci_state(runner: &dyn Runner, repo_path: &str) -> Option<String> {
    // By its own ref, never `FETCH_HEAD`: another fetch of the checkout in between rewrites that one.
    if spawn(runner, &["git", "fetch", "--quiet", "origin", "+refs/heads/ci-state:refs/remotes/origin/ci-state"], repo_path).code != 0 {
        return None;
    }
    let shown = spawn(runner, &["git", "show", "origin/ci-state:quarantine.json"], repo_path);
    (shown.code == 0).then_some(shown.stdout)
}

/// A branch whose card repairs a red of the queue or of main. Bound to `?1` = the branch.
pub const IS_REPAIR_BRANCH: &str = "SELECT 1 FROM tasks WHERE delivery_branch = ?1 AND (claude_task_id LIKE 'ci-queue-red:%' OR claude_task_id LIKE 'main-ci-red:%') LIMIT 1";

/// A recurrence reopens the same card (its key keeps the first date): the test names it, the date of
/// the close decides. Bound to `?1` = the test, `?2` = since when the red stands.
pub const REPAIR_CLOSED_AT: &str = "SELECT completed_at FROM tasks WHERE claude_task_id LIKE 'ci-queue-red:%' AND instr(claude_task_id, ':' || ?1 || ':') > 0 AND status = 'done' AND completed_at >= ?2 AND NOT EXISTS (SELECT 1 FROM tasks WHERE claude_task_id LIKE 'ci-queue-red:%' AND instr(claude_task_id, ':' || ?1 || ':') > 0 AND status != 'done' AND archived = 0) ORDER BY completed_at DESC LIMIT 1";

#[cfg(test)]
mod tests {
    use super::*;

    const STATE: &str = r#"{"queue":[{"id":"t/a.test.ts","since":"2026-12-26T09:00:00.000Z"}],
        "queueCured":[{"id":"t/b.test.ts","since":"x","at":"2026-12-26T12:00:00.000Z"}],
        "queueRuns":[{"id":"1","members":[1],"own":[],"reds":[{"test":"t/a.test.ts"}]},
                     {"id":"2","members":[2],"own":[],"reds":[{"test":"t/b.test.ts"}]},
                     {"id":"3","members":[3],"own":["t/a.test.ts"],"reds":[{"test":"t/a.test.ts"}]}]}"#;
    const LEFT: &str = "2026-12-26T10:00:00Z";

    fn judge(run: u64, repaired: Option<&str>, minutes_later: i64) -> QueueRedVerdict {
        let repaired = repaired.map(str::to_string);
        judge_queue_red(STATE, run, Some(LEFT), &|_, _| repaired.clone(), millis(LEFT).unwrap() + minutes_later * 60_000, false)
    }

    #[test]
    fn a_known_red_holds_until_its_repair_and_never_spares_a_diff_that_reaches_the_test() {
        let a = vec!["t/a.test.ts".to_string()];
        assert_eq!(judge(1, None, 1), QueueRedVerdict::Hold { tests: a.clone() });
        assert_eq!(judge(1, Some("2026-12-26T11:00:00.000Z"), 1), QueueRedVerdict::Cured { tests: a });
        assert_eq!(judge(1, Some("2026-12-26T09:30:00.000Z"), 1), QueueRedVerdict::None);
        assert_eq!(judge(2, None, 1), QueueRedVerdict::Cured { tests: vec!["t/b.test.ts".into()] });
        assert_eq!(judge(3, None, 1), QueueRedVerdict::None);
        assert_eq!(judge(4, None, 29), QueueRedVerdict::Unread);
        assert_eq!(judge(4, None, 30), QueueRedVerdict::None);
        assert_eq!(judge_queue_red("{}", 1, Some(LEFT), &|_, _| None, 0, false), QueueRedVerdict::None);
    }

    #[test]
    fn a_job_red_without_a_test_is_not_covered_by_a_known_red() {
        let state = STATE.replace(r#""id":"1","members":[1],"own":[]"#, r#""id":"1","members":[1],"own":[],"unnamed":["gates"]"#);
        assert_eq!(judge_queue_red(&state, 1, Some(LEFT), &|_, _| None, millis(LEFT).unwrap(), false), QueueRedVerdict::None);
    }

    #[test]
    fn the_wait_ends_at_the_cap_and_a_repair_is_never_held() {
        let a = vec!["t/a.test.ts".to_string()];
        let at = |minutes: i64, repair: bool| judge_queue_red(STATE, 1, Some(LEFT), &|_, _| None, millis(LEFT).unwrap() + minutes * 60_000, repair);
        assert_eq!(at(359, false), QueueRedVerdict::Hold { tests: a.clone() });
        assert_eq!(at(360, false), QueueRedVerdict::Expired { tests: a });
        assert_eq!(at(1, true), QueueRedVerdict::None);
    }

    /// Another fetch of the same checkout right after ours: `FETCH_HEAD` then names `main`.
    struct Busy;
    impl Runner for Busy {
        fn run(&self, command: &crate::ports::Command<'_>) -> crate::ports::Output {
            let out = crate::testing::LocalRunner.run(command);
            if command.argv.get(1) == Some(&"fetch") {
                spawn(&crate::testing::LocalRunner, &["git", "fetch", "--quiet", "origin", "main"], command.cwd.unwrap_or("."));
            }
            out
        }
    }

    #[test]
    fn the_state_is_read_from_its_own_ref_whatever_was_fetched_after_it() {
        let root = std::env::temp_dir().join(format!("queue-red-ref-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("origin")).unwrap();
        let git = |dir: &str, args: &[&str]| {
            let cwd = root.join(dir);
            let argv: Vec<&str> = ["git", "-c", "user.name=t", "-c", "user.email=t@t"].into_iter().chain(args.iter().copied()).collect();
            let out = spawn(&crate::testing::LocalRunner, &argv, &cwd.to_string_lossy());
            assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
        };
        git("origin", &["init", "-q", "-b", "main"]);
        git("origin", &["commit", "-q", "--allow-empty", "-m", "main"]);
        git("origin", &["switch", "-qc", "ci-state"]);
        std::fs::write(root.join("origin/quarantine.json"), "{}").unwrap();
        git("origin", &["add", "quarantine.json"]);
        git("origin", &["commit", "-qm", "state"]);
        git("origin", &["switch", "-q", "main"]);
        git("", &["clone", "-q", "origin", "repo"]);
        assert_eq!(ci_state(&Busy, &root.join("repo").to_string_lossy()).as_deref(), Some("{}"));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
