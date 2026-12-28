//! The cases of `bounded-spawn.test.ts`, `pid-liveness.test.ts` and
//! `kill-agent-tree.test.ts` that need the machine or the clock.
#![cfg(unix)]

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use topics_server_fleet::api::processes::{self as api, SpawnOptions};
use topics_server_fleet::ports::processes::{AgentSessions, BoxFuture};
use topics_server_fleet::processes::spawn::prune_groups;

fn sh(script: &str) -> Vec<String> {
    ["sh", "-c", script].map(String::from).to_vec()
}

fn within(timeout_ms: u64) -> SpawnOptions {
    SpawnOptions { timeout: Duration::from_millis(timeout_ms), ..Default::default() }
}

async fn gone(pid: u32) -> bool {
    let end = Instant::now() + Duration::from_secs(5);
    while api::is_pid_alive(pid) {
        if Instant::now() > end {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    true
}

#[tokio::test]
async fn a_large_stdout_arrives_whole_even_when_read_after_the_exit() {
    let argv = sh("head -c 20000000 /dev/zero | tr '\\0' a");
    let launch = api::Launch { argv: &argv, cwd: None, env: None, pipe_stdin: false, timeout: Duration::from_secs(60), grace: None };
    let mut process = api::spawn_bounded(launch).unwrap();
    assert_eq!(process.exited().await, Some(0));
    assert!(!process.timed_out());
    let mut read = 0;
    while let Some(chunk) = process.stdout.recv().await {
        read += chunk.len();
    }
    assert_eq!(read, 20_000_000);
}

#[tokio::test]
async fn a_grandchild_holding_the_pipe_is_gone_after_the_deadline() {
    let result = api::run_bounded(&sh("trap '' TERM; sleep 30 & echo $!; wait"), SpawnOptions { grace: Some(Duration::from_millis(100)), ..within(300) }).await;
    assert!(result.timed_out);
    assert_eq!(result.exit_code, None);
    let grandchild: u32 = result.stdout.trim().parse().unwrap();
    assert!(gone(grandchild).await);
}

#[test]
fn a_prune_checks_one_batch_and_reaches_the_rest_later() {
    let mut live: VecDeque<u32> = (1..=6).collect();
    let checked = Mutex::new(Vec::new());
    let exists = |pid: u32| {
        checked.lock().unwrap().push(pid);
        pid < 3
    };
    prune_groups(&mut live, exists, 4);
    assert_eq!(*checked.lock().unwrap(), [1, 2, 3, 4]);
    assert_eq!(live, [5, 6, 1, 2]);
    prune_groups(&mut live, exists, 4);
    assert_eq!(live, [1, 2]);
}

struct Session {
    pid: Option<u32>,
    released: Arc<Mutex<Vec<String>>>,
}

impl AgentSessions for Session {
    fn cli_pid(&self, _key: &str) -> Option<u32> {
        self.pid
    }
    fn release_swap_freeze<'a>(&'a self, key: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move { self.released.lock().unwrap().push(key.to_string()) })
    }
}

#[tokio::test]
async fn an_agent_stop_kills_its_tree_and_no_other() {
    let spawn = || tokio::process::Command::new("sh").args(["-c", "sleep 30 & wait"]).process_group(0).kill_on_drop(true).spawn().unwrap();
    let (mut mine, mut sibling) = (spawn(), spawn());
    let (pid, other) = (mine.id().unwrap(), sibling.id().unwrap());
    tokio::time::sleep(Duration::from_millis(200)).await;
    let tree = api::descendant_pids(pid, true).await;
    assert_eq!(tree.len(), 2);
    let released = Arc::new(Mutex::new(Vec::new()));
    api::kill_agent_process_tree(&Session { pid: Some(pid), released: released.clone() }, "s").await;
    api::kill_agent_process_tree(&Session { pid: None, released: released.clone() }, "none").await;
    assert_eq!(*released.lock().unwrap(), ["s", "none"]);
    let _ = mine.wait().await;
    for pid in tree {
        assert!(gone(pid).await);
    }
    assert!(api::is_pid_alive(other));
    let rest: HashSet<u32> = api::descendant_pids(other, true).await;
    api::kill_process_tree(other, Duration::from_millis(100), true).await;
    let _ = sibling.wait().await;
    for pid in rest {
        assert!(gone(pid).await);
    }
}

#[tokio::test]
async fn a_zombie_is_dead_and_its_parent_alive() {
    let mut child = std::process::Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap();
    let pid = child.id();
    let parent = std::process::id();
    if cfg!(target_os = "linux") {
        assert!(gone(pid).await);
    }
    assert!(api::is_pid_alive(parent));
    child.wait().unwrap();
    assert!(!api::is_pid_alive(pid));
    assert_eq!(api::live_pids(&[parent, pid, parent]).await, [parent]);
}

#[tokio::test]
async fn watched_rows_are_reported_gone_once_and_settled_ones_never() {
    struct Rows(Arc<Mutex<Vec<(u32, u32)>>>);
    impl api::Watched for Rows {
        type Row = (u32, u32);
        fn pid_of(&self, row: &Self::Row) -> Option<u32> {
            (row.1 > 0).then_some(row.1)
        }
        fn settled(&self, row: &Self::Row) -> bool {
            row.0 == 3
        }
        fn on_gone(&self, row: Self::Row) {
            self.0.lock().unwrap().push(row);
        }
    }
    let said = Arc::new(Mutex::new(Vec::new()));
    let watch = api::ExitWatch::new(Duration::from_millis(30), Rows(said.clone()));
    let mine = std::process::id();
    for row in [(1, mine), (2, 0), (3, 0)] {
        watch.add(row);
    }
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(*said.lock().unwrap(), [(2, 0)]);
}

#[tokio::test]
async fn the_ceiling_of_the_variable_shortens_every_deadline() {
    std::env::set_var("TOPICS_SPAWN_TIMEOUT_CAP_MS", "200");
    let started = std::time::Instant::now();
    let done = api::run_bounded(&sh("sleep 20"), within(60_000)).await;
    std::env::remove_var("TOPICS_SPAWN_TIMEOUT_CAP_MS");
    assert!(done.timed_out && started.elapsed() < std::time::Duration::from_secs(10));
}
