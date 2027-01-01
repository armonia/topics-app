//! The answer of `GET /api/mac`: load, memory, the heaviest processes and the tree of each agent
//! (`macwatch.mjs` `snapshot`, `mac.mjs`). The measures come from `system`, the names from `place` and `chats`.
use super::census_read::parse_cwds;
use super::chats::Chats;
use super::footprint::{TOP_MAX, parse_footprint, parse_top_mem};
use super::macstate::{Effort, MAX_LOAD_PER_CORE};
use super::place::Place;
use super::{census::etime_seconds, js_round, num, out};
use crate::shed::Verdict;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub cpu: f64,
    pub rss_kb: f64,
    pub etime: String,
    pub command: String,
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("regex"))
}

/// `ps -axo pid=,ppid=,pcpu=,rss=,etime=,command=`.
pub fn parse_table(text: &str) -> Vec<Proc> {
    static LINE: OnceLock<Regex> = OnceLock::new();
    let line = re(&LINE, r"^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$");
    text.lines()
        .filter_map(|l| {
            let c = line.captures(l)?;
            Some(Proc { pid: c[1].parse().ok()?, ppid: c[2].parse().ok()?, cpu: c[3].parse().ok()?, rss_kb: c[4].parse().ok()?, etime: c[5].to_string(), command: c[6].to_string() })
        })
        .collect()
}

/// What a root process is: an interactive session, a job of one of the harnesses, or anything else.
pub fn classify(c: &str) -> &'static str {
    static R: OnceLock<[Regex; 6]> = OnceLock::new();
    let [claude, print, codex, muse_a, muse_b, muse_verb] = R.get_or_init(|| {
        [r"/claude(\s|$)|(^|/)claude\s|/\.local/share/claude/versions/[^/\s]+(\s|$)", r"\s-p(\s|$)|--print", r"(^|/)codex\s+exec\b", r"(^|/)muse(agent)?\s", r"(^|/)muse-bin-\S*\s", r"\s(-p|--print|run|exec)\b"]
            .map(|p| Regex::new(p).expect("regex"))
    });
    if c.contains("usage-hub-shed-probe") {
        "sonda"
    } else if claude.is_match(c) {
        if print.is_match(c) { "claude-job" } else { "interattivo" }
    } else if codex.is_match(c) {
        "codex-exec"
    } else if (muse_a.is_match(c) || muse_b.is_match(c)) && muse_verb.is_match(c) {
        "muse-job"
    } else {
        "altro"
    }
}

fn is_channels(c: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"/jarvis-channels\s+run(\s|$)").is_match(c)
}

fn session_id(c: &str) -> Option<&str> {
    static R: OnceLock<Regex> = OnceLock::new();
    Some(re(&R, r"--(?:resume|session-id)[\s=]+([0-9a-f]{8}-[0-9a-f-]{27})").captures(c)?.get(1)?.as_str())
}

/// The process and its descendants.
pub fn descendants(table: &[Proc], root: u32) -> Vec<&Proc> {
    let mut kids: HashMap<u32, Vec<u32>> = HashMap::new();
    let by: HashMap<u32, &Proc> = table.iter().map(|p| (p.pid, p)).collect();
    for p in table {
        kids.entry(p.ppid).or_default().push(p.pid);
    }
    let (mut out, mut stack, mut seen) = (Vec::new(), vec![root], HashSet::new());
    while let Some(p) = stack.pop() {
        if !seen.insert(p) {
            continue;
        }
        out.extend(by.get(&p).copied());
        stack.extend(kids.get(&p).into_iter().flatten());
    }
    out
}

pub struct Tree {
    pid: u32,
    kind: &'static str,
    cwd: String,
    project: String,
    cpu: f64,
    mem_mb: f64,
    pids: Vec<u32>,
    mem_real: bool,
}

/// The roots of the agents, heaviest footprint not read yet. `chats` is read only when a turn of the assistant runs.
pub async fn trees(table: &[Proc], place: &Place, chats: impl FnOnce() -> Chats) -> Vec<Tree> {
    let agents: Vec<&Proc> = table.iter().filter(|p| classify(&p.command) != "altro").collect();
    let ids: HashSet<u32> = agents.iter().map(|p| p.pid).collect();
    let roots: Vec<&Proc> = agents.into_iter().filter(|p| !ids.contains(&p.ppid)).collect();
    let cwds = if roots.is_empty() {
        HashMap::new()
    } else {
        let list = roots.iter().map(|p| p.pid.to_string()).collect::<Vec<_>>().join(",");
        parse_cwds(&out("/usr/sbin/lsof", &["-a", "-d", "cwd", "-Fpn", "-p", &list], 5).await)
    };
    let channels: HashSet<u32> = table.iter().filter(|p| is_channels(&p.command)).map(|p| p.pid).collect();
    let of_assistant = |p: &Proc| channels.contains(&p.ppid) && classify(&p.command) == "claude-job";
    let chats = roots.iter().any(|p| of_assistant(p)).then(chats);
    roots
        .iter()
        .map(|r| {
            let cwd = cwds.get(&(r.pid as i64)).cloned().unwrap_or_default();
            let tree = descendants(table, r.pid);
            let mut kind = classify(&r.command);
            let mut project = place.key_for(&cwd);
            if let Some(c) = chats.as_ref().filter(|_| of_assistant(r)) {
                let session = session_id(&r.command);
                let own = session.is_some_and(|s| c.bucket(Some(s)).starts_with("jarvis/sub:"));
                kind = if own { "sottoagente" } else { "chat-jarvis" };
                if !own {
                    project = c.bucket(session);
                }
            }
            Tree {
                pid: r.pid,
                kind,
                cwd,
                project,
                cpu: tree.iter().map(|p| p.cpu).sum::<f64>() / 100.0,
                mem_mb: tree.iter().map(|p| p.rss_kb).sum::<f64>() / 1024.0,
                pids: tree.iter().map(|p| p.pid).collect(),
                mem_real: false,
            }
        })
        .collect()
}

fn heaviest_trees(trees: &[Tree]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..trees.len()).collect();
    order.sort_by(|a, b| trees[*b].mem_mb.total_cmp(&trees[*a].mem_mb));
    order.truncate(8);
    order
}

/// The processes worth naming: the 30 heaviest by resident memory and the 5 busiest among the others.
fn hog_candidates(table: &[Proc]) -> Vec<&Proc> {
    let mut by_rss: Vec<&Proc> = table.iter().collect();
    by_rss.sort_by(|a, b| b.rss_kb.total_cmp(&a.rss_kb));
    by_rss.truncate(30);
    let mut by_cpu: Vec<&Proc> = table.iter().collect();
    by_cpu.sort_by(|a, b| b.cpu.total_cmp(&a.cpu));
    by_cpu.truncate(5);
    by_cpu.retain(|p| !by_rss.iter().any(|q| q.pid == p.pid));
    by_rss.extend(by_cpu);
    by_rss
}

/// The pids `/api/mac` wants a true footprint of.
pub fn wanted_pids(table: &[Proc], trees: &[Tree]) -> Vec<u32> {
    let mut pids: Vec<u32> = heaviest_trees(trees).iter().flat_map(|i| trees[*i].pids.iter().copied()).collect();
    pids.extend(hog_candidates(table).iter().map(|p| p.pid));
    pids
}

/// `footprint` costs cores: the same gates and the same file as the Node reads that are left, so that the machine runs
/// it at most once a minute whoever asks. Only pids of 100 MB and 30 s, at most 24, each re-read every two minutes.
pub async fn footprints(table: &[Proc], pids: &[u32], dir: &Path, now_ms: u64) -> HashMap<u32, f64> {
    const TTL_MS: u64 = 120_000;
    let file = dir.join("footprint.json");
    let mut cache: Map<String, Value> = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let fresh = |c: &Map<String, Value>, p: u32| c.get(&p.to_string()).and_then(|e| e["at"].as_u64()).is_some_and(|at| at > now_ms.saturating_sub(TTL_MS));
    let by: HashMap<u32, &Proc> = table.iter().map(|p| (p.pid, p)).collect();
    let mut seen = HashSet::new();
    let mut pick: Vec<&Proc> = pids
        .iter()
        .filter(|p| seen.insert(**p) && !fresh(&cache, **p))
        .filter_map(|p| by.get(p).copied())
        .filter(|p| p.rss_kb >= 100.0 * 1024.0 && etime_seconds(&p.etime).is_some_and(|a| a >= 30.0))
        .collect();
    pick.sort_by(|a, b| b.rss_kb.total_cmp(&a.rss_kb));
    pick.truncate(24);
    let slot = now_ms / 60_000;
    let _ = std::fs::create_dir_all(dir);
    if !pick.is_empty() && std::fs::File::create_new(dir.join(format!("footprint.slot-{slot}"))).is_ok() {
        for old in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let n = old.file_name();
            if n.to_str().and_then(|n| n.strip_prefix("footprint.slot-")).and_then(|n| n.parse::<u64>().ok()).is_some_and(|n| n + 2 < slot) {
                let _ = std::fs::remove_file(old.path());
            }
        }
        let args: Vec<String> = pick.iter().flat_map(|p| ["-p".to_string(), p.pid.to_string()]).collect();
        let mut got = parse_footprint(&out("/usr/bin/footprint", &args.iter().map(String::as_str).collect::<Vec<_>>(), 8).await);
        let missing: Vec<u32> = pick.iter().map(|p| p.pid).filter(|p| got.get(p).copied().unwrap_or(0.0) == 0.0).take(TOP_MAX).collect();
        if !missing.is_empty() {
            let mut a: Vec<String> = vec!["-l".into(), "1".into()];
            a.extend(missing.iter().flat_map(|p| ["-pid".to_string(), p.to_string()]));
            a.extend(["-stats".into(), "pid,mem".into()]);
            let top = out("/usr/bin/top", &a.iter().map(String::as_str).collect::<Vec<_>>(), 8).await;
            got.extend(missing.iter().map(|p| (*p, parse_top_mem(&top, *p))));
        }
        for p in &pick {
            cache.insert(p.pid.to_string(), json!({ "at": now_ms, "mb": got.get(&p.pid).copied().unwrap_or(0.0) }));
        }
        cache.retain(|_, e| e["at"].as_u64().is_some_and(|at| at >= now_ms.saturating_sub(10 * TTL_MS)));
        let tmp = dir.join(format!("footprint.json.{}", std::process::id()));
        if std::fs::write(&tmp, Value::Object(cache.clone()).to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, &file);
        }
    }
    pids.iter().filter_map(|p| Some((*p, cache.get(&p.to_string())?["mb"].as_f64().filter(|mb| *mb > 0.0)?))).collect()
}

/// The trees as sent, with the true memory of the 8 heaviest.
pub fn trees_json(mut trees: Vec<Tree>, fps: &HashMap<u32, f64>) -> Value {
    for i in heaviest_trees(&trees) {
        let t = &mut trees[i];
        let mb: f64 = t.pids.iter().filter_map(|p| fps.get(p)).sum();
        if mb > 0.0 {
            t.mem_mb = mb;
            t.mem_real = true;
        }
    }
    trees
        .iter()
        .map(|t| json!({ "pid": t.pid, "kind": t.kind, "cwd": t.cwd, "project": t.project, "cpu": num(t.cpu), "memMB": num(t.mem_mb), "memReal": t.mem_real, "n": t.pids.len() }))
        .collect()
}

/// A name a person understands for a heavy process: (name, kind).
pub fn hog_name(c: &str) -> (String, &'static str) {
    static R: OnceLock<[Regex; 5]> = OnceLock::new();
    let [ts, desktop, app, projects, script] = R.get_or_init(|| {
        [r"/([^/\s]+)/node_modules/typescript/lib/tsserver\.js", r"/claude-code/[^/]+/[^/]+/claude\.app/", r"/([^/]+)\.app/", r"/Projects/(\S+)", r"^[~/.].*\.(m?js|ts|py)$|^/opt/homebrew/bin/"].map(|p| Regex::new(p).expect("regex"))
    });
    if let Some(m) = ts.captures(c) {
        return (format!("server TypeScript di {}", &m[1]), "tsserver");
    }
    if desktop.is_match(c) {
        return ("sessioni Claude Code (app)".into(), "sessione");
    }
    if let Some(m) = app.captures(c) {
        return (m[1].to_string(), "app");
    }
    if is_channels(c) {
        return ("Jarvis · canali e lavori".into(), "altro");
    }
    match classify(c) {
        "interattivo" => return ("sessione Claude".into(), "sessione"),
        "altro" => {}
        "codex-exec" => return ("Codex".into(), "agente"),
        "muse-job" => return ("Muse".into(), "agente"),
        _ => return ("Claude in background".into(), "agente"),
    }
    let bin = c.split(' ').next().unwrap_or("").rsplit('/').next().unwrap_or("");
    static RUNTIME: OnceLock<Regex> = OnceLock::new();
    if re(&RUNTIME, r"(?i)^(node|bun|python\d*(\.\d+)?|deno)$").is_match(bin) {
        // the project is the last folder before node_modules, src, dist…
        static STOP: OnceLock<Regex> = OnceLock::new();
        static EXT: OnceLock<Regex> = OnceLock::new();
        let ext = re(&EXT, r"\.(m?js|ts|py)$");
        let segments: Vec<&str> = projects.captures(c).map(|m| m.get(1).map_or("", |x| x.as_str()).split('/').collect()).unwrap_or_default();
        let stop = segments.iter().enumerate().position(|(i, x)| i > 0 && (re(&STOP, r"^(node_modules|src|dist|server|bin|scripts|lib)$").is_match(x) || ext.is_match(x)));
        let project = stop.map_or("", |i| segments[i - 1]);
        let file = c.split(' ').skip(1).find(|x| script.is_match(x)).and_then(|x| x.rsplit('/').next()).unwrap_or("");
        let file = ext.replace(file, "");
        let name = if !project.is_empty() { project } else if file != "index" { &file } else { "" };
        if !name.is_empty() {
            return (format!("{bin} {name}"), "altro");
        }
    }
    (bin.to_string(), "altro")
}

struct Hog {
    first: Map<String, Value>,
    cpu: f64,
    mem_mb: f64,
    age_s: Option<f64>,
    n: u32,
}

/// The three heaviest, same names summed.
pub fn hogs(table: &[Proc], fps: &HashMap<u32, f64>) -> Value {
    let by: HashMap<u32, &Proc> = table.iter().map(|p| (p.pid, p)).collect();
    let mut groups: Vec<(String, Hog)> = Vec::new();
    for r in hog_candidates(table) {
        let (mut name, mut kind) = hog_name(&r.command);
        // whose it is: the first agent above it, at most 8 steps up
        let mut owner = String::new();
        let mut up = by.get(&r.ppid).copied();
        for _ in 0..8 {
            let Some(p) = up else { break };
            match classify(&p.command) {
                "altro" => up = by.get(&p.ppid).copied(),
                "interattivo" => {
                    let age = etime_seconds(&p.etime).unwrap_or(0.0);
                    if age >= 86400.0 {
                        owner = format!("di una sessione Claude aperta da {} giorni", js_round(age / 86400.0).max(1.0));
                    }
                    break;
                }
                _ => break,
            }
        }
        if name.is_empty() {
            (name, kind) = (r.command.clone(), "altro");
        }
        let mem = fps.get(&r.pid).copied().unwrap_or(r.rss_kb / 1024.0);
        let age = etime_seconds(&r.etime);
        match groups.iter_mut().find(|g| g.0 == name) {
            Some((_, g)) => {
                g.cpu += r.cpu / 100.0;
                g.mem_mb += mem;
                g.age_s = Some(g.age_s.unwrap_or(0.0).max(age.unwrap_or(0.0)));
                g.n += 1;
            }
            None => {
                let full: String = r.command.chars().take(80).collect();
                let Value::Object(first) = json!({ "pid": r.pid, "name": name, "kind": kind, "owner": owner, "ageS": Value::Null, "full": full, "cpu": 0, "memMB": 0, "n": 0 }) else { continue };
                groups.push((name, Hog { first, cpu: r.cpu / 100.0, mem_mb: mem, age_s: age, n: 1 }));
            }
        }
    }
    groups.sort_by(|a, b| b.1.mem_mb.total_cmp(&a.1.mem_mb));
    groups
        .into_iter()
        .take(3)
        .map(|(_, g)| {
            let mut o = g.first;
            o.insert("ageS".into(), g.age_s.map_or(Value::Null, num));
            o.insert("cpu".into(), num(g.cpu));
            o.insert("memMB".into(), num(g.mem_mb));
            o.insert("n".into(), json!(g.n));
            Value::Object(o)
        })
        .collect()
}

pub fn effort_json(e: &Effort) -> Value {
    let parts: Vec<Value> = e
        .parts
        .iter()
        .map(|p| {
            let mut v = json!({ "key": p.key, "name": p.name, "pct": p.pct, "level": p.level });
            if p.key == "cpu" {
                v["load"] = p.load.map_or(Value::Null, num);
                v["byLoad"] = json!(p.by_load);
            }
            v
        })
        .collect();
    json!({ "level": e.level, "label": e.label, "driver": e.driver, "why": e.why, "score": e.score, "loadPct": e.load_pct, "parts": parts })
}

/// Why the Mac is strained, already a sentence; empty when it is not.
pub fn strain(load_per_core: f64, v: &Verdict) -> String {
    let mut parts = Vec::new();
    if load_per_core >= MAX_LOAD_PER_CORE {
        parts.push(format!("Mac a {} per core", format!("{load_per_core:.1}").replace('.', ",")));
    }
    if v.sustained {
        parts.push(format!("memoria sotto pressione ({} pagine/s rilette da disco)", js_round(v.pages_read_back_per_s.unwrap_or(0.0))));
    }
    parts.join(" e ")
}

/// The jobs the brake holds stopped, from its registry.
pub fn paused(registry: &str) -> Value {
    crate::shed::State::parse(registry)
        .paused
        .iter()
        .map(|e| {
            let label = if e.what.is_empty() { e.label.clone() } else { format!("{} ({})", e.label, e.what) };
            json!({ "pid": e.root_pid, "project": e.label, "kind": e.lever, "label": label, "since": num(e.since), "reason": e.reason })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PS: &str = "  10     1   1.5 204800 2-00:00:00 /usr/local/bin/claude --resume x\n  11    10  50.0 307200    05:00 node /h/Projects/app/node_modules/typescript/lib/tsserver.js\n  12     1   0.0  10240    00:10 /h/bin/claude -p hi\n  13     1   2.0 409600    01:00 /Applications/Some App.app/Contents/MacOS/x\n";

    #[test]
    fn processes_are_read_named_and_grouped() {
        let t = parse_table(PS);
        assert_eq!(t.iter().map(|p| classify(&p.command)).collect::<Vec<_>>(), ["interattivo", "altro", "claude-job", "altro"]);
        assert_eq!(descendants(&t, 10).len(), 2);
        assert_eq!(hog_name(&t[1].command), ("server TypeScript di app".to_string(), "tsserver"));
        assert_eq!(hog_name("node /h/Projects/box/site/src/x.mjs").0, "node site");
        let h = hogs(&t, &HashMap::from([(11, 3000.0)]));
        assert_eq!(h[0], json!({ "pid": 11, "name": "server TypeScript di app", "kind": "tsserver", "owner": "di una sessione Claude aperta da 2 giorni", "ageS": 300, "full": t[1].command, "cpu": 0.5, "memMB": 3000, "n": 1 }));
        assert_eq!(h[1]["name"], "Some App");
        assert_eq!(h.as_array().unwrap().len(), 3);
    }

    #[test]
    fn strain_and_paused_read_like_the_hub() {
        assert_eq!(strain(1.0, &Verdict::default()), "");
        assert_eq!(strain(1.6, &Verdict { sustained: true, pages_read_back_per_s: Some(20.4), debt_gb_per_min: Some(1.0) }), "Mac a 1,6 per core e memoria sotto pressione (20 pagine/s rilette da disco)");
        let p = paused(r#"{"paused":[{"key":"k","rootPid":7,"label":"app","what":"test","lever":"pause","start":"s","pids":[],"since":5,"reason":"load"}]}"#);
        assert_eq!((&p[0]["label"], &p[0]["since"]), (&json!("app (test)"), &json!(5)));
    }
}
