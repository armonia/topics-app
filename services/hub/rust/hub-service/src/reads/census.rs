//! The process census of the Mac (`/api/mac/procs`): every live process becomes part of ONE unit that has a human name, a
//! type, an owner, an age, a use, a way of coming back, the verb to stop it and a single memory footprint. Pure module:
//! it gets the tables already read (ps, launchd, lsof, sessions, Topics commands, ActivityWatch) as JSON in the shape of
//! `procs-census.mjs` and gives the units; it reads nothing from the system and kills nothing (the verb is a label).
//! Same rules, texts and order as the Node module, checked on a fixture (`tests/fixtures/procs-census`).
use super::{cap, js_round, num};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const RESTO_MIN_AGE_S: f64 = 7200.0;
pub const RESTO_MIN_PASSES: i64 = 3;

fn verb(t: &str) -> Option<&'static str> {
    Some(match t {
        "app" => "Chiudi app",
        "servizio" => "Ferma servizio",
        "sessione" => "Chiudi sessione",
        "lavoro" => "Ferma lavoro",
        "mcp" => "Parcheggia MCP",
        "devserver" => "Ferma server",
        "resto" => "Chiudi resto",
        _ => return None,
    })
}

/// A compiled regex kept for the whole run.
macro_rules! re {
    ($p:expr) => {{
        static R: OnceLock<Regex> = OnceLock::new();
        R.get_or_init(|| Regex::new($p).expect("regex"))
    }};
}

const SYSTEM_PREFIX: [&str; 5] = ["/System/", "/usr/libexec/", "/usr/sbin/", "/sbin/", "/Library/Apple/"];
const VALUE_OPTS: [&str; 16] = [
    "--import", "--require", "-r", "--loader", "--env-file", "--cwd", "-C", "--conditions", "-c", "-e", "--eval", "-p", "--print", "--experimental-loader", "--title", "--port",
];
const SUBCOMMANDS: [&str; 9] = ["run", "start", "dev", "exec", "x", "test", "preview", "watch", "serve"];
const GENERIC: [&str; 13] = ["index", "main", "cli", "server", "run", "dev", "start", "serve", "app", "preload", "__main__", "bin", "daemon"];

/// `etime` of ps («1-02:03:04», «05:00») in seconds.
pub fn etime_seconds(e: &str) -> Option<f64> {
    let m = re!(r"^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$").captures(e)?;
    let g = |i: usize| m.get(i).and_then(|x| x.as_str().parse::<f64>().ok()).unwrap_or(0.0);
    Some(g(1) * 86400.0 + g(2) * 3600.0 + g(3) * 60.0 + g(4))
}

fn base(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

fn exe_of(command: &str) -> &str {
    if let Some(m) = re!(r"^(.*?\.app/Contents/[^\s]*/[^/\s]+)").find(command) {
        return m.as_str();
    }
    // «Library/Application Support/» ha uno spazio nel nome: l'eseguibile si taglia al primo spazio dopo quella cartella
    if let Some(m) = re!(r"^(\S*/Library/Application Support/\S+)").find(command) {
        return m.as_str();
    }
    command.split_whitespace().next().unwrap_or("")
}

/// The outermost app containing the path: «/Applications/Foo.app/Contents/Frameworks/Bar.app/…» is Foo.
pub fn outer_app(command: &str) -> Option<(String, String)> {
    let m = re!(r"^(.*?/([^/]+)\.app)/").captures(command)?;
    Some((m[1].to_string(), m[2].to_string()))
}

pub fn project_of_dir(dir: &str, home: &str) -> String {
    if dir.is_empty() {
        return String::new();
    }
    let mut d = if let Some(rest) = dir.strip_prefix('~') { format!("{home}{rest}") } else { dir.to_string() };
    if let Some(m) = re!(r"^(.*)/\.claude/worktrees/[^/]+").captures(&d) {
        d = m[1].to_string();
    }
    if re!(r"/scratch-workspaces/|/Application Support/Claude/").is_match(&d) {
        return "lavoro in cartella temporanea".into();
    }
    if let Some(m) = re!(r"^(?:/private)?/tmp/claude-\d+/-?(.+?)/[0-9a-f-]{8,}").captures(&d) {
        let t = re!(r"^-?Users-[^-]+-(Projects-)?").replace(&m[1], "").to_string();
        let t = re!(r"^-+").replace(&t, "").to_string();
        return if t.is_empty() { "lavoro temporaneo".into() } else { t };
    }
    if let Some(m) = re!(r"/Projects/([^/]+)").captures(&d) {
        return m[1].to_string();
    }
    if !home.is_empty() && d == home {
        return "cartella personale".into();
    }
    let b = base(&d);
    if b.is_empty() { d.clone() } else { b.to_string() }
}

#[derive(Clone, Debug, Default)]
pub struct Row {
    pub pid: i64,
    pub ppid: i64,
    pub stat: String,
    pub user: String,
    pub etime: String,
    pub command: String,
    pub fp_mb: f64,
    pub resp: i64,
    pub cwd: String,
}

impl Row {
    fn from(v: &Value) -> Row {
        let s = |k: &str| v[k].as_str().unwrap_or("").to_string();
        Row {
            pid: v["pid"].as_i64().unwrap_or(0), ppid: v["ppid"].as_i64().unwrap_or(0), stat: s("stat"), user: s("user"), etime: s("etime"), command: s("command"),
            fp_mb: v["fpMB"].as_f64().unwrap_or(0.0), resp: v["resp"].as_i64().unwrap_or(0), cwd: s("cwd"),
        }
    }
}

pub fn dev_server_kind(command: &str) -> Option<(&'static str, &'static str)> {
    let list: [(&Regex, &str, &str); 6] = [
        (re!(r"node_modules/\.bin/astro|astro\.js|\bastro (dev|preview|build)"), "astro", "server di sviluppo"),
        (re!(r"node_modules/\.bin/vite|\bvite(\.js)?\s+(dev|preview|build|--)|/vite/bin/"), "vite", "server di sviluppo"),
        (re!(r"\bnext(-server| dev| start)|next/dist/bin/next"), "Next.js", "server di sviluppo"),
        (re!(r"webpack(-dev-server)?\s+(serve|dev-server)|webpack-dev-server"), "webpack", "server di sviluppo"),
        (re!(r"-m\s+http\.server|http\.server"), "http.server", "server statico"),
        (re!(r"serve\.mjs|live-server|\bserve\s+(-l|-s|\.|dist|public)"), "serve", "server statico"),
    ];
    list.iter().find(|(r, _, _)| r.is_match(command)).map(|(_, t, w)| (*t, *w))
}

pub fn mcp_name(command: &str) -> String {
    let skip = re!(r"^(node|python\d*|bun|uv|npx|npm|run|exec|tool|uvx|-y|--yes|dlx|bunx|pnpm|-m|--directory|stdio|serve|start)$");
    let generic = re!(r"^(index|server|main|cli|mcp|dist|build|src|bin|lib)$");
    let ext = re!(r"\.(m?js|ts|py)$");
    let mut names: Vec<String> = Vec::new();
    for raw in command.split_whitespace() {
        if raw.starts_with('-') || skip.is_match(base(raw)) {
            continue;
        }
        let comps: Vec<String> = raw.split('/').filter(|x| !x.is_empty()).map(|x| ext.replace(x, "").to_string()).collect();
        if let Some(p) = comps.iter().rev().find(|x| !generic.is_match(x) && !skip.is_match(x)) {
            names.push(p.clone());
        }
    }
    let n = names.iter().find(|x| re!(r"(?i)mcp").is_match(x)).or(names.first()).cloned().unwrap_or_else(|| "sconosciuto".into());
    let n = re!(r"^@[^/]*/").replace(&n, "").to_string();
    let n = re!(r"^mcp-server-|^server-|-mcp-server$|-mcp$|-server$|^mcp-").replace_all(&n, "").to_string();
    if n.is_empty() { "sconosciuto".into() } else { n }
}

pub fn agent_kind(command: &str) -> Option<&'static str> {
    let exe = exe_of(command);
    let is_claude = re!(r"/claude/versions/[^/\s]+$").is_match(exe) || base(exe) == "claude";
    if is_claude {
        return Some(if re!(r"\s(-p|--print)(\s|$)").is_match(command) { "claude-print" } else { "claude" });
    }
    if re!(r"(^|/)codex(\s|$)").is_match(exe) || re!(r"/codex\s+exec\b").is_match(command) {
        return Some(if re!(r"\bexec\b").is_match(command) { "codex-exec" } else { "codex" });
    }
    if re!(r"(^|/)muse(agent)?(\s|$)").is_match(exe) && re!(r"\s(-p|--print|run|exec)\b").is_match(command) {
        return Some("muse-job");
    }
    None
}

/// The human name of a command (the correction of the tray's label()).
pub fn cmd_label(row: &Row, parent: Option<&Row>, cwd_name: &str) -> String {
    let command = row.command.as_str();
    let exe = exe_of(command);
    let b = base(exe);
    if re!(r"/claude/versions/[^/\s]+(\s|$)").is_match(&format!("{exe} ")) || b == "claude" {
        return if parent.is_some_and(|p| p.command.contains("ai-bridge")) { "claude · Topics".into() } else { "claude".into() };
    }
    if let Some(m) = re!(r"^com\.apple\.WebKit\.(\w+)").captures(b) {
        return format!("WebKit · {}", &m[1]);
    }
    if re!(r"(?i)^(node|bun|deno|python\d*(\.\d+)?|Python|ruby|java|npx|tsx|uv|uvx)$").is_match(b) {
        let args: Vec<&str> = command.split_whitespace().skip(1).collect();
        let ext = re!(r"\.(m?[jt]s|py|rb|jar)$");
        let mut what = String::new();
        let mut i = 0;
        while i < args.len() {
            let a = args[i];
            if a == "-m" && i + 1 < args.len() {
                what = args[i + 1].to_string();
                break;
            }
            if ["-c", "-e", "--eval", "-p", "--print"].contains(&a) {
                return format!("{b} · comando inline");
            }
            if a.starts_with('-') {
                if VALUE_OPTS.contains(&a) && !a.contains('=') {
                    i += 1;
                }
                i += 1;
                continue;
            }
            if SUBCOMMANDS.contains(&a) {
                i += 1;
                continue;
            }
            what = a.to_string();
            // a path with spaces, not quoted by ps: joined up to the extension of the script
            if a.starts_with('/') && !ext.is_match(a) {
                let mut acc = a.to_string();
                for arg in args.iter().take((i + 7).min(args.len())).skip(i + 1) {
                    acc = format!("{acc} {arg}");
                    if ext.is_match(arg) {
                        what = acc.clone();
                        break;
                    }
                }
            }
            break;
        }
        let is_file = what.contains('/') || what.contains('\\') || ext.is_match(&what);
        let mut name = if what.is_empty() { String::new() } else if is_file { ext.replace(base(&what), "").to_string() } else { what.clone() };
        if is_file && GENERIC.contains(&name.as_str()) {
            let comps: Vec<&str> = what.split('/').filter(|x| !x.is_empty() && !re!(r"^(dist|bin|src|build|lib|scripts)$").is_match(x) && *x != base(&what)).collect();
            if let Some(l) = comps.last() {
                name = l.to_string();
            }
        }
        if name.is_empty() || (!is_file && GENERIC.contains(&name.as_str())) {
            let pick = [cwd_name, name.as_str(), b].into_iter().find(|s| !s.is_empty()).unwrap_or("").to_string();
            name = pick;
        }
        return format!("{b} · {name}");
    }
    if b.is_empty() { format!("pid {}", row.pid) } else { b.to_string() }
}

/// What the home launchd job of a service is called for a person.
pub fn service_name(label: &str) -> String {
    let fixed: [(&str, &str); 7] = [
        (r"^com\.jarvis\.channels$", "Jarvis · canali e lavori"),
        (r"^com\.jarvis\.router$", "Router Jarvis"),
        (r"^com\.jarvis\.devreap$", "Guardiano dei dev server"),
        (r"^com\.jarvis\.repo-ff$", "Allineamento dei repo"),
        (r"^com\.jarvis\.jcode", "jcode"),
        (r"^com\.jarvis\.browser$", "Browser degli agenti"),
        (r"^com\.jarvis\.(mcp-)?gateway$", "Gateway MCP"),
    ];
    for (p, n) in fixed {
        if Regex::new(p).expect("regex").is_match(label) {
            return n.to_string();
        }
    }
    if let Some(m) = re!(r"^(homebrew\.mxcl|sh\.brew)\.(.+)").captures(label) {
        return cap(&format!("{} (Homebrew)", m[2].replacen('@', " ", 1)));
    }
    let t = re!(r"^(com|ai|io|org|net)\.").replace(label, "").to_string();
    let parts: Vec<&str> = t.split('.').collect();
    let owner = if parts.len() > 1 { parts[0] } else { "" };
    let rest = parts[if owner.is_empty() { 0 } else { 1 }..].join(" ");
    let rest = re!(r"[-_]+").replace_all(&rest, " ").to_string();
    cap(&if !owner.is_empty() && owner != "jarvis" { format!("{owner} · {rest}") } else if rest.is_empty() { label.to_string() } else { rest })
}

fn app_name(n: &str) -> String {
    match n {
        "Topics Host" => "Topics".into(),
        "Claude" => "Claude (app)".into(),
        _ => n.to_string(),
    }
}

/// Hours of use for an app: the same name or one that contains the other (the window name vs the bundle name).
pub fn aw_hours_for(aw: &Map<String, Value>, names: &[&str]) -> f64 {
    let (mut best, mut hit) = (0.0f64, false);
    for n in names.iter().map(|n| n.to_lowercase()).filter(|n| !n.is_empty()) {
        for (k, v) in aw {
            let kk = k.to_lowercase();
            if kk == n || (kk.chars().count().min(n.chars().count()) >= 4 && (kk.starts_with(&n) || n.starts_with(&kk))) {
                best = best.max(v.as_f64().unwrap_or(0.0));
                hit = true;
            }
        }
    }
    if hit { best } else { 0.0 }
}

fn fmt_age(s: Option<f64>) -> String {
    match s {
        None => "?".into(),
        Some(s) if s < 3600.0 => format!("{} min", js_round(s / 60.0).max(1.0) as i64),
        Some(s) if s < 86400.0 => format!("{} h", js_round(s / 3600.0) as i64),
        Some(s) => format!("{} giorni", js_round(s / 86400.0) as i64),
    }
}

#[derive(Clone, Debug, Default)]
struct Head {
    kind: &'static str,
    key: String,
    row: usize,
    gateway: bool,
    script: Option<usize>,
    mcp: Option<String>,
    agent: Option<&'static str>,
    via_topics: bool,
    job: bool,
    dev: Option<(&'static str, &'static str)>,
    app: Option<(String, String)>,
}

struct Unit {
    head: Head,
    resp: Option<Head>,
    rows: Vec<usize>,
}

struct Script {
    process_id: String,
    script_name: String,
    command: String,
    pid: i64,
    pid_lstart: String,
    started_at: String,
    status: String,
    topic_id: Option<String>,
    session_key: Option<String>,
}

fn s_of(v: &Value, k: &str) -> String {
    v[k].as_str().unwrap_or("").to_string()
}

fn num_map<T>(v: &Value, f: impl Fn(&Value) -> Option<T>) -> HashMap<i64, T> {
    v.as_object().map(|o| o.iter().filter_map(|(k, x)| Some((k.parse::<i64>().ok()?, f(x)?))).collect()).unwrap_or_default()
}

/// `buildCensus(input)`: the input is the JSON of the Node module (`now`, `home`, `me`, `procs`, `launchd`, …).
pub fn build(input: &Value) -> Value {
    let home = s_of(input, "home");
    let me = s_of(input, "me");
    let now = input["now"].as_f64().unwrap_or(0.0);
    let conns_unknown = input["connsUnknown"].as_bool().unwrap_or(false);
    let rows_all: Vec<Row> = input["procs"].as_array().map(|a| a.iter().map(Row::from).filter(|r| r.pid > 0).collect()).unwrap_or_default();
    let zombies = rows_all.iter().filter(|r| r.stat.contains('Z')).count();
    let alive: Vec<Row> = rows_all.into_iter().filter(|r| !r.stat.contains('Z')).collect();
    let by_pid: HashMap<i64, usize> = alive.iter().enumerate().map(|(i, r)| (r.pid, i)).collect();
    let gone: HashSet<i64> = input["cwdGone"].as_array().map(|a| a.iter().filter_map(Value::as_i64).collect()).unwrap_or_default();
    let launchd: Vec<&Value> = input["launchd"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    let mut launch_by_pid: HashMap<i64, &Value> = HashMap::new();
    for l in &launchd {
        let Some(pid) = l["pid"].as_i64().filter(|p| *p != 0) else { continue };
        if re!(r"^(application\.|anonymous\.|UIKitApplication|\d)").is_match(l["label"].as_str().unwrap_or("")) {
            continue;
        }
        launch_by_pid.insert(pid, l);
    }
    let sessions: Vec<&Value> = input["sessions"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    let sess_by_pid: HashMap<i64, &Value> = sessions.iter().filter_map(|s| Some((s["pid"].as_i64()?, *s))).collect();
    let live_session_ids: HashSet<String> = sessions.iter().filter_map(|s| s["sessionId"].as_str().filter(|x| !x.is_empty()).map(String::from)).collect();
    let session_dirs: Vec<String> = sessions.iter().filter_map(|s| s["cwd"].as_str().filter(|x| !x.is_empty()).map(String::from)).collect();
    let scripts: Vec<Script> = input["topicsScripts"].as_array().map(|a| a.iter().map(|s| Script {
        process_id: s_of(s, "processId"), script_name: s_of(s, "scriptName"), command: s_of(s, "command"), pid: s["pid"].as_i64().unwrap_or(0),
        pid_lstart: s_of(s, "pidLstart"), started_at: s_of(s, "startedAt"), status: s_of(s, "status"), topic_id: s["topicId"].as_str().map(String::from), session_key: s["sessionKey"].as_str().map(String::from),
    }).collect()).unwrap_or_default();
    let titles = &input["topicTitles"];
    let conns: HashMap<i64, i64> = num_map(&input["conns"], Value::as_i64);
    let ports: HashMap<i64, Vec<i64>> = num_map(&input["ports"], |v| v.as_array().map(|a| a.iter().filter_map(Value::as_i64).collect()));
    let quiet: HashMap<i64, i64> = num_map(&input["quietStreak"], Value::as_i64);
    let gpu: HashMap<i64, f64> = num_map(&input["gpu"], Value::as_f64);
    let net: HashMap<i64, (f64, f64)> = num_map(&input["net"], |v| Some((v[0].as_f64().unwrap_or(0.0), v[1].as_f64().unwrap_or(0.0))));
    let window = input["gpuNetWindowS"].as_f64();
    // an empty reading is no reading: ActivityWatch with nothing to say is not «never used»
    let aw = input["awHours"].as_object().filter(|m| !m.is_empty());
    // CPU time average over the window, by pid: absent input (the Node shape) adds no field, `null` is «not measured»
    let cpu_asked = input.get("cpu").is_some();
    let cpu: Option<HashMap<i64, f64>> = input["cpu"].is_object().then(|| num_map(&input["cpu"], Value::as_f64));
    let login_set: HashSet<String> = input["loginItems"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_lowercase)).collect()).unwrap_or_default();

    // a Topics command counts only while the pid is still the same one. What the kernel of a Mac holds
    // («seconds:microseconds») says when it was born. Otherwise its row does, in UTC: `pidLstart` is then a mark
    // that is no date, or the local date of an older server. A preview has its row only once its page is up.
    let mut script_by_pid: HashMap<i64, usize> = HashMap::new();
    let mut script_closed: HashMap<i64, usize> = HashMap::new();
    for (i, s) in scripts.iter().enumerate() {
        let Some(&r) = by_pid.get(&s.pid) else { continue };
        let row = hub_core::datep::date_parse(&s.started_at);
        // With no `pidLstart` the row was written of a process that already ran: its time says nothing.
        let kernel = s.pid_lstart.split_once(':').filter(|(_, micros)| micros.parse::<u32>().is_ok()).and_then(|(seconds, _)| seconds.parse::<f64>().ok());
        let born = if let Some(seconds) = kernel { seconds * 1000.0 } else if row.is_finite() && !s.pid_lstart.is_empty() { row } else { hub_core::datep::date_parse(&s.pid_lstart) };
        let age = etime_seconds(&alive[r].etime);
        if let (true, Some(a)) = (born.is_finite(), age) {
            if (now - a * 1000.0 - born).abs() > 120_000.0 {
                continue;
            }
        }
        if s.status.is_empty() || s.status == "running" { script_by_pid.insert(s.pid, i); } else { script_closed.insert(s.pid, i); }
    }

    let parent_of = |r: usize| -> Option<usize> { if alive[r].ppid > 1 { by_pid.get(&alive[r].ppid).copied() } else { None } };
    let system_path = |r: usize| SYSTEM_PREFIX.iter().any(|p| alive[r].command.starts_with(p)) && !alive[r].command.contains("/Library/Application Support/");
    let gateway_row = |r: usize| {
        launch_by_pid.get(&alive[r].pid).is_some_and(|l| l["label"] == "com.jarvis.channels")
            || (re!(r"/jarvis-channels\s+run(\s|$)").is_match(&alive[r].command) && !launch_by_pid.contains_key(&alive[r].pid))
    };
    let gateway_internal = |c: &str| c.contains("/Application Support/jarvis-channels/") && !re!(r"/jarvis-channels/jarvis-channels\s").is_match(c);

    let mut head_memo: HashMap<usize, Option<Head>> = HashMap::new();
    let head_of = |r: usize, memo: &mut HashMap<usize, Option<Head>>| -> Option<Head> {
        if let Some(h) = memo.get(&r) {
            return h.clone();
        }
        let row = &alive[r];
        let c = row.command.as_str();
        let p = parent_of(r);
        let h = (|| {
            if gateway_row(r) {
                let label = launch_by_pid.get(&row.pid).and_then(|l| l["label"].as_str()).unwrap_or("com.jarvis.channels");
                return Some(Head { kind: "servizio", key: format!("launchd:{label}"), row: r, gateway: true, ..Default::default() });
            }
            if let Some(&si) = script_by_pid.get(&row.pid) {
                return Some(Head { kind: "lavoro", key: format!("topics:{}", scripts[si].process_id), row: r, script: Some(si), ..Default::default() });
            }
            if let Some(ak) = agent_kind(c) {
                let via = p.is_some_and(|p| alive[p].command.contains("ai-bridge"));
                let job = (ak == "claude-print" && !via) || ak == "codex-exec" || ak == "muse-job";
                return Some(Head { kind: if job { "lavoro" } else { "sessione" }, key: format!("agent:{}", row.pid), row: r, agent: Some(ak), via_topics: via, ..Default::default() });
            }
            if p.is_some_and(|p| gateway_row(p)) && !gateway_internal(c) {
                return Some(Head { kind: "lavoro", key: format!("job:{}", row.pid), row: r, job: true, ..Default::default() });
            }
            // prima del dev server: un vite o un next tenuto su da launchd ha un padrone, e chiuso a mano riparte
            if let Some(l) = launch_by_pid.get(&row.pid) {
                let label = l["label"].as_str().unwrap_or("");
                if !label.starts_with("com.apple.") {
                    return Some(Head { kind: "servizio", key: format!("launchd:{label}"), row: r, ..Default::default() });
                }
            }
            let dk = dev_server_kind(c);
            if let Some(dk) = dk {
                if !c.contains(".app/Contents/") || re!(r"/Python\.app/Contents/MacOS/Python\b").is_match(c) {
                    return if p.is_some_and(|p| dev_server_kind(&alive[p].command).is_some() && agent_kind(&alive[p].command).is_none()) {
                        None
                    } else {
                        Some(Head { kind: "devserver", key: format!("dev:{}", row.pid), row: r, dev: Some(dk), ..Default::default() })
                    };
                }
            }
            if let Some(app) = outer_app(c) {
                let apple_system = system_path(r) && !re!(r"^/System/(Applications|Volumes/Preboot/Cryptexes/App)/").is_match(c);
                if c.contains(".app/Contents/") && !apple_system {
                    let top = match p {
                        None => true,
                        Some(p) => alive[p].ppid <= 1 || outer_app(&alive[p].command).is_some() || launch_by_pid.contains_key(&alive[p].pid) || alive[p].pid == 1,
                    };
                    if top {
                        return Some(Head { kind: "app", key: format!("app:{}", app.0), row: r, app: Some(app), ..Default::default() });
                    }
                }
            }
            None
        })();
        memo.insert(r, h.clone());
        h
    };

    // from the process up to the first root; with no root, the last ancestor (the root of the tree)
    let mut head_cache: HashMap<usize, (Option<Head>, usize)> = HashMap::new();
    let mut head_for = |r: usize, memo: &mut HashMap<usize, Option<Head>>| -> (Option<Head>, usize) {
        if let Some(x) = head_cache.get(&r) {
            return x.clone();
        }
        let (mut cur, mut last) = (Some(r), r);
        let mut found: Option<Head> = None;
        for _ in 0..60 {
            let Some(c) = cur else { break };
            last = c;
            if let Some(h) = head_of(c, memo) {
                found = Some(Head { row: c, ..h });
                break;
            }
            cur = parent_of(c);
        }
        let out = (found, last);
        head_cache.insert(r, out.clone());
        out
    };

    let mine = |r: usize| me.is_empty() || alive[r].user == me;
    let mut unit_index: HashMap<String, usize> = HashMap::new();
    let mut units: Vec<Unit> = Vec::new();
    for r in 0..alive.len() {
        let (found, root) = head_for(r, &mut head_memo);
        let (key, head, resp);
        if let Some(h) = found {
            key = h.key.clone();
            head = h;
            resp = None;
        } else if !mine(r) {
            key = "macos".to_string();
            head = Head { kind: "macos", key: key.clone(), row: r, ..Default::default() };
            resp = None;
        } else {
            // respHead: the unit of the process macOS says is responsible for this one
            let rp = alive[r].resp;
            let rh: Option<Head> = if rp != 0 && rp != alive[r].pid {
                by_pid.get(&rp).copied().map(|t| {
                    let (f, rt) = head_for(t, &mut head_memo);
                    f.unwrap_or(Head { kind: "altro", key: format!("orphan:{}", alive[rt].pid), row: rt, ..Default::default() })
                })
            } else {
                None
            };
            let rh_anon = rh.as_ref().is_some_and(|h| h.kind == "altro");
            let _ = rh_anon;
            if rh.as_ref().is_some_and(|h| h.kind == "app") && dev_server_kind(&alive[root].command).is_none() {
                let h = rh.clone().unwrap();
                key = h.key.clone();
                head = h;
                resp = None;
            } else if system_path(root) {
                key = "macos".to_string();
                head = Head { kind: "macos", key: key.clone(), row: r, ..Default::default() };
                resp = None;
            } else {
                key = format!("orphan:{}", alive[root].pid);
                head = Head { kind: "orphan", key: key.clone(), row: root, ..Default::default() };
                resp = rh;
            }
        }
        let ui = *unit_index.entry(key).or_insert_with(|| {
            units.push(Unit { head, resp, rows: vec![] });
            units.len() - 1
        });
        units[ui].rows.push(r);
    }

    // ---- description of every unit ----
    let row_cwd = |r: usize| -> String {
        if !alive[r].cwd.is_empty() {
            return alive[r].cwd.clone();
        }
        sess_by_pid.get(&alive[r].pid).and_then(|s| s["cwd"].as_str()).unwrap_or("").to_string()
    };
    let dir_name = |d: &str| project_of_dir(d, &home);
    let age = |u: &Unit| u.rows.iter().map(|&r| etime_seconds(&alive[r].etime).unwrap_or(0.0)).fold(0.0f64, f64::max);
    let conns_of = |u: &Unit| u.rows.iter().map(|&r| conns.get(&alive[r].pid).copied().unwrap_or(0)).sum::<i64>();
    let ports_of = |u: &Unit| {
        let mut v: Vec<i64> = Vec::new();
        for &r in &u.rows {
            for p in ports.get(&alive[r].pid).into_iter().flatten() {
                if !v.contains(p) {
                    v.push(*p);
                }
            }
        }
        v.retain(|x| *x < 49152 && *x != 9229);
        v.sort();
        v.truncate(3);
        v
    };

    let describe_owner = |h: &Head, row: usize, memo: &mut HashMap<usize, Option<Head>>| -> Value {
        let _ = memo;
        let r = &alive[row];
        let kind = h.kind;
        if kind == "sessione" || (kind == "lavoro" && h.agent.is_some()) {
            let t = row_cwd(row);
            let title = if t.is_empty() { String::new() } else { dir_name(&t) };
            let sid = sess_by_pid.get(&r.pid).and_then(|s| s["sessionId"].as_str()).map(String::from).unwrap_or_else(|| r.pid.to_string());
            return json!({ "kind": "sessione", "label": format!("{} · {}", if h.via_topics { "Claude in Topics" } else { "Claude" }, if title.is_empty() { "senza cartella" } else { &title }), "ref": sid });
        }
        if kind == "lavoro" {
            if let Some(si) = h.script {
                let s = &scripts[si];
                let label = s.topic_id.as_deref().and_then(|t| titles[t].as_str()).map(String::from).or(s.session_key.clone()).unwrap_or_else(|| "comando di Topics".into());
                return json!({ "kind": "card", "label": label, "ref": s.topic_id });
            }
        }
        if h.gateway {
            return json!({ "kind": "gateway", "label": "Jarvis · canali e lavori", "ref": r.pid });
        }
        if kind == "servizio" {
            return json!({ "kind": "launchd", "label": h.key.trim_start_matches("launchd:"), "ref": r.pid });
        }
        if kind == "app" {
            let (bundle, name) = h.app.clone().unwrap_or_default();
            return json!({ "kind": "app", "label": app_name(&name), "ref": bundle });
        }
        if kind == "mcp" {
            return json!({ "kind": "gateway", "label": "gateway MCP", "ref": r.pid });
        }
        let parent = parent_of(row).map(|p| &alive[p]);
        json!({ "kind": "processo", "label": cmd_label(r, parent, ""), "ref": r.pid })
    };
    let owner_of_head = |h: &Head, resp: Option<&Head>, memo: &mut HashMap<usize, Option<Head>>| -> Option<Value> {
        let mut cur = parent_of(h.row);
        for _ in 0..60 {
            let Some(c) = cur else { break };
            if let Some(hh) = head_of(c, memo) {
                return Some(describe_owner(&hh, c, memo));
            }
            cur = parent_of(c);
        }
        if let Some(rs) = resp {
            if rs.kind != "altro" {
                return Some(describe_owner(rs, rs.row, memo));
            }
        }
        None
    };

    let resto_verdict = |u: &Unit, owner: &Option<Value>, root_head: &Head| -> (bool, Vec<String>, Vec<String>) {
        let root = root_head.row;
        let rr = &alive[root];
        let (mut why, mut block): (Vec<String>, Vec<String>) = (vec![], vec![]);
        if !mine(root) {
            block.push("non è tuo".into());
        }
        if rr.ppid > 1 && by_pid.contains_key(&rr.ppid) {
            block.push("è figlio di un processo vivo, non orfano".into());
        }
        if let Some(o) = owner {
            if o["kind"] != "app" {
                block.push(format!("padrone vivo: {}", o["label"].as_str().unwrap_or("")));
            }
        }
        if conns_unknown {
            block.push("connessioni non lette".into());
        }
        let a = age(u);
        if a < RESTO_MIN_AGE_S {
            block.push(format!("età {} min, servono 120", js_round(a / 60.0) as i64));
        }
        let c = conns_of(u);
        if c > 0 {
            block.push(format!("{} {}", c, if c == 1 { "connessione attiva" } else { "connessioni attive" }));
        }
        let q = quiet.get(&rr.pid).copied().unwrap_or(0);
        if q < RESTO_MIN_PASSES {
            block.push(format!("fermo da {q} passate su {RESTO_MIN_PASSES}"));
        }
        let cwd = row_cwd(root);
        let closed = script_closed.contains_key(&rr.pid) || u.rows.iter().any(|&r| script_closed.contains_key(&alive[r].pid));
        if gone.contains(&rr.pid) || u.rows.iter().any(|&r| gone.contains(&alive[r].pid)) {
            why.push("cartella cancellata".into());
        }
        if rr.resp != 0 && rr.resp != rr.pid && !by_pid.contains_key(&rr.resp) {
            why.push("pid responsabile morto".into());
        }
        if closed {
            why.push("comando di Topics chiuso".into());
        }
        if let Some(m) = re!(r"^(?:/private)?/tmp/claude-\d+/").find(&cwd) {
            let _ = m;
            let sid = re!(r"[0-9a-f]{8}-[0-9a-f-]{27}").find(&cwd).map(|x| x.as_str().to_string());
            if sid.as_ref().is_none_or(|s| !live_session_ids.contains(s)) {
                why.push("cartella temporanea di una sessione chiusa".into());
            }
        }
        let srv = u.rows.iter().find_map(|&r| dev_server_kind(&alive[r].command));
        if let (Some(srv), false) = (srv, cwd.is_empty()) {
            let proj = project_of_dir(&cwd, &home);
            let owned = session_dirs.iter().any(|d| {
                *d == cwd || (*d != home && d != "/" && (d.starts_with(&format!("{cwd}/")) || cwd.starts_with(&format!("{d}/")))) || (!proj.is_empty() && project_of_dir(d, &home) == proj)
            });
            if !owned {
                why.push(if srv.1 == "server statico" { "server statico senza sessione nel progetto".into() } else { "dev server senza sessione nel progetto".into() });
            }
        }
        if why.is_empty() {
            block.push("nessun segnale che il padrone sia finito".into());
        }
        (block.is_empty(), why, block)
    };

    struct Out {
        v: Map<String, Value>,
        cwd: String,
        mem: f64,
        age_s: Option<f64>,
        gateway: bool,
        owner_gateway: bool,
        is_mcp: bool,
        n: usize,
        net: (f64, f64),
    }
    let measured = window.is_some();
    let mut out: Vec<Out> = Vec::new();
    for u in &units {
        let h = &u.head;
        let mem = js_round(u.rows.iter().map(|&r| alive[r].fp_mb).sum());
        let gpu_pct = if measured { Some(js_round(u.rows.iter().map(|&r| gpu.get(&alive[r].pid).copied().unwrap_or(0.0)).sum::<f64>() * 10.0) / 10.0).map(|x| x.min(100.0)) } else { None };
        let net_in = if measured { Some(js_round(u.rows.iter().map(|&r| net.get(&alive[r].pid).map_or(0.0, |x| x.0)).sum())) } else { None };
        let net_out = if measured { Some(js_round(u.rows.iter().map(|&r| net.get(&alive[r].pid).map_or(0.0, |x| x.1)).sum())) } else { None };
        let root = h.row;
        let cwd = { let c = row_cwd(root); if c.is_empty() { u.rows.iter().map(|&r| row_cwd(r)).find(|c| !c.is_empty()).unwrap_or_default() } else { c } };
        let proj = if cwd.is_empty() { String::new() } else { dir_name(&cwd) };
        let mut typ = h.kind;
        let (mut name, owner, returns, use_v): (String, Option<Value>, String, Value);
        let mut extra = Map::new();
        let a_s = age(u);
        let proj_or = |s: &str| if proj.is_empty() { s.to_string() } else { proj.clone() };
        let clients_text = |c: i64, one: &str, many: &str, none: &str| if c > 0 { format!("{c} {}", if c == 1 { one } else { many }) } else { none.to_string() };
        match typ {
            "macos" => {
                name = "macOS".into();
                returns = "lo gestisce macOS".into();
                owner = Some(json!({ "kind": "sistema", "label": "macOS" }));
                use_v = json!({});
            }
            "app" => {
                let (bundle, aname) = h.app.clone().unwrap_or_default();
                name = app_name(&aname);
                let pids: Vec<i64> = u.rows.iter().map(|&r| alive[r].pid).collect();
                let l = launchd.iter().find(|x| x["pid"].as_i64().is_some_and(|p| p != 0 && pids.contains(&p)) && x["label"].as_str().is_some_and(|s| !s.is_empty()));
                let login = login_set.contains(&aname.to_lowercase()) || login_set.contains(&name.to_lowercase());
                owner = Some(if login { json!({ "kind": "login", "label": "elemento di login" }) } else if let Some(l) = l { json!({ "kind": "launchd", "label": l["label"] }) } else { json!({ "kind": "utente", "label": "la apri tu" }) });
                returns = if login { "riparte al login" } else if l.is_some_and(|l| l["keepAlive"].as_bool().unwrap_or(false)) { "riparte da sola se si chiude" } else { "la riapri tu" }.into();
                let hrs = aw.map(|aw| aw_hours_for(aw, &[&aname, &name]));
                use_v = json!({ "hours14d": hrs.map(num), "text": match hrs { None => "uso non misurato".to_string(), Some(h) if h < 0.05 => "nessun tempo in primo piano in 14 giorni".into(), Some(h) => format!("usata {} h in 14 giorni", (js_round(h * 10.0) / 10.0).to_string().replace('.', ",")) } });
                extra.insert("bundle".into(), json!(bundle));
            }
            "servizio" => {
                let label = h.key.trim_start_matches("launchd:").to_string();
                let l = launchd.iter().find(|x| x["label"] == label.as_str()).copied().cloned().unwrap_or(json!({}));
                name = service_name(&label);
                owner = Some(json!({ "kind": "launchd", "label": label }));
                let interval = l["interval"].as_f64().unwrap_or(0.0);
                returns = if l["keepAlive"].as_bool().unwrap_or(false) { "riparte da solo se si ferma".into() }
                    else if l["sockets"].as_bool().unwrap_or(false) { "parte a richiesta".into() }
                    else if interval > 0.0 { format!("riparte ogni {}", if interval >= 60.0 { format!("{} min", js_round(interval / 60.0) as i64) } else { format!("{} s", num(interval)) }) }
                    else if l["runAtLoad"].as_bool().unwrap_or(false) { "riparte al login".into() }
                    else { "lo lancia chi lo chiama".into() };
                let c = conns_of(u);
                use_v = json!({ "clients": c, "text": if c > 0 { format!("{c} connession{} attiv{}", if c == 1 { "e" } else { "i" }, if c == 1 { "a" } else { "e" }) } else { "nessun client adesso".into() } });
                extra.insert("label".into(), json!(label));
                extra.insert("gateway".into(), json!(h.gateway));
                if dev_server_kind(&alive[root].command).is_some() {
                    extra.insert("ports".into(), json!(ports_of(u)));
                }
            }
            "sessione" => {
                let o = owner_of_head(h, None, &mut head_memo);
                let agent = h.agent.unwrap_or("");
                name = format!("{} · {}", if h.via_topics { "Claude in Topics" } else if agent.starts_with("codex") { "Codex" } else { "Claude" }, if proj.is_empty() { "senza cartella" } else { &proj });
                owner = Some(o.unwrap_or(json!({ "kind": "terminale", "label": "terminale" })));
                returns = "non torna da sola".into();
                use_v = json!({ "text": format!("aperta da {}", fmt_age(Some(a_s))) });
                extra.insert("sessionId".into(), sess_by_pid.get(&alive[root].pid).and_then(|s| s["sessionId"].as_str()).map_or(Value::Null, |s| json!(s)));
                extra.insert("cwd".into(), json!(cwd));
            }
            "lavoro" => {
                if let Some(si) = h.script {
                    let s = &scripts[si];
                    let sname = if !s.script_name.is_empty() { &s.script_name } else { &s.command };
                    let flat = re!(r"\s+").replace_all(sname, " ").to_string();
                    name = format!("Comando di Topics · {}", flat.chars().take(60).collect::<String>());
                    let label = s.topic_id.as_deref().and_then(|t| titles[t].as_str()).map(String::from).or(s.session_key.clone()).unwrap_or_else(|| "topic".into());
                    owner = Some(json!({ "kind": "card", "label": label, "ref": s.topic_id }));
                    returns = "non torna".into();
                    extra.insert("processId".into(), json!(s.process_id));
                } else if h.job {
                    let cron = re!(r"cron-clean\s+(.+?)\s+(?:sh -lc|bash|/|python)").captures(&alive[root].command).map(|m| m[1].to_string());
                    name = match &cron {
                        Some(c) => format!("Lavoro pianificato · {c}"),
                        None => format!("Lavoro di Jarvis · {}", cmd_label(&alive[root], parent_of(root).map(|p| &alive[p]), &proj)),
                    };
                    owner = Some(owner_of_head(h, None, &mut head_memo).unwrap_or(Value::Null));
                    returns = if cron.is_some() { "torna alla prossima pianificazione" } else { "finisce da solo" }.into();
                } else {
                    let o = owner_of_head(h, None, &mut head_memo);
                    let agent = h.agent.unwrap_or("");
                    let p = proj_or("lavoro");
                    name = if agent == "codex-exec" { format!("Codex · {p}") } else if agent == "muse-job" { format!("Muse · {p}") } else { format!("Claude in background · {p}") };
                    owner = Some(o.unwrap_or(json!({ "kind": "terminale", "label": "terminale" })));
                    returns = "finisce da solo".into();
                }
                use_v = json!({ "text": format!("in corso da {}", fmt_age(Some(a_s))) });
            }
            "mcp" => {
                let m = h.mcp.clone().unwrap_or_default();
                name = format!("MCP {m}");
                owner = Some(json!({ "kind": "gateway", "label": "gateway MCP" }));
                let calls = input["mcpCalls"][&m].as_i64();
                returns = "torna da solo alla prossima chiamata".into();
                use_v = json!({ "calls": calls, "clients": conns_of(u), "text": match calls { None => "chiamate non lette".to_string(), Some(0) => "nessuna chiamata nel log del gateway".into(), Some(c) => format!("{c} chiamat{} nel log del gateway", if c == 1 { "a" } else { "e" }) } });
                extra.insert("mcp".into(), json!(m));
            }
            "devserver" => {
                let pt = ports_of(u);
                let dev = h.dev.unwrap_or(("", ""));
                let resp_head = {
                    let rp = alive[root].resp;
                    if rp != 0 && rp != alive[root].pid {
                        by_pid.get(&rp).copied().map(|t| {
                            let (f, rt) = head_for(t, &mut head_memo);
                            f.unwrap_or(Head { kind: "altro", key: format!("orphan:{}", alive[rt].pid), row: rt, ..Default::default() })
                        })
                    } else {
                        None
                    }
                };
                let o = owner_of_head(h, resp_head.as_ref(), &mut head_memo);
                name = format!("{} · {}{}{}", cap(dev.1), dev.0, if pt.is_empty() { String::new() } else { format!(" :{}", pt.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(" :")) }, if proj.is_empty() { String::new() } else { format!(" · {proj}") });
                owner = Some(o.clone().unwrap_or(json!({ "kind": "nessuno", "label": "nessun padrone" })));
                returns = "si rilancia a mano".into();
                let c = conns_of(u);
                use_v = json!({ "clients": c, "text": clients_text(c, "client collegato", "client collegati", "nessun client collegato") });
                extra.insert("ports".into(), json!(pt));
                extra.insert("cwd".into(), json!(cwd));
                if o.as_ref().is_none_or(|o| o["kind"] == "app") {
                    let (resto, why, block) = resto_verdict(u, &o, &Head { kind: "orphan", row: root, ..h.clone() });
                    if resto {
                        typ = "resto";
                        name = format!("Resto · {name}");
                        extra.insert("why".into(), json!(why));
                    } else {
                        extra.insert("restoBlock".into(), json!(block));
                    }
                }
            }
            _ => {
                let resp = u.resp.as_ref();
                let o = owner_of_head(h, resp, &mut head_memo);
                let (resto, why, block) = resto_verdict(u, &o, h);
                typ = if resto { "resto" } else { "altro" };
                let lab = cmd_label(&alive[root], parent_of(root).map(|p| &alive[p]), &proj);
                name = if resto { format!("Resto · {lab}{}", if proj.is_empty() { String::new() } else { format!(" · {proj}") }) } else { format!("{lab}{}", if !proj.is_empty() && !lab.contains(&proj) { format!(" · {proj}") } else { String::new() }) };
                owner = Some(o.unwrap_or(json!({ "kind": "nessuno", "label": "nessun padrone" })));
                returns = "non torna da sola".into();
                let c = conns_of(u);
                use_v = json!({ "clients": c, "text": if c > 0 { format!("{c} connession{} attiv{}", if c == 1 { "e" } else { "i" }, if c == 1 { "a" } else { "e" }) } else { "nessuna connessione".into() } });
                extra.insert("cwd".into(), json!(cwd));
                if resto { extra.insert("why".into(), json!(why)); } else { extra.insert("restoBlock".into(), json!(block)); }
            }
        }
        let id = if let Some(rest) = h.key.strip_prefix("orphan:") { format!("{}{}", if typ == "resto" { "resto:" } else { "altro:" }, rest) } else { h.key.clone() };
        let mut v = Map::new();
        v.insert("id".into(), json!(id));
        v.insert("name".into(), json!(name));
        v.insert("type".into(), json!(typ));
        v.insert("owner".into(), owner.clone().unwrap_or(Value::Null));
        let age_s = if typ == "macos" { None } else { Some(a_s) };
        v.insert("ageS".into(), age_s.map_or(Value::Null, num));
        v.insert("use".into(), use_v);
        v.insert("returns".into(), json!(returns));
        v.insert("verb".into(), verb(typ).map_or(Value::Null, |x| json!(x)));
        v.insert("closable".into(), json!(verb(typ).is_some()));
        v.insert("memMB".into(), num(mem));
        v.insert("gpuPct".into(), gpu_pct.map_or(Value::Null, num));
        v.insert("netInBps".into(), net_in.map_or(Value::Null, num));
        v.insert("netOutBps".into(), net_out.map_or(Value::Null, num));
        v.insert("n".into(), json!(u.rows.len()));
        v.insert("pids".into(), json!(u.rows.iter().map(|&r| alive[r].pid).collect::<Vec<_>>()));
        if cpu_asked {
            let pct = cpu.as_ref().map(|c| js_round(u.rows.iter().map(|&r| c.get(&alive[r].pid).copied().unwrap_or(0.0)).sum::<f64>() * 10.0) / 10.0);
            v.insert("cpuPct".into(), pct.map_or(Value::Null, num));
            v.insert("cpuText".into(), json!(pct.map_or("CPU non misurata".to_string(), |p| format!("{}% di un core", p.to_string().replace('.', ",")))));
        }
        for (k, x) in extra {
            v.insert(k, x);
        }
        out.push(Out { v, cwd, mem, age_s, gateway: h.gateway, owner_gateway: owner.as_ref().is_some_and(|o| o["kind"] == "gateway"), is_mcp: typ == "mcp", n: u.rows.len(), net: (net_in.unwrap_or(0.0), net_out.unwrap_or(0.0)) });
    }
    tell_apart(&mut out.iter_mut().map(|o| (&mut o.v, o.cwd.as_str(), o.age_s)).collect::<Vec<_>>());
    out.sort_by(|a, b| b.mem.partial_cmp(&a.mem).unwrap_or(std::cmp::Ordering::Equal));

    let mut by_type: Map<String, Value> = Map::new();
    let mut tallies: Vec<(String, i64, i64, f64)> = Vec::new();
    for o in &out {
        let t = o.v["type"].as_str().unwrap_or("").to_string();
        match tallies.iter_mut().find(|x| x.0 == t) {
            Some(x) => { x.1 += 1; x.2 += o.n as i64; x.3 += o.mem; }
            None => tallies.push((t, 1, o.n as i64, o.mem)),
        }
    }
    for (t, n, procs, mem) in tallies {
        by_type.insert(t, json!({ "n": n, "procs": procs, "memMB": num(mem) }));
    }
    let gateway_mb: f64 = out.iter().filter(|o| o.gateway).map(|o| o.mem).sum();
    let jobs: Vec<&Out> = out.iter().filter(|o| o.owner_gateway && !o.is_mcp && !o.gateway).collect();
    let jobs_mb: f64 = jobs.iter().map(|o| o.mem).sum();
    let all_mem = js_round(alive.iter().map(|r| r.fp_mb).sum());
    let mut census = json!({
        "at": num(now),
        "units": out.iter().map(|o| Value::Object(o.v.clone())).collect::<Vec<_>>(),
        "summary": {
            "processes": alive.len(), "zombies": zombies, "units": out.len(), "memMB": num(all_mem), "byType": Value::Object(by_type),
            "gpuNetWindowS": window.map_or(Value::Null, |w| num(js_round(w))),
            "netInBps": if window.is_some() { num(out.iter().map(|o| o.net.0).sum()) } else { Value::Null },
            "netOutBps": if window.is_some() { num(out.iter().map(|o| o.net.1).sum()) } else { Value::Null },
            "jarvis": { "gatewayMB": num(gateway_mb), "jobsMB": num(jobs_mb), "totalMB": num(gateway_mb + jobs_mb), "jobs": jobs.len() },
        },
    });
    if cpu_asked {
        census["summary"]["cpuWindowS"] = input["cpuWindowS"].as_f64().map_or(Value::Null, |w| num(js_round(w)));
    }
    census
}

/// Where a unit works (worktree, subfolder) for the units that share a name.
fn where_of(cwd: &str, proj: &str) -> String {
    if cwd.is_empty() {
        return String::new();
    }
    if let Some(m) = re!(r"/\.claude/worktrees/([^/]+)").captures(cwd).or_else(|| re!(r"/\.topics/worktrees/[^/]+/([^/]+)").captures(cwd)) {
        return re!(r"-[0-9a-f]{6}$").replace(&m[1], "").to_string();
    }
    if let Some(m) = re!(r"/(scratch-(\d{4})-(\d\d)-(\d\d))[^/]*$").captures(cwd) {
        return format!("prova del {}/{}", &m[4], &m[3]);
    }
    let w = match re!(r"/Projects/[^/]+/(.+)$").captures(cwd) {
        Some(m) => m[1].split('/').take(3).collect::<Vec<_>>().join("/"),
        None => base(cwd).to_string(),
    };
    if w.is_empty() || w == proj {
        String::new()
    } else if w.chars().count() > 28 {
        format!("{}…", w.chars().take(27).collect::<String>())
    } else {
        w
    }
}

/// Units with the same name are told apart by what really separates them: where they work and for how long.
fn tell_apart(units: &mut [(&mut Map<String, Value>, &str, Option<f64>)]) {
    let mut groups: Vec<(String, Vec<usize>)> = Vec::new();
    for (i, (v, _, _)) in units.iter().enumerate() {
        if v["type"] == "macos" {
            continue;
        }
        let n = v["name"].as_str().unwrap_or("").to_string();
        match groups.iter_mut().find(|g| g.0 == n) {
            Some(g) => g.1.push(i),
            None => groups.push((n, vec![i])),
        }
    }
    for (_, idx) in groups {
        if idx.len() < 2 {
            continue;
        }
        let wh: Vec<String> = idx.iter().map(|&i| where_of(units[i].1, units[i].0["name"].as_str().unwrap_or("").rsplit(" · ").next().unwrap_or(""))).collect();
        let wn: Vec<String> = idx.iter().map(|&i| units[i].2.map_or(String::new(), |a| format!("da {}", fmt_age(Some(a))))).collect();
        let join = |a: &str, b: &str| [a, b].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · ");
        let tries: [Vec<String>; 3] = [wh.clone(), wn.clone(), (0..idx.len()).map(|k| join(&wh[k], &wn[k])).collect()];
        let pick = tries.iter().find(|t| t.iter().collect::<HashSet<_>>().len() == idx.len()).unwrap_or(&tries[2]);
        let mut seen: HashMap<String, usize> = HashMap::new();
        for (k, &i) in idx.iter().enumerate() {
            let tail = pick[k].clone();
            let n = seen.entry(tail.clone()).or_insert(0);
            *n += 1;
            let cur = units[i].0["name"].as_str().unwrap_or("").to_string();
            let nm = format!("{}{}", join(&cur, &tail), if *n > 1 { format!(" ({n})") } else { String::new() });
            units[i].0.insert("name".into(), json!(nm));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> Value {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/procs-census").join(name);
        serde_json::from_str(&std::fs::read_to_string(p).expect("fixture")).expect("json")
    }

    /// The scenario of `test/procs-census.test.mjs` (one unit per type, orphans with different requisites, a gateway with
    /// its jobs): the units come out as the Node module gives them, in the same order.
    #[test]
    fn the_fixture_census_is_the_one_of_the_node_module() {
        let got = build(&fixture("input.json"));
        let want = fixture("expected.json");
        assert_eq!(got["summary"], want["summary"]);
        let (g, w) = (got["units"].as_array().unwrap(), want["units"].as_array().unwrap());
        assert_eq!(g.len(), w.len());
        for (a, b) in g.iter().zip(w) {
            assert_eq!(a, b, "unit {}", b["id"]);
        }
        assert_eq!(got["at"], want["at"]);
    }

    /// What the kernel holds of a process is no date: its row says when it was born. A pid that another
    /// process took since is not the command's any more, in whatever zone the computer is.
    #[test]
    fn a_pid_taken_again_is_not_the_command_of_topics() {
        let with = |pid_lstart: &str, started_at: &str| {
            let mut input = fixture("input.json");
            let row = input["topicsScripts"].as_array_mut().unwrap().iter_mut().find(|s| s["processId"] == "p-1").unwrap();
            row["pidLstart"] = json!(pid_lstart);
            row["startedAt"] = json!(started_at);
            build(&input)["units"].clone()
        };
        let want = fixture("expected.json")["units"].clone();
        for written in ["cfb9b65c.14813177", "Sun Oct 25 09:50:00 2026"] {
            assert_eq!(with(written, "2026-10-25T13:50:00.000Z"), want, "{written}");
            assert_ne!(with(written, "2026-10-24T13:50:00.000Z"), want, "{written}");
        }
        // The kernel of a Mac says it, whenever the row was written: a slow preview is still itself.
        assert_eq!(with("1792936200:123456", "2026-10-25T14:10:00.000Z"), want);
        assert_ne!(with("1792849800:123456", "2026-10-25T13:50:00.000Z"), want);
    }

    #[test]
    fn a_launchd_dev_server_has_its_owner_and_every_unit_says_its_cpu() {
        let p = |pid: i64, c: &str| json!({ "pid": pid, "ppid": 1, "stat": "S", "user": "me", "etime": "03:00:00", "command": c, "fpMB": 10 });
        let mut input = json!({ "now": 1, "home": "/Users/me", "me": "me",
            "procs": [p(10, "/Users/me/.bun/bin/bun --bun node_modules/.bin/vite --port 5317"), p(11, "next-server (v16.2.11)"), p(12, "/Applications/Discord.app/Contents/MacOS/Discord")],
            "launchd": [{ "pid": 10, "label": "com.jarvis.agora-preview", "keepAlive": true }, { "pid": 11, "label": "com.jarvis.orl-anatomia-3476" }],
            "ports": { "10": [5317] }, "awHours": {}, "cpu": { "10": 1.25, "12": 3.0 }, "cpuWindowS": 61.4 });
        let got = build(&input);
        let unit = |pid: i64| got["units"].as_array().unwrap().iter().find(|u| u["pids"][0] == pid).unwrap().clone();
        assert_eq!((unit(10)["owner"]["kind"].clone(), unit(10)["owner"]["label"].clone(), unit(10)["ports"].clone()), (json!("launchd"), json!("com.jarvis.agora-preview"), json!([5317])));
        assert_eq!(unit(11)["owner"]["label"], "com.jarvis.orl-anatomia-3476");
        assert_eq!((unit(12)["cpuPct"].clone(), unit(12)["use"]["text"].clone()), (json!(3), json!("uso non misurato")));
        assert_eq!(got["summary"]["cpuWindowS"], 61);
        input["cpu"] = Value::Null;
        assert!(build(&input)["units"].as_array().unwrap().iter().all(|u| u["cpuPct"].is_null() && u["cpuText"] == "CPU non misurata"));
    }

    #[test]
    fn names_read_like_a_person() {
        let r = |c: &str| Row { pid: 9, command: c.into(), ..Default::default() };
        assert_eq!(cmd_label(&r("node /x/y/server.mjs --port 3"), None, ""), "node · y");
        assert_eq!(cmd_label(&r("/usr/bin/python3 -m http.server 80"), None, ""), "python3 · http.server");
        assert_eq!(cmd_label(&r("bun run dev"), None, "quadra"), "bun · quadra");
        assert_eq!(cmd_label(&r("/Users/z/Library/Application Support/Steam/steamapps/steamclean --flag"), None, ""), "steamclean");
        assert_eq!(cmd_label(&r("/Users/z/Library/Application Support/Steam/Steam/SteamApps/pt arg"), None, ""), "pt");
        assert_eq!(mcp_name("uvx mcp-server-airbnb"), "airbnb");
        assert_eq!(service_name("com.apple.thing-x"), "Apple · thing x");
        assert_eq!(etime_seconds("1-02:00:00"), Some(93600.0));
    }
}
