//! One door and one pace for every GitHub call of the server: a token bucket
//! with a queue in order, and the batches that may leave from another machine.
//!
//! At most `burst` calls leave at once, then one every `1 / rate` seconds.
//! Nothing is dropped below the ceiling of the queue, and the wait comes before
//! the call's own timeout: a queued call is never killed for having queued.

use std::collections::VecDeque;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use regex::Regex;
use tokio::sync::oneshot;

use super::js;
use super::spawn::{argv, run_piped, Spawn, Spawned, CALL_TIMEOUT_MS};
use topics_server_core::js::now_ms;

pub const RATE_DEFAULT: f64 = 1.0;
pub const BURST_DEFAULT: f64 = 3.0;
pub const BULK_MIN_DEFAULT: usize = 5;
pub const QUEUE_MAX_DEFAULT: usize = 500;
/// Exit code of a call refused because the queue is full (EX_TEMPFAIL).
pub const QUEUE_FULL_CODE: i64 = 75;
/// Per remote call, on top of the pacing.
const BULK_PER_CALL_MS: u64 = 30_000;
pub const BULK_MARK: &str = "__topics_github_bulk__";

/// The time a gate lives in.
pub trait GateClock: Send + Sync {
    fn now(&self) -> i64;
    fn later(&self, call: Box<dyn FnOnce() + Send>, ms: u64);
}

struct RealClock;

impl GateClock for RealClock {
    fn now(&self) -> i64 {
        now_ms()
    }
    fn later(&self, call: Box<dyn FnOnce() + Send>, ms: u64) {
        // A thread, not a task: the gate is one per process, and a task dies with the
        // runtime of whoever queued first, leaving every later caller waiting for good.
        // At most one per gate is asleep.
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(ms));
            call();
        });
    }
}

/// `High` (land, pull requests, checks) always leaves before `Bulk` (mass cancellations).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lane {
    High,
    Bulk,
}

struct Bucket {
    tokens: f64,
    last: i64,
    timer_set: bool,
    high: VecDeque<oneshot::Sender<()>>,
    bulk: VecDeque<oneshot::Sender<()>>,
}

impl Bucket {
    fn waiting(&self) -> usize {
        self.high.len() + self.bulk.len()
    }
}

struct Inner {
    rate: f64,
    burst: f64,
    max_queue: usize,
    clock: Arc<dyn GateClock>,
    bucket: Mutex<Bucket>,
}

#[derive(Clone)]
pub struct RateGate(Arc<Inner>);

impl RateGate {
    pub fn new(rate: f64, burst: f64, max_queue: Option<usize>) -> Self {
        Self::with_clock(rate, burst, max_queue, Arc::new(RealClock))
    }

    pub fn with_clock(rate: f64, burst: f64, max_queue: Option<usize>, clock: Arc<dyn GateClock>) -> Self {
        let rate = if rate > 0.0 && rate.is_finite() { rate } else { RATE_DEFAULT };
        let burst = if burst >= 1.0 && burst.is_finite() { burst.floor() } else { BURST_DEFAULT };
        let bucket = Bucket { tokens: burst, last: clock.now(), timer_set: false, high: VecDeque::new(), bulk: VecDeque::new() };
        let max_queue = max_queue.filter(|n| *n >= 1).unwrap_or(QUEUE_MAX_DEFAULT);
        Self(Arc::new(Inner { rate, burst, max_queue, clock, bucket: Mutex::new(bucket) }))
    }

    pub fn rate(&self) -> f64 {
        self.0.rate
    }
    pub fn burst(&self) -> f64 {
        self.0.burst
    }
    /// Calls waiting right now.
    pub fn queued(&self) -> usize {
        self.lock().waiting()
    }

    fn lock(&self) -> MutexGuard<'_, Bucket> {
        self.0.bucket.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Returns when the caller may make one call; an error when the queue is full.
    pub async fn acquire(&self, lane: Lane) -> Result<(), String> {
        let turn = {
            let mut bucket = self.lock();
            if bucket.waiting() >= self.0.max_queue {
                return Err(format!("github queue full ({} calls waiting)", self.0.max_queue));
            }
            let (go, turn) = oneshot::channel();
            match lane {
                Lane::High => bucket.high.push_back(go),
                Lane::Bulk => bucket.bulk.push_back(go),
            }
            turn
        };
        self.pump();
        turn.await.map_err(|_| "github queue closed".to_string())
    }

    fn pump(&self) {
        let wait = {
            let mut bucket = self.lock();
            let now = self.0.clock.now();
            bucket.tokens = self.0.burst.min(bucket.tokens + (now - bucket.last) as f64 / 1000.0 * self.0.rate);
            bucket.last = now;
            while bucket.tokens >= 1.0 {
                let Some(go) = bucket.high.pop_front().or_else(|| bucket.bulk.pop_front()) else { break };
                // A caller that gave up while queued spends no turn.
                if go.send(()).is_ok() {
                    bucket.tokens -= 1.0;
                }
            }
            if bucket.waiting() == 0 || bucket.timer_set {
                return;
            }
            bucket.timer_set = true;
            (((1.0 - bucket.tokens) / self.0.rate * 1000.0).ceil() as u64).max(1)
        };
        let gate = self.clone();
        self.0.clock.later(
            Box::new(move || {
                gate.lock().timer_set = false;
                gate.pump();
            }),
            wait,
        );
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct GateConfig {
    pub rate: f64,
    pub burst: f64,
    pub max_queue: usize,
    /// The command every large batch runs through; `None` = locally.
    pub bulk_remote: Option<Vec<String>>,
    pub bulk_min: usize,
}

impl GateConfig {
    /// From `TOPICS_GITHUB_*`; a value that is not a positive number is the default.
    pub fn from_env(env: impl Fn(&str) -> Option<String>) -> Self {
        let num = |name: &str, fallback: f64| {
            env(name).filter(|raw| !js::trim(raw).is_empty()).map(|raw| js::number(&raw)).filter(|n| n.is_finite() && *n > 0.0).unwrap_or(fallback)
        };
        // A fraction under one floors to zero, which is the default again.
        let whole = |name: &str, fallback: f64| Some(num(name, fallback).floor()).filter(|n| *n != 0.0).unwrap_or(fallback);
        Self {
            rate: num("TOPICS_GITHUB_RATE", RATE_DEFAULT),
            burst: whole("TOPICS_GITHUB_BURST", BURST_DEFAULT),
            max_queue: whole("TOPICS_GITHUB_QUEUE_MAX", QUEUE_MAX_DEFAULT as f64) as usize,
            bulk_remote: parse_prefix(env("TOPICS_GITHUB_BULK_REMOTE").as_deref()),
            bulk_min: whole("TOPICS_GITHUB_BULK_MIN", BULK_MIN_DEFAULT as f64) as usize,
        }
    }

    pub fn of_process() -> Self {
        Self::from_env(|name| std::env::var(name).ok())
    }
}

/// `["ssh","node"]` or `ssh node`: an argv prefix, never a shell string.
pub fn parse_prefix(raw: Option<&str>) -> Option<Vec<String>> {
    let text = js::trim(raw?);
    if text.is_empty() {
        return None;
    }
    if text.starts_with('[') {
        let parts: Vec<String> = serde_json::from_str(text).ok()?;
        return (!parts.is_empty() && parts.iter().all(|p| !p.is_empty())).then_some(parts);
    }
    Some(text.split_whitespace().map(str::to_string).collect())
}

static GATE: LazyLock<RateGate> = LazyLock::new(|| {
    let c = GateConfig::of_process();
    RateGate::new(c.rate, c.burst, Some(c.max_queue))
});

/// The server's one gate, built on first use from the environment. Network git
/// calls made outside this group wait here too.
pub fn github_gate() -> &'static RateGate {
    &GATE
}

/// A call that reaches GitHub over the network: any `gh`, and git's remote subcommands.
pub fn is_github_call(argv: &[String]) -> bool {
    let bin = argv.first().and_then(|a| a.rsplit(['/', '\\']).next()).unwrap_or_default();
    match bin {
        "gh" | "gh.exe" => return true,
        "git" | "git.exe" => {}
        _ => return false,
    }
    let mut args = argv.iter().skip(1);
    while let Some(arg) = args.next() {
        if matches!(arg.as_str(), "-C" | "-c" | "--git-dir" | "--work-tree") {
            args.next();
        } else if !arg.starts_with('-') {
            return matches!(arg.as_str(), "push" | "fetch" | "pull" | "ls-remote" | "clone");
        }
    }
    false
}

pub fn github_lane(argv: &[String]) -> Lane {
    if argv.len() >= 3 && argv[0] == "gh" && argv[1] == "run" && argv[2] == "cancel" {
        Lane::Bulk
    } else {
        Lane::High
    }
}

/// POSIX single quotes: the remote side gets each argument back as it was.
pub fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// What the remote runs from stdin: each call, its exit code on a marked line, a pause.
pub fn bulk_script(calls: &[Vec<String>], rate: f64) -> String {
    let pause = js::fixed3(1.0 / rate);
    let lines: Vec<String> = calls
        .iter()
        .enumerate()
        .map(|(i, argv)| {
            let quoted: Vec<String> = argv.iter().map(|a| shell_quote(a)).collect();
            let sleep = if i + 1 < calls.len() { format!("; sleep {pause}") } else { String::new() };
            format!("{} </dev/null; echo \"{BULK_MARK} {i} $?\"{sleep}", quoted.join(" "))
        })
        .collect();
    format!("{}\n", lines.join("\n"))
}

/// Exit code of each call, from the marked lines; a missing line is `None`.
pub fn parse_bulk_output(out: &str, count: usize) -> Vec<Option<i64>> {
    static LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?m)^{BULK_MARK} ([0-9]+) ([0-9]+)\s*$")).expect("static pattern"));
    let mut codes = vec![None; count];
    for m in LINE.captures_iter(out) {
        if let (Ok(i), Ok(code)) = (m[1].parse::<usize>(), m[2].parse()) {
            if let Some(slot) = codes.get_mut(i) {
                *slot = Some(code);
            }
        }
    }
    codes
}

/// The one invocation of the remote command, with the batch's script on stdin.
#[async_trait]
pub trait RemoteSpawn: Send + Sync {
    async fn run(&self, argv: &[String], cwd: &str, input: &str, cap_ms: u64) -> Spawned;
}

/// It reaches the node, not GitHub, so it does not wait on the gate.
pub struct RemoteCommand;

#[async_trait]
impl RemoteSpawn for RemoteCommand {
    async fn run(&self, argv: &[String], cwd: &str, input: &str, cap_ms: u64) -> Spawned {
        run_piped(argv, cwd, Some(input), &[("GH_PROMPT_DISABLED", "1")], cap_ms).await
    }
}

/// Runs a batch: large enough and with a remote configured it leaves from there
/// in one invocation, and what the remote did not report on runs locally.
/// Returns whether it went remote and the answers in order.
pub async fn run_github_bulk(calls: &[Vec<String>], cwd: &str, local: &dyn Spawn, config: &GateConfig, remote: &dyn RemoteSpawn) -> (bool, Vec<Spawned>) {
    let mut results: Vec<Option<Spawned>> = vec![None; calls.len()];
    let prefix = config.bulk_remote.as_ref().filter(|_| calls.len() >= config.bulk_min);
    if let Some(prefix) = prefix {
        let cap_ms = calls.len() as u64 * (BULK_PER_CALL_MS + (1000.0 / config.rate).ceil() as u64);
        let mut argv = prefix.clone();
        argv.extend(["sh".to_string(), "-s".to_string()]);
        let r = remote.run(&argv, cwd, &bulk_script(calls, config.rate), cap_ms).await;
        for (i, code) in parse_bulk_output(&r.out, calls.len()).into_iter().enumerate() {
            results[i] = code.map(|code| Spawned {
                code,
                out: String::new(),
                err: if code == 0 {
                    String::new()
                } else {
                    format!("remote {} exited {code}: {}", head(&calls[i]), js::cut(js::trim(&r.err), 200))
                },
            });
        }
    }
    let missing = (0..calls.len()).filter(|i| results[*i].is_none()).map(|i| async move { (i, local.run(&calls[i], cwd, CALL_TIMEOUT_MS).await) });
    for (i, answer) in join_all(missing).await {
        results[i] = Some(answer);
    }
    (prefix.is_some(), results.into_iter().map(Option::unwrap_or_default).collect())
}

/// The first three words of a call, as the errors name it.
pub(super) fn head(argv: &[String]) -> String {
    argv[..argv.len().min(3)].join(" ")
}

/// Polls every future at once and returns the answers in order.
async fn join_all<T>(futures: impl Iterator<Item = impl std::future::Future<Output = T>>) -> Vec<T> {
    let mut running: Vec<_> = futures.map(|f| (Box::pin(f), None)).collect();
    std::future::poll_fn(|cx| {
        let mut open = false;
        for (future, answer) in &mut running {
            if answer.is_none() {
                match future.as_mut().poll(cx) {
                    std::task::Poll::Ready(value) => *answer = Some(value),
                    std::task::Poll::Pending => open = true,
                }
            }
        }
        if open {
            std::task::Poll::Pending
        } else {
            std::task::Poll::Ready(())
        }
    })
    .await;
    running.into_iter().filter_map(|(_, answer)| answer).collect()
}

/// `gh run cancel` for every id as one bulk operation, each answer with its argv.
pub async fn cancel_runs_in_bulk(repo: &str, run_ids: &[i64], cwd: &str, local: &dyn Spawn) -> Vec<(Vec<String>, Spawned)> {
    let calls: Vec<Vec<String>> = run_ids.iter().map(|id| argv(&["gh", "run", "cancel", &id.to_string(), "--repo", repo])).collect();
    let (_, results) = run_github_bulk(&calls, cwd, local, &GateConfig::of_process(), &RemoteCommand).await;
    calls.into_iter().zip(results).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The first caller to queue stops its runtime while the gate waits for the
    /// next turn: the calls after it are still let through.
    #[test]
    fn the_gate_outlives_the_runtime_that_queued_first() {
        let runtime = || tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().expect("runtime");
        let gate = RateGate::new(20.0, 1.0, None);
        let first = runtime();
        first.block_on(gate.acquire(Lane::High)).expect("the burst");
        let queued = gate.clone();
        first.spawn(async move { queued.acquire(Lane::High).await });
        while gate.queued() == 0 {
            std::thread::yield_now();
        }
        first.shutdown_background();

        let after = runtime().block_on(async { tokio::time::timeout(Duration::from_secs(5), gate.acquire(Lane::High)).await });
        assert_eq!(after, Ok(Ok(())));
    }
}
