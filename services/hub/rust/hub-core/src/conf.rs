//! Instance configuration, kept out of the code: where this machine keeps its files and how the route classifier
//! behaves. One JSON file, `config.json` in the hub folder (`USAGE_HUB_CONFIG` points elsewhere), read once at start.
//!
//! ```json
//! { "paths": { "data": "~/.local/share/usage-hub", "root": "...", "attesa": "...", "feedback": "...", "diary": "...",
//!              "samples": "...", "state": "...", "golden": "...", "queue": "...", "overrides": "...", "budgets": "...",
//!              "projects": "...", "privateProjects": "...", "cache": "...", "cacheNew": "...", "tools": "...",
//!              "pcHistory": "...", "offload": "...", "nodePool": "...", "nodeKey": "...", "userConfig": "...", "copies": "..." },
//!   "route": { "publicProjects": [], "privateProjects": [], "privateProjectWords": "", "external": ["free"],
//!              "classes": { "massivo": ["free", "claude"] }, "reserves": { "claude": 5, "muse": 10, "codexFiveHour": 20, "codexWeek": 10 },
//!              "words": { "taste": "regex", "textOnly": "regex", "needsTools": "regex" } },
//!   "services": { "legacyLabels": { "<current launchd label>": "<old label>" }, "timerPrefixes": ["<label prefix>"] },
//!   "proxy": { "agentCwdMarkers": [] },
//!   "feedback": { "changeRequest": { "task": "text with {key} {note} {id}", "dir": "", "dirByPrefix": { "cron:": "" } } } }
//! ```
//! Every key is optional, but the route is closed without `route.privateProjectWords` (an empty string declares «no
//! private words»): until it is there, no project is public whatever `publicProjects` says. A path may start with `~/`; a relative one is taken from the hub folder. For each path the
//! environment variable of the same file wins over the config, and the config over the default under the data folder.
use regex::Regex;
use serde_json::Value;
use std::path::{Path, PathBuf};

fn env(var: &str) -> Option<String> {
    std::env::var(var).ok().filter(|v| !v.is_empty())
}

fn read_json(file: &Path) -> Value {
    std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

/// Where the files live. `load` reads the process (HOME, cwd, env, config.json); `under` is the isolated flavour of
/// a test: everything below one folder, no config file, no environment for the data folder.
#[derive(Clone, Debug)]
pub struct Conf {
    pub home: PathBuf,
    /// The hub folder: the Node side (`bin/hub-read.mjs`) and `config.json` live there. Default: the working directory.
    pub hub_dir: PathBuf,
    cfg: Value,
    isolated: bool,
}

impl Conf {
    pub fn load() -> Conf {
        let home = PathBuf::from(env("HOME").unwrap_or_default());
        let hub_dir = env("USAGE_HUB_DIR").map(PathBuf::from).or_else(|| std::env::current_dir().ok()).unwrap_or_default();
        let file = env("USAGE_HUB_CONFIG").map(PathBuf::from).unwrap_or_else(|| hub_dir.join("config.json"));
        Conf { home, hub_dir, cfg: read_json(&file), isolated: false }
    }

    pub fn under(home: &Path) -> Conf {
        Conf { home: home.to_path_buf(), hub_dir: home.join("hub"), cfg: Value::Null, isolated: true }
    }

    /// A test with an inline config.
    pub fn with_config(home: &Path, cfg: Value) -> Conf {
        Conf { cfg, ..Conf::under(home) }
    }

    /// The config file as read, for the keys only one caller understands.
    pub fn raw(&self) -> &Value {
        &self.cfg
    }

    fn expand(&self, s: &str) -> PathBuf {
        if let Some(rest) = s.strip_prefix("~/") {
            return self.home.join(rest);
        }
        let p = PathBuf::from(s);
        if p.is_absolute() { p } else { self.hub_dir.join(p) }
    }

    fn cfg_path(&self, key: &str) -> Option<PathBuf> {
        self.cfg.pointer(&format!("/paths/{key}")).and_then(Value::as_str).filter(|s| !s.is_empty()).map(|s| self.expand(s))
    }

    /// A path the instance names under `paths.<key>`, or `None` when it does not (no default: the file is the owner's).
    pub fn opt_path(&self, key: &str) -> Option<PathBuf> {
        self.cfg_path(key)
    }

    /// The folder for everything this instance writes and has no better place for.
    pub fn data_dir(&self) -> PathBuf {
        if !self.isolated {
            if let Some(p) = env("USAGE_HUB_DATA_DIR") {
                return self.expand(&p);
            }
        }
        if let Some(p) = self.cfg_path("data") {
            return p;
        }
        match env("XDG_DATA_HOME").filter(|_| !self.isolated) {
            Some(x) => PathBuf::from(x).join("usage-hub"),
            None => self.home.join(".local/share/usage-hub"),
        }
    }

    /// One path: the environment variable, then `paths.<key>` of the config, then the default.
    pub fn path(&self, key: &str, env_var: &str, default: impl FnOnce(&Conf) -> PathBuf) -> PathBuf {
        env(env_var).map(|p| self.expand(&p)).or_else(|| self.cfg_path(key)).unwrap_or_else(|| default(self))
    }

    /// The instance root: the folder with `state/` (backup and memory-sync status) and the private repo log.
    pub fn root(&self) -> PathBuf {
        let from_env = env("USAGE_HUB_ROOT").or_else(|| env("TRAY_BACKUP_ROOT")).filter(|_| !self.isolated).map(|p| self.expand(&p));
        from_env.or_else(|| self.cfg_path("root")).unwrap_or_else(|| self.data_dir())
    }

    /// Where the job of the rounds leaves the copies the native reads use (report, automations model): `USAGE_HUB_COPIES`,
    /// `paths.copies`, or `state/hub` under the instance root.
    pub fn copies_dir(&self) -> PathBuf {
        self.path("copies", "USAGE_HUB_COPIES", |c| c.root().join("state/hub"))
    }

    pub fn state_dir(&self) -> PathBuf {
        self.path("state", "USAGE_HUB_STATE", |c| c.data_dir().join("hub-service"))
    }
    pub fn attesa_file(&self) -> PathBuf {
        self.path("attesa", "USAGE_HUB_ATTESA", |c| c.data_dir().join("attesa.jsonl"))
    }
    pub fn feedback_dir(&self) -> PathBuf {
        self.path("feedback", "USAGE_HUB_FEEDBACK_DIR", |c| c.data_dir().join("feedback"))
    }
    pub fn diary_dir(&self) -> PathBuf {
        self.path("diary", "USAGE_HUB_DIARIO", |c| c.data_dir().join("diary"))
    }
    pub fn samples_dir(&self) -> PathBuf {
        self.path("samples", "USAGE_HUB_SAMPLES", |c| c.data_dir().join("mac-samples"))
    }
    /// Recorded live answers for `golden-diff` (real responses of an instance: they never ship with the code).
    pub fn golden_dir(&self) -> PathBuf {
        self.path("golden", "USAGE_HUB_GOLDEN", |c| c.data_dir().join("golden"))
    }
    pub fn queue_file(&self) -> PathBuf {
        self.path("queue", "USAGE_HUB_QUEUE", |c| c.home.join(".cache/claude-usage-hub/queue.json"))
    }
    pub fn overrides_file(&self) -> PathBuf {
        self.path("overrides", "USAGE_HUB_OVERRIDES", |c| c.home.join(".local/state/usage-hub/overrides.json"))
    }
    pub fn budgets_file(&self) -> PathBuf {
        self.path("budgets", "USAGE_HUB_BUDGETS", |c| c.home.join(".config/claude-usage-hub/budgets.json"))
    }
    pub fn projects_dir(&self) -> PathBuf {
        self.path("projects", "USAGE_HUB_PROJECTS", |c| c.home.join("Projects"))
    }
    pub fn private_projects_file(&self) -> PathBuf {
        self.path("privateProjects", "USAGE_HUB_PRIVATE_PROJECTS_FILE", |c| c.home.join(".config/claude-usage-hub/private-projects.json"))
    }

    /// A path of the system reads: `paths.<key>` of the config, else `rel` under the home folder.
    fn home_path(&self, key: &str, rel: &str) -> PathBuf {
        self.cfg_path(key).unwrap_or_else(|| self.home.join(rel))
    }
    /// The cache folder the brake, the trust round and the node probe share with the Node modules.
    pub fn cache_dir(&self) -> PathBuf {
        self.home_path("cache", ".cache/claude-usage-hub")
    }
    /// The same cache under its newer name (footprint copy, the permanent node's copy and ssh sockets).
    pub fn cache_new_dir(&self) -> PathBuf {
        self.home_path("cacheNew", ".cache/usage-hub")
    }
    /// The folder of the owner's command line tools (the PC probe, the cloud server tool).
    pub fn tools_dir(&self) -> PathBuf {
        self.home_path("tools", "bin")
    }
    /// The PC's day-long history, shared with the channels service.
    pub fn pc_history_file(&self) -> PathBuf {
        self.home_path("pcHistory", ".topics/usage-history/pc-history.jsonl")
    }
    /// The offload folder (running jobs, run log, cloud server log).
    pub fn offload_dir(&self) -> PathBuf {
        self.home_path("offload", ".cache/offload")
    }
    pub fn node_pool_dir(&self) -> PathBuf {
        self.home_path("nodePool", ".topics/node-pool")
    }
    pub fn node_key_file(&self) -> PathBuf {
        self.home_path("nodeKey", ".ssh/usage-hub-node")
    }
    /// `services.legacyLabels`: {"<current label>": "<old label>"}. A launchd job that changed its name counts as the new
    /// one while the old one still runs. Default: none.
    pub fn service_legacy_labels(&self) -> Vec<(String, String)> {
        let mut v: Vec<(String, String)> = self.cfg.pointer("/services/legacyLabels").and_then(Value::as_object)
            .map(|o| o.iter().filter_map(|(k, x)| x.as_str().map(|old| (k.clone(), old.to_string()))).collect()).unwrap_or_default();
        v.sort();
        v
    }
    /// `services.timerPrefixes`: label prefixes of the home launchd jobs listed as timers. Default: none.
    pub fn service_timer_prefixes(&self) -> Vec<String> {
        strings(self.cfg.pointer("/services/timerPrefixes"))
    }
    /// The user-level copy of the hub configuration (`pcName`), looked up after the one in the hub folder.
    pub fn user_config_file(&self) -> PathBuf {
        self.home_path("userConfig", ".config/claude-usage-hub/config.json")
    }

    /// Everything this configuration resolves to, as JSON: what `hub-service --print-paths` shows, so an instance can
    /// be checked against the files it is meant to use before it runs.
    pub fn describe(&self) -> Value {
        let p = |x: PathBuf| Value::from(x.to_string_lossy().into_owned());
        let route = self.route();
        let cr = self.change_request();
        let classes: serde_json::Map<String, Value> =
            ["interattivo", "gusto", "massivo", "batch"].iter().map(|c| (c.to_string(), Value::from(route.class_order(c).unwrap_or_default()))).collect();
        serde_json::json!({
            "home": p(self.home.clone()), "hubDir": p(self.hub_dir.clone()), "data": p(self.data_dir()), "root": p(self.root()),
            "state": p(self.state_dir()), "attesa": p(self.attesa_file()), "feedback": p(self.feedback_dir()), "diary": p(self.diary_dir()),
            "samples": p(self.samples_dir()), "golden": p(self.golden_dir()), "queue": p(self.queue_file()), "overrides": p(self.overrides_file()),
            "budgets": p(self.budgets_file()), "projects": p(self.projects_dir()), "privateProjects": p(self.private_projects_file()),
            "agentCwdMarkers": self.agent_cwd_markers(),
            "changeRequest": { "customTask": cr.task.is_some(), "dir": cr.dir.map(p.clone()), "dirByPrefix": cr.dir_by_prefix.into_iter().map(|(k, d)| (k, p(d))).collect::<serde_json::Map<_, _>>() },
            "route": { "publicProjects": route.public_projects, "external": route.external, "classes": classes,
                "reserves": { "claude": route.reserves.claude, "muse": route.reserves.muse, "codexFiveHour": route.reserves.codex_five_hour, "codexWeek": route.reserves.codex_week } },
        })
    }

    /// Substrings of a request's working directory that mark an always-on agent (`proxy.agentCwdMarkers`). Default: none.
    pub fn agent_cwd_markers(&self) -> Vec<String> {
        strings(self.cfg.pointer("/proxy/agentCwdMarkers"))
    }

    pub fn change_request(&self) -> ChangeRequest {
        let c = self.cfg.pointer("/feedback/changeRequest").cloned().unwrap_or(Value::Null);
        let dirs = c.get("dirByPrefix").and_then(Value::as_object).map(|o| {
            o.iter().filter_map(|(k, v)| Some((k.clone(), self.expand(v.as_str().filter(|s| !s.is_empty())?)))).collect()
        });
        ChangeRequest {
            task: c.get("task").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
            dir: c.get("dir").and_then(Value::as_str).filter(|s| !s.is_empty()).map(|s| self.expand(s)),
            dir_by_prefix: dirs.unwrap_or_default(),
        }
    }

    /// The route classifier: the `route` section (or the file `USAGE_HUB_ROUTE_CONFIG` points to, same shape), plus
    /// the names in the private-projects file.
    pub fn route(&self) -> RouteConf {
        let from_file = env("USAGE_HUB_ROUTE_CONFIG").map(|f| read_json(Path::new(&f))).filter(|v| !v.is_null());
        let mut r = RouteConf::from_value(from_file.as_ref().or_else(|| self.cfg.get("route")).unwrap_or(&Value::Null));
        r.private_projects.extend(strings(Some(&read_json(&self.private_projects_file()))));
        r
    }
}

fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::trim)).filter(|s| !s.is_empty()).map(str::to_string).collect()).unwrap_or_default()
}

/// How a «change this automation» request becomes a queue entry.
#[derive(Clone, Debug, Default)]
pub struct ChangeRequest {
    /// Text with `{key}`, `{note}`, `{id}`; `None` = the neutral built-in text.
    pub task: Option<String>,
    /// Working directory of the queued task; `None` = the home.
    pub dir: Option<PathBuf>,
    /// A key starting with the prefix runs in that directory instead.
    pub dir_by_prefix: Vec<(String, PathBuf)>,
}

/// Reserve left to the owner on each provider, in percent.
#[derive(Clone, Debug)]
pub struct Reserves {
    pub claude: f64,
    pub muse: f64,
    pub codex_five_hour: f64,
    pub codex_week: f64,
}

impl Default for Reserves {
    fn default() -> Self {
        Reserves { claude: 5.0, muse: 10.0, codex_five_hour: 20.0, codex_week: 10.0 }
    }
}

const TASTE: &str = r"(?i)design|logo|animaz|layout|(?-u:\b)ui(?-u:\b)|(?-u:\b)ux(?-u:\b)|stile|tono|copy|brand|naming|fedel|giudica|bell[oa]|gusto|hero|scrivi (un|una|il|la) (post|mail|articolo|pagina|testo)";
const TEXT_ONLY: &str = r"(?i)^(riassumi|traduci|spiega|rispondi|classifica|estrai da questo testo)(?-u:\b)";
const NEEDS_TOOLS: &str = r#"(?i)(^|[\s"'`(])(~/|\.\.?/|/Users/)|\.(m?js|ts|py|sh|json|md|swift)(?-u:\b)|(?-u:\b)(esegui|lancia|committa)(?-u:\b)"#;

fn compile(src: Option<&str>, default: &str) -> Regex {
    src.and_then(|s| Regex::new(&format!("(?i){s}")).ok()).unwrap_or_else(|| Regex::new(default).expect("default regex"))
}

/// The route classifier's knobs. The default is CLOSED: no project is public, so nothing a task says leaves for an
/// external provider (the free channels, the remote decider) until `publicProjects` names the projects that may.
#[derive(Clone, Debug)]
pub struct RouteConf {
    /// Project-name substrings (case-insensitive) whose tasks may go to an external provider; `*` = every project.
    pub public_projects: Vec<String>,
    /// Always private, even when a public entry matches.
    pub private_projects: Vec<String>,
    /// Regex on the project name: always private. `None` with `words_declared` = no words (empty string).
    pub private_words: Option<Regex>,
    /// `privateProjectWords` is present and valid (an empty string counts: no words). Without it NO project is public.
    pub words_declared: bool,
    /// Providers that send the text to third parties: skipped for private tasks.
    pub external: Vec<String>,
    /// Provider order per work class; a class missing here keeps the built-in order.
    pub classes: Vec<(String, Vec<String>)>,
    pub reserves: Reserves,
    pub taste: Regex,
    pub text_only: Regex,
    pub needs_tools: Regex,
}

impl Default for RouteConf {
    fn default() -> Self {
        RouteConf::from_value(&Value::Null)
    }
}

impl RouteConf {
    pub fn from_value(v: &Value) -> RouteConf {
        let num = |p: &str, d: f64| v.pointer(p).and_then(Value::as_f64).unwrap_or(d);
        let d = Reserves::default();
        let word = |k: &str| v.pointer(&format!("/words/{k}")).and_then(Value::as_str).map(str::to_string);
        let external = if v.get("external").is_some() { strings(v.get("external")) } else { vec!["free".to_string()] };
        let classes = v.get("classes").and_then(Value::as_object).map(|o| o.iter().map(|(k, l)| (k.clone(), strings(Some(l)))).collect()).unwrap_or_default();
        let words_src = v.get("privateProjectWords").and_then(Value::as_str);
        let private_words = words_src.filter(|s| !s.is_empty()).and_then(|s| Regex::new(&format!("(?i){s}")).ok());
        let words_declared = words_src.is_some_and(|s| s.is_empty() || private_words.is_some());
        RouteConf {
            public_projects: strings(v.get("publicProjects")),
            private_projects: strings(v.get("privateProjects")),
            private_words,
            words_declared,
            external,
            classes,
            reserves: Reserves {
                claude: num("/reserves/claude", d.claude),
                muse: num("/reserves/muse", d.muse),
                codex_five_hour: num("/reserves/codexFiveHour", d.codex_five_hour),
                codex_week: num("/reserves/codexWeek", d.codex_week),
            },
            taste: compile(word("taste").as_deref(), TASTE),
            text_only: compile(word("textOnly").as_deref(), TEXT_ONLY),
            needs_tools: compile(word("needsTools").as_deref(), NEEDS_TOOLS),
        }
    }

    /// May the text of a task of this project leave for an external provider?
    pub fn is_public(&self, project: &str) -> bool {
        let p = project.to_lowercase();
        let hit = |x: &String| p.contains(&x.to_lowercase());
        self.words_declared
            && self.public_projects.iter().any(|x| x == "*" || hit(x))
            && !self.private_projects.iter().any(hit)
            && !self.private_words.as_ref().is_some_and(|r| r.is_match(project))
    }

    /// The provider order of a class, or `None` for an unknown class.
    /// Providers switched off (Muse, subscription ended 05/12/2026; same env var as src/pacing.mjs) never appear.
    pub fn class_order(&self, cls: &str) -> Option<Vec<String>> {
        let off: Vec<String> = std::env::var("USAGE_HUB_PROVIDERS_OFF")
            .unwrap_or_else(|_| "muse".into())
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let keep = |l: Vec<String>| l.into_iter().filter(|p| !off.contains(p)).collect::<Vec<_>>();
        if let Some((_, l)) = self.classes.iter().find(|(k, _)| k == cls) {
            return Some(keep(l.clone()));
        }
        let built_in: &[&str] = match cls {
            "interattivo" => &["claude", "codex"],
            "gusto" => &["claude"],
            "massivo" | "batch" => &["free", "muse", "codex", "claude"],
            _ => return None,
        };
        Some(keep(built_in.iter().map(|s| s.to_string()).collect()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn closed_by_default_open_only_by_name() {
        let r = RouteConf::default();
        assert!(!r.is_public("anything") && !r.is_public(""));
        let r = RouteConf::from_value(&json!({ "publicProjects": ["site-demo"], "privateProjects": ["demo-secret"], "privateProjectWords": "" }));
        assert!(r.is_public("Site-Demo") && !r.is_public("other"));
        assert!(!r.is_public("site-demo-secret"), "a private name beats a public one");
        let r = RouteConf::from_value(&json!({ "publicProjects": ["*"], "privateProjectWords": "secret|hidden" }));
        assert!(r.is_public("x") && !r.is_public("my-SECRET"));
    }

    #[test]
    fn without_private_words_declared_no_project_is_public() {
        // a config older than the key, or one with a broken regex, must not open anything (even with `*`)
        for v in [json!({ "publicProjects": ["*"] }), json!({ "publicProjects": ["*"], "privateProjectWords": "(" }), json!({ "publicProjects": ["*"], "privateProjectWords": 3 })] {
            let r = RouteConf::from_value(&v);
            assert!(!r.is_public("x") && !r.is_public("site"), "{v}");
        }
        assert!(RouteConf::from_value(&json!({ "publicProjects": ["*"], "privateProjectWords": "" })).is_public("x"), "an empty string declares: no words");
    }

    #[test]
    fn paths_follow_env_then_config_then_data_dir() {
        let h = Path::new("/tmp/conf-test-home");
        let c = Conf::under(h);
        assert_eq!(c.data_dir(), h.join(".local/share/usage-hub"));
        assert_eq!(c.attesa_file(), h.join(".local/share/usage-hub/attesa.jsonl"));
        let c = Conf::with_config(h, json!({ "paths": { "data": "~/d", "feedback": "/abs/fb", "diary": "rel" } }));
        assert_eq!(c.attesa_file(), h.join("d/attesa.jsonl"));
        assert_eq!(c.feedback_dir(), PathBuf::from("/abs/fb"));
        assert_eq!(c.diary_dir(), h.join("hub/rel"));
        assert_eq!(c.root(), h.join("d"));
        assert_eq!(c.cache_dir(), h.join(".cache/claude-usage-hub"));
        let c = Conf::with_config(h, json!({ "paths": { "cache": "~/c", "tools": "/abs/t" } }));
        assert_eq!((c.cache_dir(), c.tools_dir(), c.offload_dir()), (h.join("c"), PathBuf::from("/abs/t"), h.join(".cache/offload")));
    }
}
