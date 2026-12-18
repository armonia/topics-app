//! `/api/services`: the AI services of the Mac (alive, stopped, memory) and the scheduled launchd jobs that ended badly.
//! Three commands (launchctl, ps, lsof) plus `footprint` on the pids found, kept for a minute by the caller: it costs
//! seconds of CPU, so it is only computed when someone reads.
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Debug, Clone, PartialEq)]
pub struct Job {
    pub pid: Option<u32>,
    pub status: i64,
}

#[derive(Debug, Clone)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub cmd: String,
}

/// The launchd names of an instance, read from its config (`services.legacyLabels`, `services.timerPrefixes`).
/// Empty by default: no job is renamed and no scheduled job is listed.
#[derive(Debug, Clone, Default)]
pub struct Names {
    /// (current label, old label): a job that changed its name counts as the new one while the old one still runs.
    pub legacy: Vec<(String, String)>,
    /// Label prefixes of the home launchd jobs listed as timers.
    pub timer_prefixes: Vec<String>,
}

impl Names {
    fn old_of(&self, label: &str) -> Option<&str> {
        self.legacy.iter().find(|(n, _)| n == label).map(|(_, old)| old.as_str())
    }
}

pub fn load_services(file: &Path) -> Vec<Value> {
    std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v.get("services").and_then(|s| s.as_array().cloned())).unwrap_or_default()
}

/// `launchctl list`: pid (or -), last exit code, label.
pub fn parse_launchctl(out: &str) -> HashMap<String, Job> {
    let mut jobs = HashMap::new();
    for line in out.lines().skip(1) {
        let mut c = line.split('\t');
        let (Some(pid), Some(status), Some(label)) = (c.next(), c.next(), c.next()) else { continue };
        if label.is_empty() {
            continue;
        }
        jobs.insert(label.to_string(), Job { pid: if pid == "-" { None } else { pid.parse().ok() }, status: status.parse().unwrap_or(0) });
    }
    jobs
}

/// `ps -axo pid=,ppid=,command=`.
pub fn parse_ps(out: &str) -> Vec<Proc> {
    out.lines()
        .filter_map(|l| {
            let l = l.trim_start();
            let (pid, rest) = l.split_once(char::is_whitespace)?;
            let rest = rest.trim_start();
            let (ppid, cmd) = rest.split_once(char::is_whitespace)?;
            Some(Proc { pid: pid.parse().ok()?, ppid: ppid.parse().ok()?, cmd: cmd.trim_start().to_string() })
        })
        .collect()
}

/// `lsof -iTCP -sTCP:LISTEN`: port → pid, the first one wins.
pub fn parse_listen(out: &str) -> HashMap<u16, u32> {
    let mut ports = HashMap::new();
    for line in out.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        let Some(name) = cols.get(8) else { continue };
        let Some(port) = name.rsplit(':').next().and_then(|p| p.parse::<u16>().ok()) else { continue };
        if let Some(pid) = cols.get(1).and_then(|p| p.parse::<u32>().ok()) {
            ports.entry(port).or_insert(pid);
        }
    }
    ports
}

fn job_of<'a>(jobs: &'a HashMap<String, Job>, label: Option<&str>, names: &Names) -> Option<&'a Job> {
    let l = label?;
    jobs.get(l).or_else(|| names.old_of(l).and_then(|old| jobs.get(old)))
}

/// The pid and its descendants, breadth first.
pub fn family(pid: u32, procs: &[Proc]) -> Vec<u32> {
    let mut out = vec![pid];
    let mut i = 0;
    while i < out.len() {
        let parent = out[i];
        for p in procs {
            if p.ppid == parent && !out.contains(&p.pid) {
                out.push(p.pid);
            }
        }
        i += 1;
    }
    out
}

/// State per service: alive, waiting (starts on request), stopped (loaded without a process), off.
pub fn describe(services: &[Value], jobs: &HashMap<String, Job>, procs: &[Proc], ports: &HashMap<u16, u32>, mem: &HashMap<u32, f64>, names: &Names) -> Vec<Value> {
    services
        .iter()
        .map(|s| {
            let label = s.get("label").and_then(|l| l.as_str());
            let job = job_of(jobs, label, names);
            let mut pid = job.and_then(|j| j.pid);
            if pid.is_none() {
                if let Some(m) = s.get("match").and_then(|m| m.as_str()) {
                    pid = procs.iter().find(|p| p.cmd.contains(m)).map(|p| p.pid);
                }
            }
            let port = s.get("port").and_then(|p| p.as_u64()).map(|p| p as u16);
            let listening = port.map(|p| ports.contains_key(&p));
            let on_demand = s.get("onDemand").and_then(|o| o.as_bool()).unwrap_or(false);
            let state = if pid.is_some() {
                "vivo"
            } else if on_demand && (job.is_some() || label.is_none()) {
                "in attesa"
            } else if job.is_some() {
                "fermo"
            } else {
                "spento"
            };
            // a declared port that does not listen means a live service that serves nobody
            let problem = match (pid, port) {
                (Some(_), Some(p)) if listening == Some(false) => Some(format!("non ascolta su :{p}")),
                (None, _) if job.is_some_and(|j| j.status != 0) && !on_demand => Some(format!("uscito con codice {}", job.map(|j| j.status).unwrap_or(0))),
                _ => None,
            };
            let tree = pid.map(|p| family(p, procs)).unwrap_or_default();
            let sum = |list: &[u32]| if list.iter().any(|p| mem.contains_key(p)) { Some(super::js_round(list.iter().map(|p| mem.get(p).copied().unwrap_or(0.0)).sum())) } else { None };
            let mut o = s.as_object().cloned().unwrap_or_default();
            o.insert("state".into(), json!(state));
            o.insert("pid".into(), json!(pid));
            o.insert("listening".into(), json!(listening));
            o.insert("mb".into(), pid.and_then(|p| sum(&[p])).map(super::num).unwrap_or(Value::Null));
            o.insert("treeMb".into(), if tree.len() > 1 { sum(&tree).map(super::num).unwrap_or(Value::Null) } else { Value::Null });
            o.insert("children".into(), json!(tree.len() as i64 - 1));
            o.insert("problem".into(), json!(problem));
            Value::Object(o)
        })
        .collect()
}

/// Home launchd jobs (labels starting with one of `names.timer_prefixes`) with no process and not listed above: they run
/// on a schedule. Failed ones first, then by name.
pub fn timers(services: &[Value], jobs: &HashMap<String, Job>, names: &Names) -> Vec<Value> {
    let mut known: HashSet<String> = HashSet::new();
    for s in services {
        if let Some(l) = s.get("label").and_then(|l| l.as_str()) {
            known.insert(l.to_string());
            if let Some(old) = names.old_of(l) {
                known.insert(old.to_string());
            }
        }
    }
    let mut v: Vec<(&String, &Job)> = jobs
        .iter()
        .filter(|(l, j)| names.timer_prefixes.iter().any(|p| l.starts_with(p.as_str())) && !known.contains(*l) && j.pid.is_none())
        .collect();
    v.sort_by(|a, b| ((b.1.status != 0) as u8).cmp(&((a.1.status != 0) as u8)).then(a.0.cmp(b.0)));
    v.into_iter().map(|(l, j)| json!({ "label": l, "status": j.status })).collect()
}

pub async fn snapshot(services_file: &Path, fp: &super::footprint::Footprints, names: &Names) -> Value {
    let services = load_services(services_file);
    let (lc, ps, ls) = tokio::join!(
        super::out("/bin/launchctl", &["list"], 10),
        super::out("/bin/ps", &["-axo", "pid=,ppid=,command="], 10),
        super::out("/usr/sbin/lsof", &["-nP", "-iTCP", "-sTCP:LISTEN"], 10)
    );
    let jobs = parse_launchctl(&lc);
    let procs = parse_ps(&ps);
    let ports = parse_listen(&ls);
    let first = describe(&services, &jobs, &procs, &ports, &HashMap::new(), names);
    let pids: Vec<u32> = first.iter().filter_map(|s| s["pid"].as_u64()).flat_map(|p| family(p as u32, &procs)).collect();
    let mem = fp.map(&pids).await;
    json!({ "at": super::now_ms(), "services": describe(&services, &jobs, &procs, &ports, &mem, names), "timers": timers(&services, &jobs, names) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn svc(v: Value) -> Vec<Value> {
        vec![v]
    }

    #[test]
    fn parses_the_three_tools() {
        let jobs = parse_launchctl("PID\tStatus\tLabel\n123\t0\tcom.x.a\n-\t75\tcom.x.b\n");
        assert_eq!(jobs["com.x.a"], Job { pid: Some(123), status: 0 });
        assert_eq!(jobs["com.x.b"], Job { pid: None, status: 75 });
        let ps = parse_ps("  10     1 /sbin/launchd\n  11    10 /usr/bin/foo --bar baz\n");
        assert_eq!((ps[1].pid, ps[1].ppid, ps[1].cmd.as_str()), (11, 10, "/usr/bin/foo --bar baz"));
        let l = "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnode 77 me 20u IPv4 0x1 0t0 TCP 127.0.0.1:3333 (LISTEN)\nnode 78 me 21u IPv6 0x2 0t0 TCP *:3333 (LISTEN)\n";
        assert_eq!(parse_listen(l)[&3333], 77);
    }

    #[test]
    fn states_problems_and_memory() {
        let jobs = parse_launchctl("PID\tStatus\tLabel\n10\t0\tcom.x.alive\n-\t1\tcom.x.failed\n-\t0\tcom.x.waiting\n");
        let procs = parse_ps("10 1 /bin/a\n11 10 /bin/child\n12 1 /bin/jcode-server --x\n");
        let ports: HashMap<u16, u32> = [(9000u16, 10u32)].into();
        let mem: HashMap<u32, f64> = [(10u32, 100.4), (11, 50.0)].into();
        let all = vec![
            json!({ "id": "alive", "label": "com.x.alive", "port": 9000 }),
            json!({ "id": "deaf", "label": "com.x.alive", "port": 9001 }),
            json!({ "id": "failed", "label": "com.x.failed" }),
            json!({ "id": "waiting", "label": "com.x.waiting", "onDemand": true }),
            json!({ "id": "match", "match": "jcode-server", "onDemand": true }),
            json!({ "id": "nothing", "label": "com.x.none" }),
        ];
        let d = describe(&all, &jobs, &procs, &ports, &mem, &Names::default());
        let by = |id: &str| d.iter().find(|s| s["id"] == id).unwrap().clone();
        assert_eq!((by("alive")["state"].clone(), by("alive")["mb"].clone(), by("alive")["treeMb"].clone(), by("alive")["children"].clone()), (json!("vivo"), json!(100), json!(150), json!(1)));
        assert_eq!(by("alive")["listening"], true);
        assert_eq!(by("deaf")["problem"], "non ascolta su :9001");
        assert_eq!((by("failed")["state"].clone(), by("failed")["problem"].clone()), (json!("fermo"), json!("uscito con codice 1")));
        assert_eq!(by("waiting")["state"], "in attesa");
        assert_eq!((by("match")["state"].clone(), by("match")["pid"].clone()), (json!("vivo"), json!(12)));
        // the -1 of a service with no process is what the Node module answers
        assert_eq!((by("nothing")["state"].clone(), by("nothing")["children"].clone(), by("nothing")["mb"].clone()), (json!("spento"), json!(-1), Value::Null));
        // field order: the service's own keys first
        let alive = by("alive");
        let keys: Vec<&String> = alive.as_object().unwrap().keys().collect();
        assert_eq!(keys[..3], ["id", "label", "port"]);
        assert_eq!(keys.last().unwrap().as_str(), "problem");
    }

    #[test]
    fn legacy_label_and_timers() {
        let names = Names { legacy: vec![("com.x.new".into(), "com.x.old".into())], timer_prefixes: vec!["com.x.".into(), "com.y.".into()] };
        let jobs = parse_launchctl("PID\tStatus\tLabel\n5\t0\tcom.x.old\n-\t0\tcom.x.zeta\n-\t3\tcom.x.alfa\n-\t0\tcom.apple.x\n-\t0\tcom.x.known\n-\t1\tcom.y.beta\n");
        let s = svc(json!({ "id": "sb", "label": "com.x.new" }));
        assert_eq!(describe(&s, &jobs, &[], &HashMap::new(), &HashMap::new(), &names)[0]["pid"], 5);
        // with no names configured the old label means nothing, and no job is a timer
        assert_eq!(describe(&s, &jobs, &[], &HashMap::new(), &HashMap::new(), &Names::default())[0]["pid"], Value::Null);
        let all = vec![json!({ "id": "sb", "label": "com.x.new" }), json!({ "id": "k", "label": "com.x.known" })];
        let t = timers(&all, &jobs, &names);
        let labels: Vec<&str> = t.iter().map(|x| x["label"].as_str().unwrap()).collect();
        assert_eq!(labels, vec!["com.x.alfa", "com.y.beta", "com.x.zeta"]);
        assert!(timers(&all, &jobs, &Names::default()).is_empty());
    }
}
