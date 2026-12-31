//! `scripts/lib/usage/fleet-summary.ts`: the pure half of the fleet usage, turning a
//! `ps` snapshot and a set of roots into totals. No I/O, no state.

use std::collections::{HashMap, HashSet};

use regex::Regex;
use serde_json::{json, Map, Value};

use super::js::{num, round, trim};

/// A PTY session and the pid at the head of its tree.
#[derive(Debug, Clone, Default)]
pub struct FleetSessionRef {
    pub session_id: String,
    pub name: String,
    pub pid: i64,
    /// Processes of the session no longer under `pid`: left detached.
    pub extra_pids: Vec<i64>,
    pub topic_id: Option<String>,
    pub cwd: Option<String>,
    pub project_path: Option<String>,
    /// `"topic"` (declared) or `"cwd"` (inferred).
    pub project_source: Option<&'static str>,
}

#[derive(Debug, Clone)]
pub struct FleetScriptRef {
    pub pid: i64,
    /// Only the DESCENDANTS of this pid belong on the scripts axis.
    pub children_only: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PsRow {
    pub pid: i64,
    pub ppid: i64,
    pub rss_kb: f64,
    pub footprint_kb: Option<f64>,
    /// `ps pcpu`: the average over the whole life of the process.
    pub cpu: f64,
    pub cpu_seconds: f64,
    pub command: String,
}

impl PsRow {
    fn memory_kb(&self) -> f64 {
        self.footprint_kb.unwrap_or(self.rss_kb)
    }
}

fn pattern(cell: &'static std::sync::OnceLock<Regex>, source: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(source).expect("fixed pattern"))
}

/// `[[dd-]hh:]mm:ss[.cc]` to seconds; anything else is 0.
pub fn parse_cpu_time_seconds(v: &str) -> f64 {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = pattern(&RE, r"^(?:([0-9]+)-)?(?:([0-9]+):)?([0-9]+):([0-9]+(?:\.[0-9]+)?)$");
    let Some(m) = re.captures(trim(v)) else { return 0.0 };
    let field = |i: usize| m.get(i).and_then(|g| g.as_str().parse::<f64>().ok()).unwrap_or(0.0);
    field(1) * 86400.0 + field(2) * 3600.0 + field(3) * 60.0 + field(4)
}

/// `parseFloat` over a run of digits and dots: the longest numeric prefix.
fn parse_float(s: &str) -> f64 {
    let end = s.match_indices('.').nth(1).map_or(s.len(), |(i, _)| i);
    s[..end].parse().unwrap_or(f64::NAN)
}

/// Parses `ps -axo pid=,ppid=,rss=,pcpu=,time=,command=`.
pub fn parse_ps_rows(text: &str) -> Vec<PsRow> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = pattern(&RE, "^\\s*([0-9]+)\\s+([0-9]+)\\s+([0-9]+)\\s+([0-9.]+)\\s+(\\S+)\\s+([^\\r\\n\u{2028}\u{2029}]*)$");
    text.split('\n')
        .filter_map(|line| {
            let m = re.captures(line)?;
            Some(PsRow {
                pid: m[1].parse().ok()?,
                ppid: m[2].parse().ok()?,
                rss_kb: m[3].parse().ok()?,
                footprint_kb: None,
                cpu: parse_float(&m[4]),
                cpu_seconds: parse_cpu_time_seconds(&m[5]),
                command: m[6].to_owned(),
            })
        })
        .collect()
}

/// The project whose path is the longest prefix of `cwd`, by path segments.
pub fn project_for_cwd(cwd: &str, project_paths: &[String]) -> Option<String> {
    let mut best: Option<&str> = None;
    for p in project_paths {
        let root = if p.len() > 1 { p.trim_end_matches('/') } else { p.as_str() };
        let inside = cwd == root || cwd.strip_prefix(root).is_some_and(|rest| rest.starts_with('/'));
        if inside && best.is_none_or(|b| root.len() > b.len()) {
            best = Some(root);
        }
    }
    best.map(str::to_owned)
}

pub struct OtherAttribution<'a> {
    pub cwd_of: &'a dyn Fn(i64) -> Option<String>,
    pub project_paths: &'a [String],
}

pub struct FleetOptions<'a> {
    /// Instantaneous CPU % of a pid, `None` = not measured. Absent = `ps pcpu`.
    pub instant_cpu: Option<&'a dyn Fn(&PsRow) -> Option<f64>>,
    pub cpu_cores: f64,
    pub sessions: &'a [FleetSessionRef],
    pub scripts: &'a [FleetScriptRef],
    /// macOS: the pid responsible for a pid.
    pub responsible_of: Option<&'a dyn Fn(i64) -> Option<i64>>,
    pub attribution: Option<OtherAttribution<'a>>,
}

impl Default for FleetOptions<'_> {
    fn default() -> Self {
        FleetOptions { instant_cpu: None, cpu_cores: 1.0, sessions: &[], scripts: &[], responsible_of: None, attribution: None }
    }
}

fn tenth(x: f64) -> f64 {
    round(x * 10.0) / 10.0
}

/// Sums memory and CPU over `roots` and their descendants, each pid once. The
/// answer is the JSON of the TypeScript `FleetUsage` without `supported`.
pub fn summarize_fleet(rows: &[PsRow], roots: &[(String, i64)], options: &FleetOptions<'_>) -> Value {
    let mut by_pid: HashMap<i64, &PsRow> = HashMap::new();
    let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
    for r in rows {
        by_pid.insert(r.pid, r);
        children.entry(r.ppid).or_default().push(r.pid);
    }
    let kids = |pid: i64| children.get(&pid).map(Vec::as_slice).unwrap_or_default();
    let cpu_of = |row: &PsRow| match options.instant_cpu {
        Some(f) => f(row),
        None => Some(row.cpu),
    };

    let divisor = if options.cpu_cores > 0.0 { options.cpu_cores } else { 1.0 };
    let mut counted: HashSet<i64> = HashSet::new();
    let (mut saw_footprint, mut saw_rss) = (false, false);
    let mut see = |row: &PsRow| {
        if row.footprint_kb.is_some() {
            saw_footprint = true;
        } else {
            saw_rss = true;
        }
    };

    let mut script_pids: HashSet<i64> = HashSet::new();
    for s in options.scripts {
        if !by_pid.contains_key(&s.pid) {
            continue;
        }
        if !s.children_only {
            script_pids.insert(s.pid);
            continue;
        }
        let mut stack = kids(s.pid).to_vec();
        let mut seen = HashSet::new();
        while let Some(pid) = stack.pop() {
            if seen.insert(pid) {
                script_pids.insert(pid);
                stack.extend_from_slice(kids(pid));
            }
        }
    }

    let mut root_usages = Vec::new();
    let (mut total_procs, mut total_mb, mut total_cpu) = (0i64, 0.0, 0.0);
    for (kind, root_pid) in roots {
        if !by_pid.contains_key(root_pid) {
            continue;
        }
        let (mut procs, mut kb, mut cpu) = (0i64, 0.0, 0.0);
        // The pids of this root, in the order the TypeScript visits them.
        let mut tree: Vec<i64> = Vec::new();
        if let Some(responsible) = options.responsible_of {
            // Responsible pid AND ppid: agent CLIs are responsible for themselves.
            let mut owned = HashSet::from([*root_pid]);
            tree.push(*root_pid);
            for row in rows {
                if responsible(row.pid) == Some(*root_pid) && owned.insert(row.pid) {
                    tree.push(row.pid);
                }
            }
            let mut stack = tree.clone();
            while let Some(pid) = stack.pop() {
                for &c in kids(pid) {
                    if owned.insert(c) {
                        tree.push(c);
                        stack.push(c);
                    }
                }
            }
        } else {
            let mut stack = vec![*root_pid];
            let mut seen = HashSet::new();
            while let Some(pid) = stack.pop() {
                if seen.insert(pid) {
                    stack.extend_from_slice(kids(pid));
                    tree.push(pid);
                }
            }
        }
        for pid in tree {
            let Some(row) = by_pid.get(&pid) else { continue };
            if script_pids.contains(&pid) || !counted.insert(pid) {
                continue;
            }
            procs += 1;
            see(row);
            kb += row.memory_kb();
            cpu += cpu_of(row).unwrap_or(0.0);
        }
        let (mb, percent) = (round(kb / 1024.0), tenth(cpu / divisor));
        total_procs += procs;
        total_mb += mb;
        total_cpu += percent;
        root_usages.push(json!({ "kind": kind, "pid": root_pid, "processCount": procs, "memoryMB": num(mb), "cpuPercent": num(percent) }));
    }

    // The third axis: what the agents launched.
    let (mut scripts_kb, mut scripts_procs, mut scripts_cpu) = (0.0, 0i64, 0.0);
    let mut scripts_seen: HashSet<i64> = HashSet::new();
    for s in options.scripts {
        let start = if s.children_only { kids(s.pid).to_vec() } else { vec![s.pid] };
        let mut stack: Vec<i64> = start.into_iter().filter(|p| !scripts_seen.contains(p)).collect();
        while let Some(pid) = stack.pop() {
            if !scripts_seen.insert(pid) {
                continue;
            }
            stack.extend_from_slice(kids(pid));
            let Some(row) = by_pid.get(&pid) else { continue };
            scripts_procs += 1;
            scripts_kb += row.memory_kb();
            scripts_cpu += cpu_of(row).unwrap_or(0.0);
            see(row);
        }
    }

    // What is not ours, from the same reading.
    let mut other_cpu = 0.0;
    let mut projects: Vec<(String, i64, f64, f64)> = Vec::new();
    for row in rows {
        if counted.contains(&row.pid) || scripts_seen.contains(&row.pid) {
            continue;
        }
        let c = cpu_of(row).unwrap_or(0.0);
        other_cpu += c;
        let Some(attribution) = options.attribution.as_ref().filter(|a| !a.project_paths.is_empty()) else { continue };
        let kb = row.memory_kb();
        if c <= 0.0 && kb < 50.0 * 1024.0 {
            continue;
        }
        let Some(cwd) = (attribution.cwd_of)(row.pid).filter(|c| !c.is_empty()) else { continue };
        let Some(project) = project_for_cwd(&cwd, attribution.project_paths).filter(|p| !p.is_empty()) else { continue };
        match projects.iter_mut().find(|p| p.0 == project) {
            Some(e) => {
                e.1 += 1;
                e.2 += kb;
                e.3 += c;
            }
            None => projects.push((project, 1, kb, c)),
        }
    }
    let mut other: Vec<(String, i64, f64, f64)> = projects.into_iter().map(|(p, n, kb, c)| (p, n, round(kb / 1024.0), tenth(c / divisor))).collect();
    other.sort_by(|a, b| {
        let by = |x: f64, y: f64| (y - x).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal);
        by(a.3, b.3).then_with(|| by(a.2, b.2))
    });

    // A lens over what is already counted, with its own set of billed pids.
    let mut session_usages = Vec::new();
    let mut billed: HashSet<i64> = HashSet::new();
    for s in options.sessions {
        let extra: Vec<i64> = s.extra_pids.iter().copied().filter(|p| by_pid.contains_key(p)).collect();
        if !by_pid.contains_key(&s.pid) && extra.is_empty() {
            continue;
        }
        let (mut procs, mut kb, mut cpu, mut measured) = (0i64, 0.0, 0.0, 0);
        let mut stack = vec![s.pid];
        stack.extend(extra);
        let mut seen = HashSet::new();
        while let Some(pid) = stack.pop() {
            if !seen.insert(pid) {
                continue;
            }
            stack.extend_from_slice(kids(pid));
            if !billed.insert(pid) {
                continue;
            }
            let Some(row) = by_pid.get(&pid) else { continue };
            procs += 1;
            kb += row.memory_kb();
            if let Some(c) = cpu_of(row) {
                cpu += c;
                measured += 1;
            }
        }
        let mut out = Map::new();
        out.insert("sessionId".into(), s.session_id.clone().into());
        out.insert("name".into(), s.name.clone().into());
        out.insert("pid".into(), s.pid.into());
        let optional = [("topicId", s.topic_id.as_deref()), ("cwd", s.cwd.as_deref()), ("projectPath", s.project_path.as_deref()), ("projectSource", s.project_source)];
        for (key, value) in optional {
            if let Some(value) = value.filter(|v| !v.is_empty()) {
                out.insert(key.into(), value.into());
            }
        }
        out.insert("processCount".into(), procs.into());
        out.insert("memoryMB".into(), num(round(kb / 1024.0)));
        out.insert("cpuPercent".into(), if measured > 0 { num(tenth(cpu / divisor)) } else { Value::Null });
        session_usages.push(Value::Object(out));
    }

    let metric = match (saw_footprint, saw_rss) {
        (true, true) => "mixed",
        (true, false) => "footprint",
        _ => "rss",
    };
    json!({
        "processCount": total_procs,
        "memoryMB": num(total_mb),
        "cpuPercent": num(tenth(total_cpu)),
        "cpuCores": num(divisor),
        "memMetric": metric,
        "roots": root_usages,
        "sessions": session_usages,
        "scriptsMB": num(round(scripts_kb / 1024.0)),
        "scriptsProcessCount": scripts_procs,
        "scriptsCpuPercent": num(tenth(scripts_cpu / divisor)),
        "otherCpuPercent": num(tenth(other_cpu / divisor)),
        "otherByProject": other
            .into_iter()
            .map(|(project, n, mb, cpu)| json!({ "projectPath": project, "processCount": n, "memoryMB": num(mb), "cpuPercent": num(cpu) }))
            .collect::<Vec<_>>(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PS: &str = "  1 0 1000 0.0 0:01.00 init\n 10 1 2048 4.0 1:00 bridge\n 11 10 4096 2.5 1-02:03:04 claude -p\n 12 11 1024 1.0 00:10 bash\n 20 1 60000 8.0 0:01 foreign\nnot a row\n";

    #[test]
    fn parses_ps_and_times() {
        let rows = parse_ps_rows(PS);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[2].cpu_seconds, 86400.0 + 7384.0);
        assert_eq!(parse_cpu_time_seconds("x"), 0.0);
        assert_eq!(parse_float("1.2.3"), 1.2);
        assert!(parse_float(".").is_nan());
    }

    #[test]
    fn totals_count_each_pid_once_and_split_the_axes() {
        let rows = parse_ps_rows(PS);
        let sessions = [FleetSessionRef { session_id: "s".into(), name: "n".into(), pid: 11, ..Default::default() }];
        let scripts = [FleetScriptRef { pid: 11, children_only: true }];
        let paths = vec!["/p".to_owned(), "/p/sub/".to_owned()];
        let cwd = |_| Some("/p/sub/x".to_owned());
        let options = FleetOptions { cpu_cores: 2.0, sessions: &sessions, scripts: &scripts, attribution: Some(OtherAttribution { cwd_of: &cwd, project_paths: &paths }), ..Default::default() };
        let usage = summarize_fleet(&rows, &[("pty-bridge".into(), 10), ("server".into(), 11), ("ai-bridge".into(), 99)], &options);
        assert_eq!(usage["processCount"], 2);
        assert_eq!(usage["memoryMB"], 6);
        assert_eq!(usage["scriptsMB"], 1);
        assert_eq!(usage["sessions"][0]["processCount"], 2);
        assert_eq!(usage["otherByProject"][0]["projectPath"], "/p/sub");
        assert_eq!(usage["roots"].as_array().unwrap().len(), 2);
    }
}
