//! A round of `native/disk` in a process of its own (`lib/disk-scanner.ts`,
//! `lib/disk-round-child.ts`), which ends with it: a disk holds millions of
//! folders, and nothing about them stays in the server. The process is this same
//! binary with [`ROUND_FLAG`]; the plan is the first line in, out go each root as
//! it is read and a "tick" after each slice, which waits for the next line.

use std::future::Future;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

pub const ROUND_FLAG: &str = "--disk-round";
const SLICE: Duration = Duration::from_secs(2);
/// How long the process may say nothing while it owes an answer. Not a limit on
/// the round, which waits between slices for as long as the computer is hot.
const SILENCE: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScannedNode {
    pub name: String,
    pub dir: bool,
    pub bytes: u64,
    pub reclaim: u64,
    pub files: u64,
    pub unreadable: u64,
    pub children: Vec<ScannedNode>,
    pub rest_count: u64,
    pub rest_bytes: u64,
}

impl From<topics_disk::Node> for ScannedNode {
    fn from(n: topics_disk::Node) -> Self {
        Self {
            name: n.name,
            dir: n.dir,
            bytes: n.bytes,
            reclaim: n.reclaim,
            files: n.files,
            unreadable: n.unreadable,
            children: n.children.into_iter().map(Self::from).collect(),
            rest_count: n.rest_count,
            rest_bytes: n.rest_bytes,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PlanRoot {
    pub path: String,
    pub exclude: Vec<String>,
    /// Every change since the state was written was watched.
    pub reuse: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RoundPlan {
    pub roots: Vec<PlanRoot>,
    pub closed: Vec<String>,
    pub depth: usize,
    pub top: usize,
    pub state: Option<PathBuf>,
    pub marks: Option<PathBuf>,
    /// When the round this one takes up again began, in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<u64>,
}

#[derive(Serialize, Deserialize, Default)]
struct Message {
    #[serde(skip_serializing_if = "Option::is_none")]
    root: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    node: Option<ScannedNode>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    tick: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    done: bool,
}

pub type Running<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait RoundEvents: Send {
    /// A root read whole, by its place in the plan; `None` when it cannot be read.
    fn root(&mut self, index: usize, node: Option<ScannedNode>);
    /// Between two slices of the walk: false ends the round.
    fn between(&mut self) -> Running<'_, bool>;
}

/// `Ok(true)` when the round reached its end, `Ok(false)` when it was ended between two slices.
pub trait RoundRunner: Send + Sync {
    fn run<'a>(&'a self, plan: RoundPlan, on: &'a mut dyn RoundEvents) -> Running<'a, Result<bool, String>>;
}

/// The process of one round. It lowers its priority and ends with the round, or
/// when the server is gone. Called by `main` before anything else starts.
pub fn run_child() -> std::io::Result<()> {
    let mut lines = std::io::stdin().lock().lines();
    let Some(first) = lines.next() else { return Ok(()) };
    let plan: RoundPlan = serde_json::from_str(&first?)?;
    topics_disk::lower_priority();
    let mut round = topics_disk::Round::new(topics_disk::Plan {
        roots: plan
            .roots
            .into_iter()
            .map(|r| topics_disk::Root { path: r.path.into(), exclude: r.exclude.into_iter().map(PathBuf::from).collect(), reuse: r.reuse })
            .collect(),
        closed: plan.closed,
        depth: plan.depth,
        top: plan.top,
        state: plan.state,
        marks: plan.marks.map(|file| topics_disk::Marks::load(&file)).unwrap_or_default(),
        since: plan.since.map(|ms| std::time::UNIX_EPOCH + Duration::from_millis(ms)),
    });
    let mut out = std::io::stdout().lock();
    let mut say = |message: Message| -> std::io::Result<()> {
        serde_json::to_writer(&mut out, &message)?;
        out.write_all(b"\n")?;
        out.flush()
    };
    loop {
        let step = round.step(SLICE);
        for (index, node) in step.finished {
            say(Message { root: Some(index), node: node.map(ScannedNode::from), ..Message::default() })?;
        }
        if step.done {
            break;
        }
        say(Message { tick: true, ..Message::default() })?;
        if lines.next().is_none() {
            break;
        }
    }
    say(Message { done: true, ..Message::default() })
}

pub struct ChildRounds {
    pub command: Vec<String>,
    pub silence: Duration,
}

impl ChildRounds {
    /// Our own executable with the flag.
    pub fn own() -> Option<Self> {
        let me = std::env::current_exe().ok()?.to_string_lossy().into_owned();
        Some(Self { command: vec![me, ROUND_FLAG.into()], silence: SILENCE })
    }

    async fn drive(&self, plan: RoundPlan, on: &mut dyn RoundEvents) -> Result<bool, String> {
        let said = |e: std::io::Error| format!("the process of the round: {e}");
        let program = self.command.first().ok_or("no command for a round")?;
        let mut child = tokio::process::Command::new(program)
            .args(&self.command[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(said)?;
        let mut input = child.stdin.take().ok_or("no input to the round")?;
        let mut lines = BufReader::new(child.stdout.take().ok_or("no output from the round")?).lines();
        let first = serde_json::to_string(&plan).map_err(|e| e.to_string())? + "\n";
        input.write_all(first.as_bytes()).await.map_err(said)?;
        loop {
            let line = tokio::time::timeout(self.silence, lines.next_line())
                .await
                .map_err(|_| format!("the process of the round said nothing for {} ms", self.silence.as_millis()))?
                .map_err(said)?;
            let Some(line) = line else {
                let code = child.wait().await.map_err(said)?;
                return Err(format!("the process of the round ended early ({code})"));
            };
            let message: Message = serde_json::from_str(&line).map_err(|e| e.to_string())?;
            if let Some(index) = message.root {
                on.root(index, message.node);
            } else if message.done {
                return Ok(true);
            } else if message.tick {
                if !on.between().await {
                    return Ok(false);
                }
                input.write_all(b"go\n").await.map_err(said)?;
            }
        }
    }
}

impl RoundRunner for ChildRounds {
    fn run<'a>(&'a self, plan: RoundPlan, on: &'a mut dyn RoundEvents) -> Running<'a, Result<bool, String>> {
        Box::pin(self.drive(plan, on))
    }
}

struct Weighed(Option<u64>);

impl RoundEvents for Weighed {
    fn root(&mut self, _: usize, node: Option<ScannedNode>) {
        self.0 = node.map(|n| n.reclaim);
    }

    fn between(&mut self) -> Running<'_, bool> {
        Box::pin(async { true })
    }
}

/// What removing a folder gives back, weighed in a round of its own that keeps nothing.
pub async fn weigh_once(runner: &dyn RoundRunner, path: &std::path::Path, closed: Vec<String>) -> Option<u64> {
    let roots = vec![PlanRoot { path: path.to_string_lossy().into_owned(), ..PlanRoot::default() }];
    let mut weighed = Weighed(None);
    runner.run(RoundPlan { roots, closed, ..RoundPlan::default() }, &mut weighed).await.ok()?;
    weighed.0
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    struct Kept(Vec<(usize, Option<u64>)>, usize);

    impl RoundEvents for Kept {
        fn root(&mut self, index: usize, node: Option<ScannedNode>) {
            self.0.push((index, node.map(|n| n.bytes)));
        }

        fn between(&mut self) -> Running<'_, bool> {
            self.1 += 1;
            Box::pin(async { true })
        }
    }

    async fn run(script: &str, silence: Duration) -> (Result<bool, String>, Kept) {
        let rounds = ChildRounds { command: vec!["/bin/sh".into(), "-c".into(), script.into()], silence };
        let mut kept = Kept(Vec::new(), 0);
        let answer = rounds.run(RoundPlan::default(), &mut kept).await;
        (answer, kept)
    }

    #[tokio::test]
    async fn roots_ticks_and_the_end_are_read_line_by_line() {
        let script = r#"read plan; echo '{"root":0,"node":{"bytes":7}}'; echo '{"tick":true}'; read go; echo '{"root":1}'; echo '{"done":true}'"#;
        let (answer, kept) = run(script, Duration::from_secs(5)).await;
        assert_eq!(answer, Ok(true));
        assert_eq!((kept.0, kept.1), (vec![(0, Some(7)), (1, None)], 1));
    }

    #[tokio::test]
    async fn a_process_that_dies_or_stops_answering_fails_the_round() {
        let (died, _) = run("read plan; exit 3", Duration::from_secs(5)).await;
        assert!(died.is_err_and(|e| e.contains("ended early")));
        let (silent, _) = run("read plan; exec sleep 30", Duration::from_millis(200)).await;
        assert!(silent.is_err_and(|e| e.contains("said nothing")));
    }
}
