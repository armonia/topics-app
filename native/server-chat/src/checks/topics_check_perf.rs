//! `server/services/topics-check-perf.ts`: the performance voices of the daily
//! check, read from the logs the app already writes. The parsers of
//! `scripts/lag-by-profile.ts`, `scripts/check-inp-shell.ts` (shell summaries)
//! and `shared/interaction-histogram.ts` that these voices use live here too.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use indexmap::IndexMap;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use super::util::{js_head, num, parse_date, round};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PerfFinding {
    /// Stable cause key: the card fingerprint is built on it.
    pub key: String,
    pub title: String,
    pub body: String,
}

pub struct PerfThresholds {
    pub lag_total_ms: f64,
    pub click_peak_ms: f64,
    pub click_p95_ms: f64,
    pub click_min_samples: f64,
    pub memory_growth_mb: f64,
    pub memory_growth_ratio: f64,
    pub overload_stalls: usize,
    pub lag_stalls: usize,
}

pub const PERF_THRESHOLDS: PerfThresholds = PerfThresholds {
    lag_total_ms: 10_000.0,
    click_peak_ms: 3000.0,
    click_p95_ms: 200.0,
    click_min_samples: 50.0,
    memory_growth_mb: 1000.0,
    memory_growth_ratio: 1.5,
    overload_stalls: 20,
    lag_stalls: 10,
};

#[derive(Debug, Clone, Default)]
pub struct PerfInput {
    pub server_log: String,
    pub memory_log: String,
    pub now: i64,
}

const DAY_MS: i64 = 24 * 3_600_000;

struct Patterns {
    lag_start: Regex,
    lag: Regex,
    profile: Regex,
    summary: Regex,
}

fn patterns() -> Option<&'static Patterns> {
    static PATTERNS: OnceLock<Option<Patterns>> = OnceLock::new();
    PATTERNS
        .get_or_init(|| {
            Some(Patterns {
                lag_start: Regex::new(r"\d{4}-\d{2}-\d{2}T\S+ \[LAG").ok()?,
                lag: Regex::new(r"^(\S+) \[LAG\] loop stopped ([0-9]+)ms(?-u:\b).*?(?-u:\b)load1=([0-9.]+)(?:.*?(?-u:\b)cpu=(\+?[0-9]+ms|\?))?").ok()?,
                profile: Regex::new(r"^(\S+) \[LAG-PROFILE\] .*?\| under: (.*)$").ok()?,
                summary: Regex::new(r"^\[client-trace\] (\S+) (\S+) pane-attach inp-summary (.*)$").ok()?,
            })
        })
        .as_ref()
}

#[derive(Debug, Clone)]
struct LagEntry {
    at: String,
    lag_ms: f64,
    load1: f64,
    cpu_ms: Option<f64>,
    under: Option<IndexMap<String, f64>>,
}

fn parse_under(text: &str) -> IndexMap<String, f64> {
    let mut out = IndexMap::new();
    for part in text.split(',') {
        let part = part.trim();
        let Some(head) = part.strip_suffix('%') else { continue };
        let digits = head.len() - head.trim_end_matches(|c: char| c.is_ascii_digit()).len();
        let (label, pct) = head.split_at(head.len() - digits);
        if digits == 0 || !label.ends_with(char::is_whitespace) || label.trim_end().is_empty() {
            continue;
        }
        out.insert(label.trim_end().to_string(), pct.parse().unwrap_or(0.0));
    }
    out
}

fn parse_lag_log(text: &str) -> Vec<LagEntry> {
    let Some(p) = patterns() else { return Vec::new() };
    let mut entries: Vec<LagEntry> = Vec::new();
    for raw in text.split('\n') {
        // Tolerate a prefix (launchd, a tee'd stream): start at the timestamp.
        let line = p.lag_start.find(raw).map_or(raw, |m| &raw[m.start()..]);
        if let Some(m) = p.lag.captures(line) {
            let number = |i: usize| m.get(i).and_then(|g| g.as_str().parse::<f64>().ok()).unwrap_or(f64::NAN);
            let cpu_ms = m.get(4).map(|g| g.as_str()).filter(|c| *c != "?").and_then(|c| c.trim_start_matches('+').trim_end_matches("ms").parse().ok());
            entries.push(LagEntry { at: m[1].to_string(), lag_ms: number(2), load1: number(3), cpu_ms, under: None });
            continue;
        }
        if let Some(m) = p.profile.captures(line) {
            if let Some(last) = entries.last_mut().filter(|l| l.at == m[1] && l.under.is_none()) {
                last.under = Some(parse_under(&m[2]));
            }
        }
    }
    entries
}

/// Name, frame substrings, rank (2 specific, 1 router, 0 generic).
const PROFILE_RULES: [(&str, &[&str], u8); 12] = [
    ("dispatcher", &["notifyMemoryQueue", "task-dispatcher-queue.ts", "task-dispatcher-tick.ts", "dispatch-memory-queue.ts"], 2),
    ("route: icon allowlist", &["iconAllowedDirs", "routes/projects.ts"], 2),
    ("route: topics PATCH", &["topics-update.ts"], 2),
    ("keep-awake/vacuum", &["whatIsStillWorking", "quiescence.ts", "db-incremental-vacuum.ts", "parked-asks.ts", "timers-shutdown.ts"], 2),
    ("rowsToTasks", &["shared-task-mapping.ts"], 2),
    ("worktree-gc planRoot", &["worktree-gc-root-pass.ts"], 2),
    ("schedule engine", &["schedule/engine.ts"], 2),
    ("machines-overview", &["machines-overview.ts"], 2),
    ("system-health", &["system-health.ts"], 2),
    ("restart rehydrate", &["reattach.ts"], 2),
    ("route: topics (loadTopics)", &["topicsRouter", "routes/topics.ts", "loadTopics"], 1),
    ("route: other", &["dispatchRouteTable", "route-table.ts"], 0),
];

fn classify(under: Option<&IndexMap<String, f64>>) -> &'static str {
    let Some(under) = under else { return "(no profile)" };
    let mut best: Option<(&str, f64, u8)> = None;
    for (name, markers, rank) in PROFILE_RULES {
        let pct = under.iter().filter(|(label, _)| markers.iter().any(|m| label.contains(m))).fold(0.0f64, |a, (_, s)| a.max(*s));
        if pct == 0.0 {
            continue;
        }
        if best.is_none_or(|(_, bp, br)| rank > br || (rank == br && pct > bp)) {
            best = Some((name, pct, rank));
        }
    }
    best.map_or("(other)", |b| b.0)
}

fn is_sleep(e: &LagEntry) -> bool {
    e.lag_ms >= 10_000.0 && e.cpu_ms.is_some_and(|c| c < e.lag_ms * 0.02)
}

struct Profile {
    name: &'static str,
    count: usize,
    total_ms: f64,
    max_ms: f64,
}

/// The stalls above 1 s of the entries from `since` at a load below `max_load`, by profile.
fn summarize<'a>(entries: impl Iterator<Item = &'a LagEntry>, since: Option<i64>, max_load: f64) -> Vec<Profile> {
    let mut sums: IndexMap<&'static str, Profile> = IndexMap::new();
    for e in entries {
        // An unreadable time is `NaN` in JavaScript: no comparison drops it.
        if since.zip(parse_date(&e.at)).is_some_and(|(s, t)| t < s) || e.lag_ms <= 1000.0 || is_sleep(e) || e.load1 >= max_load {
            continue;
        }
        let name = classify(e.under.as_ref());
        let s = sums.entry(name).or_insert(Profile { name, count: 0, total_ms: 0.0, max_ms: 0.0 });
        s.count += 1;
        s.total_ms += e.lag_ms;
        s.max_ms = s.max_ms.max(e.lag_ms);
    }
    let mut out: Vec<Profile> = sums.into_values().collect();
    out.sort_by(|a, b| b.total_ms.total_cmp(&a.total_ms));
    out
}

/// `route: topics (loadTopics)` -> `loadTopics`; otherwise the name as a short slug.
pub fn profile_key(profile: &str) -> String {
    let trimmed = profile.trim_end();
    let paren = trimmed.strip_suffix(')').and_then(|head| head.rfind('(').map(|i| &head[i + 1..])).filter(|inner| !inner.is_empty() && !inner.contains(')'));
    let raw = paren.unwrap_or(profile);
    let slug: String = raw.split(|c: char| !c.is_ascii_alphanumeric()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join("-");
    if slug.is_empty() {
        "other".into()
    } else {
        slug
    }
}

fn finding(key: &str, title: impl Into<String>, body: String) -> PerfFinding {
    PerfFinding { key: key.to_string(), title: title.into(), body }
}

// The card titles and bodies below are board text, in the language of the app.
pub fn lag_findings(log: &str, now: i64, t: &PerfThresholds) -> Vec<PerfFinding> {
    let entries = parse_lag_log(log);
    let by_profile = summarize(entries.iter(), Some(now - DAY_MS), 24.0);
    let found: Vec<PerfFinding> = by_profile
        .iter()
        .filter(|p| p.total_ms >= t.lag_total_ms && !p.name.starts_with('('))
        .map(|p| {
            finding(
                &format!("lag:{}", profile_key(p.name)),
                format!("Il server si blocca: {}", p.name), // allow-italian
                format!("Nelle ultime 24 ore {} blocchi del loop sopra 1 s (load1 sotto 24), {} s in totale, il più lungo {} ms, nel profilo «{}». Fonte: [LAG] e [LAG-PROFILE] del log del server (scripts/lag-by-profile.ts).", p.count, num(round(p.total_ms / 1000.0)), num(p.max_ms), p.name), // allow-italian
            )
        })
        .collect();
    let named = by_profile.iter().any(|p| !p.name.starts_with('('));
    let real: usize = by_profile.iter().map(|p| p.count).sum();
    if !found.is_empty() || !named || real < t.lag_stalls {
        return found;
    }
    let worst = by_profile.iter().take(5).map(|p| format!("{} {} (max {} ms)", p.name, p.count, num(p.max_ms))).collect::<Vec<_>>().join(", ");
    vec![finding(
        "lag:stalls",
        "Il server si blocca spesso", // allow-italian
        format!("Nelle ultime 24 ore {real} blocchi del loop sopra 1 s (load1 sotto 24), sparsi fra più profili: {worst}. Fonte: [LAG] e [LAG-PROFILE] del log del server; le query lente sono nelle righe [DB-SLOW]."), // allow-italian
    )]
}

pub fn overload_findings(log: &str, now: i64, t: &PerfThresholds) -> Vec<PerfFinding> {
    let since = now - DAY_MS;
    let entries = parse_lag_log(log);
    let over: Vec<&LagEntry> = entries.iter().filter(|e| parse_date(&e.at).is_some_and(|at| at >= since) && e.lag_ms > 1000.0 && e.load1 >= 24.0 && !is_sleep(e)).collect();
    if over.len() < t.overload_stalls {
        return Vec::new();
    }
    let Some(peak) = over.iter().copied().reduce(|a, e| if e.load1 > a.load1 { e } else { a }) else { return Vec::new() };
    let culprit = summarize(over.iter().copied(), None, f64::INFINITY).into_iter().find(|p| !p.name.starts_with('('));
    let who = match culprit {
        Some(c) => format!("Profilo più presente nei blocchi: «{}» ({}).", c.name, c.count), // allow-italian
        None => "Nessun profilo del server spiega i blocchi: il carico viene da fuori, guarda processi, job e build in quella finestra.".into(), // allow-italian
    };
    vec![finding(
        "load:overload",
        "Il Mac è sovraccarico", // allow-italian
        format!("Nelle ultime 24 ore {} blocchi del loop sopra 1 s sono avvenuti con load1 sopra 24 (picco {} alle {}), esclusi dal controllo dei blocchi. {who} Fonte: [LAG] del log del server.", over.len(), num(peak.load1), peak.at), // allow-italian
    )]
}

pub const SLOW_INTERACTION_MS: f64 = 16.0;
pub const INTERACTION_BUCKET_EDGES: [f64; 14] = [16.0, 24.0, 32.0, 40.0, 48.0, 64.0, 80.0, 96.0, 128.0, 160.0, 200.0, 256.0, 320.0, 512.0];

fn interaction_percentile(histogram: &[f64], total: f64, fraction: f64) -> Option<f64> {
    if total.is_nan() || total <= 0.0 {
        return None;
    }
    let above = ((total * round((1.0 - fraction) * 1000.0)) / 1000.0).ceil();
    if above <= 0.0 {
        return Some(0.0);
    }
    let mut counted = 0.0;
    for i in (0..INTERACTION_BUCKET_EDGES.len()).rev() {
        counted += histogram.get(i).copied().unwrap_or(0.0);
        if counted >= above {
            return Some(INTERACTION_BUCKET_EDGES.get(i + 1).copied().unwrap_or(INTERACTION_BUCKET_EDGES[i]));
        }
    }
    Some(SLOW_INTERACTION_MS)
}

pub fn click_findings(log: &str, now: i64, t: &PerfThresholds) -> Vec<PerfFinding> {
    let Some(p) = patterns() else { return Vec::new() };
    // The reports are cumulative: only the last line of each (client, page load) counts.
    let mut latest: IndexMap<String, (f64, f64, f64, Vec<f64>)> = IndexMap::new();
    for line in log.split('\n') {
        let Some(m) = p.summary.captures(line) else { continue };
        if !parse_date(&m[1]).is_some_and(|at| at >= now - DAY_MS) {
            continue;
        }
        let Ok(fields) = serde_json::from_str::<Value>(&m[3]) else { continue };
        let number = |k: &str| fields.get(k).and_then(Value::as_f64);
        let (Some("tauri"), Some(page), Some(n), Some(s), Some(w)) =
            (fields.get("shell").and_then(Value::as_str), fields.get("pl").and_then(Value::as_str), number("n"), number("s"), number("w"))
        else {
            continue;
        };
        let Some(histogram) = fields
            .get("h")
            .and_then(Value::as_array)
            .filter(|h| h.len() == INTERACTION_BUCKET_EDGES.len())
            .and_then(|h| h.iter().map(Value::as_f64).collect::<Option<Vec<f64>>>())
        else {
            continue;
        };
        latest.insert(format!("{} {page}", &m[2]), (n, s, w, histogram));
    }
    let (mut total, mut slow, mut worst) = (0.0, 0.0, 0.0f64);
    let mut sum = [0.0; 14];
    for (n, s, w, histogram) in latest.values() {
        total += n;
        slow += s;
        worst = worst.max(*w);
        for (slot, v) in sum.iter_mut().zip(histogram) {
            *slot += v;
        }
    }
    if total < t.click_min_samples {
        return Vec::new();
    }
    let p95 = interaction_percentile(&sum, total, 0.95);
    if !(worst >= t.click_peak_ms || p95.is_some_and(|v| v >= t.click_p95_ms)) {
        return Vec::new();
    }
    vec![finding(
        "clicks:shell",
        "I clic nell'app sono lenti", // allow-italian
        format!("Nelle ultime 24 ore, su {} gesti dell'app: p95 {} ms, picco {} ms, {} lenti. Fonte: righe inp-summary della shell (scripts/check-inp-shell.ts --source=shell).", num(total), p95.map_or("?".into(), num), num(worst), num(slow)), // allow-italian
    )]
}

pub fn memory_findings(log: &str, now: i64, t: &PerfThresholds) -> Vec<PerfFinding> {
    let mut readings: Vec<(i64, f64)> = log
        .split('\n')
        .filter_map(|line| {
            let o: Value = serde_json::from_str(line).ok()?;
            let at = o.get("at").and_then(Value::as_str).and_then(parse_date)?;
            let total = o.get("totalMB").and_then(Value::as_f64)?;
            (at >= now - DAY_MS).then_some((at, total))
        })
        .collect();
    if readings.len() < 2 {
        return Vec::new();
    }
    readings.sort_by_key(|r| r.0);
    let (Some(first), Some(last)) = (readings.first().map(|r| r.1), readings.last().map(|r| r.1)) else { return Vec::new() };
    if last - first < t.memory_growth_mb || last < first * t.memory_growth_ratio {
        return Vec::new();
    }
    vec![finding(
        "memory:footprint",
        "I consumi di Topics crescono", // allow-italian
        format!("In 24 ore il peso complessivo è passato da {} MB a {} MB ({} letture). Fonte: memory-footprint.jsonl.", num(first), num(last), readings.len()), // allow-italian
    )]
}

pub fn load_findings(log: &str, now: i64) -> Vec<PerfFinding> {
    let since = now - DAY_MS;
    let lines: Vec<&str> = log.split('\n').filter(|l| l.contains("[LOAD-TOP]") && parse_date(js_head(l, 24)).is_some_and(|at| at >= since)).collect();
    if lines.is_empty() {
        return Vec::new();
    }
    let shown = lines[lines.len().saturating_sub(20)..].join("\n");
    vec![finding(
        "load:overload",
        "Il Mac è sovraccarico", // allow-italian
        format!("Nelle ultime 24 ore {} fotografie dei processi con load1 sopra 24 (gruppi: comando x quanti : CPU : chi li ha avviati). Fonte: [LOAD-TOP] del log del server.\n\n{shown}", lines.len()), // allow-italian
    )]
}

pub fn perf_findings(input: &PerfInput, t: &PerfThresholds) -> Vec<PerfFinding> {
    let mut out = load_findings(&input.server_log, input.now);
    if out.is_empty() {
        out = overload_findings(&input.server_log, input.now, t);
    }
    out.extend(lag_findings(&input.server_log, input.now, t));
    out.extend(click_findings(&input.server_log, input.now, t));
    out.extend(memory_findings(&input.memory_log, input.now, t));
    out
}

const CHUNK: u64 = 4 * 1024 * 1024;
const MAX_TAIL_BYTES: u64 = 256 * 1024 * 1024;

fn wanted(line: &str) -> bool {
    line.contains("[LAG]") || line.contains("[LAG-PROFILE]") || line.contains("[LOAD-TOP]") || line.contains("inp-summary")
}

fn first_stamp(text: &str) -> Option<i64> {
    static ISO: OnceLock<Option<Regex>> = OnceLock::new();
    let found = ISO.get_or_init(|| Regex::new(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}").ok()).as_ref()?.find(text)?;
    parse_date(&format!("{}Z", found.as_str()))
}

/// The wanted lines of the last `window_ms` of a log, read from the end in
/// chunks. Blocking: call it off the async threads.
pub fn read_log_tail(path: &Path, now: i64, window_ms: i64) -> String {
    let Ok(mut file) = File::open(path) else { return String::new() };
    let Ok(size) = file.metadata().map(|m| m.len()) else { return String::new() };
    let mut out: Vec<String> = Vec::new();
    let mut end = size;
    let mut carry: Vec<u8> = Vec::new();
    let floor = size.saturating_sub(MAX_TAIL_BYTES);
    while end > floor {
        let start = floor.max(end.saturating_sub(CHUNK));
        let mut bytes = vec![0; (end - start) as usize];
        if file.seek(SeekFrom::Start(start)).and_then(|_| file.read_exact(&mut bytes)).is_err() {
            break;
        }
        bytes.extend_from_slice(&carry);
        let newline = if start > floor { bytes.iter().position(|b| *b == b'\n') } else { None };
        let body = match newline {
            Some(i) => {
                carry = bytes[..i].to_vec();
                &bytes[i + 1..]
            }
            None => {
                carry = Vec::new();
                &bytes[..]
            }
        };
        let text = String::from_utf8_lossy(body);
        out.extend(text.split('\n').rev().filter(|l| wanted(l)).map(str::to_string));
        if first_stamp(&text).is_some_and(|at| at < now - window_ms - 3_600_000) {
            break;
        }
        end = start;
    }
    let carry = String::from_utf8_lossy(&carry);
    if !carry.is_empty() && wanted(&carry) {
        out.push(carry.into_owned());
    }
    out.reverse();
    out.join("\n")
}

/// Where this process writes its stdout and stderr, when they are regular files.
pub fn own_log_paths() -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = Vec::new();
    for fd in [1, 2] {
        if let Ok(target) = std::fs::read_link(format!("/proc/self/fd/{fd}")) {
            if !found.contains(&target) {
                found.push(target);
            }
        }
    }
    if found.is_empty() {
        let pid = std::process::id().to_string();
        if let Ok(output) = std::process::Command::new("lsof").args(["-a", "-p", &pid, "-d", "1,2", "-Fn"]).stderr(std::process::Stdio::null()).output() {
            for line in String::from_utf8_lossy(&output.stdout).lines().filter(|l| l.starts_with("n/")) {
                let path = PathBuf::from(&line[1..]);
                if !found.contains(&path) {
                    found.push(path);
                }
            }
        }
    }
    found.retain(|f| f.is_file());
    found
}

/// The server logs the settings name (empty = this process's own) and the footprint file.
pub fn read_perf_input(home: &Path, logs: &[String], now: i64) -> PerfInput {
    let files = if logs.is_empty() { own_log_paths() } else { logs.iter().map(PathBuf::from).collect() };
    let server_log = files.iter().map(|f| read_log_tail(f, now, DAY_MS)).collect::<Vec<_>>().join("\n");
    let footprint = home.join("logs").join("memory-footprint.jsonl");
    let small = std::fs::metadata(&footprint).is_ok_and(|m| m.len() < 8 * 1024 * 1024);
    let memory_log = if small { std::fs::read(&footprint).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default() } else { String::new() };
    PerfInput { server_log, memory_log, now }
}

/// One GET of the GitHub REST API: the path in, the body out.
pub type GhRun<'a> = dyn Fn(&str) -> Result<String, String> + 'a;

fn valid_repo(repo: &str) -> bool {
    let part = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c));
    repo.split_once('/').is_some_and(|(o, n)| part(o) && part(n))
}

/// The speed checks of the last CI run on main that said they did not measure.
pub fn ci_abstentions(repo: &str, gh: &GhRun) -> Vec<PerfFinding> {
    if !valid_repo(repo) {
        return Vec::new();
    }
    let read = || -> Option<Vec<PerfFinding>> {
        let get = |path: String| serde_json::from_str::<Value>(&gh(&path).ok()?).ok();
        let runs = get(format!("repos/{repo}/actions/runs?branch=main&event=push&status=completed&per_page=1"))?;
        let sha = runs.pointer("/workflow_runs/0/head_sha").and_then(Value::as_str).filter(|s| !s.is_empty())?.to_string();
        let checks = get(format!("repos/{repo}/commits/{sha}/check-runs?per_page=100"))?;
        let mut titles: Vec<String> = Vec::new();
        for check in checks.get("check_runs").and_then(Value::as_array).into_iter().flatten() {
            if !check.pointer("/output/annotations_count").and_then(Value::as_f64).is_some_and(|n| n != 0.0) {
                continue;
            }
            let id = num(check.get("id").and_then(Value::as_f64)?);
            let annotations = get(format!("repos/{repo}/check-runs/{id}/annotations"))?;
            for a in annotations.as_array()? {
                let Some(title) = a.get("title").and_then(Value::as_str) else { continue };
                let lower = title.to_lowercase();
                let abstained = lower.contains("non misurato") || lower.contains("non eseguito"); // allow-italian: the CI's wording
                if a.get("annotation_level").and_then(Value::as_str) == Some("warning") && abstained && !titles.iter().any(|t| t == title) {
                    titles.push(title.to_string());
                }
            }
        }
        if titles.is_empty() {
            return Some(Vec::new());
        }
        Some(vec![finding(
            "ci:speed-abstained",
            "I controlli di velocità della CI non hanno misurato", // allow-italian
            format!("L'ultimo giro sul ramo principale ({}) ha dichiarato: {}. Un verde così non dice niente sulla velocità.", js_head(&sha, 10), titles.join("; ")), // allow-italian
        )])
    };
    read().unwrap_or_default()
}
