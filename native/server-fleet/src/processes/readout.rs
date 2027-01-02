//! `lib/machine-readout.ts`: who weighs on this machine, process by process,
//! and what its sleep keeper says on its screen file.
//!
//! Memory is `rss` from `ps` and the working set on Windows (`memMetric` says
//! which). CPU is in % of one core. On Windows it is the difference between two
//! readings of the processor seconds, so the first one has none: a null, never 0.

use std::collections::HashMap;
use std::process::Command;

use serde_json::{json, Map, Value};

use crate::commands::process::parse_iso_ms;
use crate::processes::warm_lister::WarmLister;

const TOP: usize = 12;
/// A reading younger than this is served again.
pub const READOUT_TTL_MS: i64 = 20_000;
pub const WINDOWS_PS_END: &str = "__TOPICS_PROCS_END__";
/// Where work sent from the Mac lives on the PC (`SENT_WORK_PATH`).
const SENT_WORK_PATH: &str = r"[A-Za-z]:[\\/]offload[\\/]";

/// The PowerShell loop behind the Windows list: one listing per line of stdin.
/// A process of a job sent from the Mac is flagged `1` in the last field.
pub fn windows_ps_loop() -> String {
    [
        &format!("$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $sent=@{{}}; $snap=@{{}}; $root='(?i){SENT_WORK_PATH}';"),
        "function Test-SentWork($id) { for ($i=0; $i -lt 8 -and $id; $i++) { if ($i -gt 0 -and $sent.ContainsKey($id)) { return $sent[$id] }; $w=$snap[$id]; if (-not $w) { return 0 }; if ($w.CommandLine -match $root) { return 1 }; $id=[int]$w.ParentProcessId }; return 0 };",
        "while ($null -ne [Console]::In.ReadLine()) {",
        "$all=@(Get-Process); $live=@{}; $fresh=@();",
        "foreach ($p in $all) { $live[$p.Id]=1; if (-not $sent.ContainsKey($p.Id)) { $fresh+=$p } };",
        "if ($fresh.Count -gt 0) { $snap=@{}; foreach ($w in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine) { $snap[[int]$w.ProcessId]=$w }; foreach ($p in $fresh) { $sent[$p.Id]=Test-SentWork $p.Id } };",
        "foreach ($k in @($sent.Keys)) { if (-not $live.ContainsKey($k)) { $sent.Remove($k) } };",
        "$all | ForEach-Object { '{0}|{1}|{2}|{3}|{4}' -f $_.ProcessName,$_.Id,$_.CPU,$_.WorkingSet64,$sent[$_.Id] };",
        &format!("'{WINDOWS_PS_END}'; [Console]::Out.Flush() }}"),
    ]
    .join(" ")
}

/// One process as the OS listed it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RawProc {
    pub pid: u64,
    pub name: String,
    pub mem_mb: f64,
    pub cpu_pct: Option<f64>,
    pub cpu_seconds: Option<f64>,
    /// Work sent from the Mac: kept apart from a same-named service.
    pub job: bool,
}

/// `C:\x\Code.exe` and `/usr/bin/node` are `Code` and `node`.
pub fn program_name(raw: &str) -> String {
    let base = raw.trim().rsplit(['\\', '/']).next().unwrap_or(raw);
    let cut = base.len().checked_sub(4).filter(|at| base.is_char_boundary(*at) && base[*at..].eq_ignore_ascii_case(".exe")).map_or(base, |at| &base[..at]);
    if cut.is_empty() { raw.to_string() } else { cut.to_string() }
}

fn digits(text: &str) -> Option<u64> {
    (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())).then(|| text.parse().ok()).flatten()
}

/// `ps -axo pid=,rss=,%cpu=,comm=`; `comm` may hold spaces.
pub fn parse_ps_lines(text: &str) -> Vec<RawProc> {
    text.split('\n')
        .filter_map(|line| {
            let mut rest = line.trim();
            let mut field = || {
                let at = rest.find(char::is_whitespace)?;
                let (head, tail) = rest.split_at(at);
                rest = tail.trim_start();
                Some(head)
            };
            let (pid, rss, cpu) = (digits(field()?)?, digits(field()?)?, field()?);
            if rest.is_empty() || !cpu.chars().all(|c| c.is_ascii_digit() || c == '.' || c == ',') {
                return None;
            }
            let cpu_pct = cpu.replacen(',', ".", 1).parse().ok();
            Some(RawProc { pid, name: program_name(rest), mem_mb: rss as f64 / 1024.0, cpu_pct, ..Default::default() })
        })
        .collect()
}

/// `Name|Id|CPU|WorkingSet64[|job]`.
pub fn parse_win_proc_lines(text: &str) -> Vec<RawProc> {
    text.lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split('|').collect();
            if !(4..=5).contains(&parts.len()) || parts[0].trim().is_empty() {
                return None;
            }
            // A process the reader may not open has an empty CPU: not measured.
            let cpu = parts[2].trim();
            Some(RawProc {
                pid: parts[1].trim().parse().ok()?,
                name: program_name(parts[0]),
                mem_mb: parts[3].trim().parse::<f64>().ok()? / (1024.0 * 1024.0),
                cpu_pct: None,
                cpu_seconds: (!cpu.is_empty()).then(|| cpu.replacen(',', ".", 1).parse::<f64>().ok().filter(|v| v.is_finite())).flatten(),
                job: parts.get(4).is_some_and(|j| j.trim() == "1"),
            })
        })
        .collect()
}

/// The CPU between two readings; a pid seen first, or reused, has no figure.
pub fn win_cpu_between(previous: &HashMap<u64, f64>, current: &mut [RawProc], seconds: f64) {
    if seconds <= 0.0 {
        return;
    }
    for p in current {
        if let (Some(now), Some(before)) = (p.cpu_seconds, previous.get(&p.pid)) {
            if now >= *before {
                p.cpu_pct = Some((now - before) / seconds * 100.0);
            }
        }
    }
}

fn round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// The processes by program, heaviest memory first: the top rows and the rest.
pub fn group_procs(procs: &[RawProc]) -> (Vec<Value>, Value) {
    struct Group {
        name: String,
        count: u64,
        mem_mb: f64,
        cpu_pct: Option<f64>,
        job: bool,
    }
    let mut groups: Vec<Group> = Vec::new();
    let mut index: HashMap<(String, bool), usize> = HashMap::new();
    for p in procs {
        let at = *index.entry((p.name.to_lowercase(), p.job)).or_insert_with(|| {
            groups.push(Group { name: p.name.clone(), count: 0, mem_mb: 0.0, cpu_pct: None, job: p.job });
            groups.len() - 1
        });
        let group = &mut groups[at];
        group.count += 1;
        group.mem_mb += p.mem_mb;
        if let Some(cpu) = p.cpu_pct {
            group.cpu_pct = Some(group.cpu_pct.unwrap_or(0.0) + cpu);
        }
    }
    groups.sort_by(|a, b| b.mem_mb.total_cmp(&a.mem_mb));
    let rest = groups.split_off(groups.len().min(TOP));
    let shown = groups
        .into_iter()
        .map(|g| {
            let mut out = json!({ "name": g.name, "count": g.count, "memMB": round(g.mem_mb), "cpuPct": g.cpu_pct.map(|c| round(c * 10.0) / 10.0) });
            if g.job {
                out["job"] = true.into();
            }
            out
        })
        .collect();
    let rest = json!({ "count": rest.iter().map(|g| g.count).sum::<u64>(), "memMB": round(rest.iter().map(|g| g.mem_mb).sum()) });
    (shown, rest)
}

fn number(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite())
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

/// A time of the keeper: epoch milliseconds (or seconds), or an ISO string.
fn time(v: &Value) -> Option<f64> {
    if let Some(n) = number(v) {
        return (n > 0.0).then(|| if n < 1e11 { n * 1000.0 } else { n });
    }
    parse_iso_ms(&text(v)?).map(|ms| ms as f64)
}

/// The screen file: one global assignment of a PowerShell `ConvertTo-Json`.
/// What does not parse is `None`, never a made-up countdown.
pub fn parse_screen_file(file: &str) -> Option<Value> {
    let mut body = file.trim_start_matches('\u{feff}').trim();
    if let Some(rest) = body.strip_prefix("window.STATO") {
        if let Some(rest) = rest.trim_start().strip_prefix('=') {
            body = rest.trim_start();
        }
    }
    let body = body.strip_suffix(';').unwrap_or(body);
    let raw: Map<String, Value> = serde_json::from_str(body.trim()).ok()?;
    let field = |key: &str| raw.get(key).cloned().unwrap_or(Value::Null);
    let list = |key: &str| field(key).as_array().map(|a| a.iter().filter(|v| v.is_object()).cloned().collect::<Vec<_>>()).unwrap_or_default();
    let jobs: Vec<Value> = list("lavori")
        .iter()
        .map(|j| {
            json!({
                "project": text(&j["progetto"]),
                "repo": text(&j["repo"]),
                "what": text(&j["cosa"]).or_else(|| text(&j["comando"])).unwrap_or_default(),
                "who": text(&j["chi"]).or_else(|| text(&j["per"])),
                "since": time(&j["inizio"]).or_else(|| time(&j["dal"])).or_else(|| time(&j["da"])),
            })
        })
        .filter(|j| j["what"] != "" || !j["project"].is_null())
        .collect();
    let outcomes: Vec<Value> = list("esiti")
        .iter()
        .take(8)
        .map(|e| {
            let said = text(&e["esito"]).map(|s| s.to_lowercase());
            let ok = match said.as_deref() {
                Some("ok" | "riuscito") => Some(true), // allow-italian: the keeper's wire values
                Some("fallito" | "errore") => Some(false), // allow-italian: the keeper's wire values
                _ => None,
            };
            json!({
                "project": text(&e["progetto"]),
                "what": text(&e["cosa"]).unwrap_or_default(),
                "ok": ok,
                "interrupted": said.as_deref() == Some("interrotto"), // allow-italian: the keeper's wire value
                "seconds": number(&e["secondi"]),
                "endedAt": time(&e["fine"]),
            })
        })
        .collect();
    let reasons: Vec<String> = field("motivi").as_array().map(|a| a.iter().filter_map(text).collect()).unwrap_or_default();
    Some(json!({
        "at": time(&field("ora")),
        "thresholdMin": number(&field("sogliaMinuti")),
        "sleepsAt": time(&field("sospendeAlle")),
        "reasons": reasons,
        "jobs": jobs,
        "outcomes": outcomes,
    }))
}

/// The folder a sleep keeper writes to, from `TOPICS_MACHINE_READOUT_DIR`.
pub fn machine_readout_dir() -> Option<std::path::PathBuf> {
    std::env::var("TOPICS_MACHINE_READOUT_DIR").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).map(Into::into)
}

fn windows_argv() -> Vec<String> {
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", &windows_ps_loop()].map(String::from).to_vec()
}

/// The OS's listing. On Windows one PowerShell is kept warm between readings.
fn list_processes() -> String {
    if !cfg!(windows) {
        let mut ps = Command::new("ps");
        ps.args(["-axo", "pid=,rss=,%cpu=,comm="]);
        return crate::commands::persist::output_within(ps, std::time::Duration::from_secs(30)).unwrap_or_default();
    }
    static WARM: std::sync::OnceLock<WarmLister> = std::sync::OnceLock::new();
    WARM.get_or_init(|| WarmLister::new(windows_argv(), WINDOWS_PS_END)).read().unwrap_or_default()
}

/// The reader of this machine, with its cache.
#[derive(Default)]
pub struct LocalReadout {
    cached: Option<(i64, Value)>,
    previous_cpu: Option<(i64, HashMap<u64, f64>)>,
}

impl LocalReadout {
    /// Blocks while it lists. Callers sharing one reader share a reading.
    pub fn read(&mut self, now_ms: i64, platform: &str, cores: usize, mem_total_mb: Option<f64>) -> Value {
        if let Some((at, value)) = &self.cached {
            if now_ms - at < READOUT_TTL_MS {
                return value.clone();
            }
        }
        self.reading(&list_processes(), now_ms, platform, cores, mem_total_mb)
    }

    fn reading(&mut self, listed: &str, now_ms: i64, platform: &str, cores: usize, mem_total_mb: Option<f64>) -> Value {
        let windows = platform == "win32";
        let mut procs = if windows { parse_win_proc_lines(listed) } else { parse_ps_lines(listed) };
        if windows {
            let by_pid: HashMap<u64, f64> = procs.iter().filter_map(|p| Some((p.pid, p.cpu_seconds?))).collect();
            if let Some((at, previous)) = &self.previous_cpu {
                win_cpu_between(previous, &mut procs, (now_ms - at) as f64 / 1000.0);
            }
            if !by_pid.is_empty() {
                self.previous_cpu = Some((now_ms, by_pid));
            }
        }
        // A broken `ps` does not hide the countdown.
        let screen = machine_readout_dir().and_then(|d| std::fs::read_to_string(d.join("schermo").join("stato.js")).ok()).and_then(|t| parse_screen_file(&t));
        // A listing that did not come is not a machine without programs: the last one stays, with
        // the time it was read at, and the next call asks again.
        if let (true, Some((_, last))) = (procs.is_empty(), &mut self.cached) {
            last["screen"] = json!(screen);
            return last.clone();
        }
        let (groups, rest) = group_procs(&procs);
        let value = json!({
            "at": now_ms,
            "platform": platform,
            "cores": cores,
            "memTotalMB": mem_total_mb,
            "memMetric": if windows { "working-set" } else { "rss" },
            "procs": groups,
            "rest": rest,
            "total": procs.len(),
            "screen": screen,
        });
        self.cached = Some((now_ms, value.clone()));
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A PowerShell costs up to a second and a half of CPU to start, and the load screen reads
    /// every 20 seconds: the one that answered a reading answers the next. However busy the
    /// machine of the tests is, its answers are waited for.
    ///
    /// @covers HUBBR-21
    #[cfg(windows)]
    #[test]
    fn two_readings_on_windows_come_from_the_same_powershell() {
        let long = std::time::Duration::from_secs(240);
        let lister = WarmLister::with_times(windows_argv(), WINDOWS_PS_END, long, long, long);
        let lists = |pid: u32| parse_win_proc_lines(&lister.read().expect("an answer")).iter().any(|p| p.pid == u64::from(pid));
        let began = std::time::Instant::now();
        assert!(lists(std::process::id()), "this very process is in it");
        println!("first answer after {:?}", began.elapsed());
        let kept = lister.pid().expect("the one that answered is alive");
        assert!(lists(kept), "the shell that answers lists itself");
        assert_eq!(lister.pid(), Some(kept));
    }

    /// Where a PowerShell kept alive does not answer, one that ends after the request does: the
    /// list is the machine's, not an empty one.
    ///
    /// @covers HUBBR-21
    #[cfg(windows)]
    #[test]
    fn a_reading_the_warm_powershell_does_not_answer_still_lists_the_machine() {
        let (none, long) = (std::time::Duration::ZERO, std::time::Duration::from_secs(240));
        let mut lister = WarmLister::with_times(windows_argv(), WINDOWS_PS_END, long, none, none);
        lister.alone = long;
        let began = std::time::Instant::now();
        let listed = parse_win_proc_lines(&lister.read().expect("an answer"));
        println!("a PowerShell of its own after {:?}", began.elapsed());
        assert!(listed.iter().any(|p| p.pid == u64::from(std::process::id())), "this very process is in it");
        assert_eq!(lister.pid(), None);
    }

    /// @covers HUBBR-21
    #[test]
    fn a_listing_that_did_not_come_keeps_the_last_one() {
        let mut readout = LocalReadout::default();
        let read = readout.reading("node|7|1,5|1048576|0\n", 1_000, "win32", 4, None);
        assert_eq!(read["total"], 1);
        assert_eq!(readout.reading("", 30_000, "win32", 4, None), read);
        assert_eq!(readout.reading("node|7|1,5|1048576|0\nnode|8|1|1048576|0\n", 60_000, "win32", 4, None)["total"], 2);
    }

    #[test]
    fn ps_lines_group_by_program_and_keep_a_job_apart() {
        let procs = parse_ps_lines(" 1 2048 1.5 /Applications/My App/Code.exe\n2 1024 0,5 code\njunk\n");
        assert_eq!(procs.len(), 2);
        let (groups, rest) = group_procs(&procs);
        assert_eq!(groups, [json!({ "name": "Code", "count": 2, "memMB": 3.0, "cpuPct": 2.0 })]);
        assert_eq!(rest, json!({ "count": 0, "memMB": 0.0 }));
        let windows = parse_win_proc_lines("node|7|1,5|1048576|1\nnode|8||1048576|0\n");
        assert_eq!(group_procs(&windows).0.len(), 2);
    }

    #[test]
    fn the_screen_file_is_an_assignment_and_garbage_is_nothing() {
        let file = "\u{feff}window.STATO = {\"sospendeAlle\": 1700000000, \"motivi\": [\" a \", 3], \"lavori\": [{}, {\"cosa\": \"build\"}]};";
        let screen = parse_screen_file(file).expect("parsed");
        assert_eq!(screen["sleepsAt"], json!(1_700_000_000_000.0));
        assert_eq!(screen["reasons"], json!(["a"]));
        assert_eq!(screen["jobs"].as_array().map(Vec::len), Some(1));
        assert_eq!(parse_screen_file("window.STATO = oops"), None);
    }
}
