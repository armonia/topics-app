//! Switchboard inside the service (track R4): the message proxy of :3336 and the account API of :3335.
//! The state directory has the same layout as switchboard's (accounts/, config.json, account-state.json,
//! activity-log.json, utilization-history.json, probe-log.json, token-usage.json): the service is its only writer,
//! guaranteed by the lock taken in main.rs. Every write goes through `write_atomic`.
pub mod route;
pub mod stallwatch;
pub mod acct;
pub mod api;
pub mod apikey;
pub mod cred;
pub mod discover;
pub mod epoch;
pub mod gate;
pub mod heir;
pub mod hub;
pub mod label;
pub mod models;
pub mod monitor;
pub mod oauth;
pub mod openai;
pub mod proxy;
pub mod reserve;
pub mod sweep;
pub mod usage;

use acct::{Account, Headers, StateManager, now_ms};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use hub_core::conf::{ChangeRequest, Conf};
use usage::{History, Interner, RecentUsage, UsageRow};

pub struct Config {
    pub state: PathBuf,
    /// Base URL of the Messages API; tests point it at a fake upstream.
    pub upstream: String,
    pub oauth_url: String,
    pub oauth_client_id: String,
    /// Where the "active" credentials live. Switchboard keeps them in the macOS Keychain; on the bench they are a
    /// file in the state directory, so no test can ever touch the real login.
    pub active: cred::ActiveStore,
    /// API-key secrets from the Keychain (true) or from `api-keys.json` in the state directory (bench).
    pub keychain: bool,
    /// The Node hub (or whoever computes what is not ported yet: the overview of the quotas, the automations
    /// model). `None` = nobody answers: the overview is `{ok:false}`, the rest 502, never an error that stops callers.
    pub hub_upstream: Option<String>,
    /// Hub files written by the hub endpoints (feedback log, delegation queue). On the bench they sit in the state
    /// directory, so a test can never write the real ones; `use_keychain` points them at the real ones.
    pub feedback_dir: PathBuf,
    pub queue_file: PathBuf,
    pub projects_dir: PathBuf,
    pub home: String,
    /// Substrings of a request's working directory that mark an always-on agent (config `proxy.agentCwdMarkers`).
    /// Empty = no request is taken for an agent's.
    pub agent_cwd_markers: Vec<String>,
    /// How a «change this automation» request is queued (config `feedback.changeRequest`).
    pub change_request: ChangeRequest,
    /// Where the API-key spend notice goes ("Ti aspetta", POST /api/attesa). `None` on the bench: nothing is sent.
    pub attesa_url: Option<String>,
    /// Nodo principale a soli abbonamenti: il ripiego a chiave API è spento. `api-accounts.json` è ignorato (nessuna
    /// voce, nessuna chiave letta dal Keychain o da `api-keys.json`) e una richiesta con tutti gli account OAuth
    /// fermi riceve l'errore di limite, mai una risposta pagata.
    pub subscription_only: bool,
    /// Epoca di questo hub per il rinnovo dei token (vedi `epoch.rs`). `None` = nessun lock per epoca (comportamento
    /// di sempre: il Mac prima della migrazione).
    pub epoch: Option<u64>,
}

fn env_path(var: &str, default: impl FnOnce() -> PathBuf) -> PathBuf {
    std::env::var(var).ok().filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(default)
}

impl Config {
    pub fn bench(state: &Path) -> Config {
        Config {
            state: state.to_path_buf(),
            upstream: "https://api.anthropic.com".into(),
            oauth_url: "https://platform.claude.com/v1/oauth/token".into(),
            oauth_client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e".into(),
            active: cred::ActiveStore::File(state.join("active-credentials.json")),
            keychain: false,
            hub_upstream: None,
            feedback_dir: env_path("USAGE_HUB_FEEDBACK_DIR", || state.join("feedback")),
            queue_file: env_path("USAGE_HUB_QUEUE", || state.join("queue.json")),
            projects_dir: state.join("projects"),
            home: std::env::var("HOME").unwrap_or_default(),
            agent_cwd_markers: Vec::new(),
            change_request: ChangeRequest::default(),
            attesa_url: None,
            subscription_only: false,
            epoch: None,
        }
    }

    /// Il file delle credenziali attive scelto a mano (sul Linux: `~/.claude/.credentials.json`, lo stesso formato
    /// del blob del Keychain). Senza, il banco usa `active-credentials.json` nella cartella dello stato.
    pub fn use_active_file(&mut self, path: PathBuf) {
        self.active = cred::ActiveStore::File(path);
    }

    /// The real login: the Keychain item Claude Code reads, under the login user.
    pub fn use_keychain(&mut self) {
        self.active = cred::ActiveStore::Keychain { service: cred::KEYCHAIN_SERVICE.into(), account: cred::current_user() };
        self.keychain = true;
        let conf = Conf::load();
        self.feedback_dir = conf.feedback_dir();
        self.queue_file = conf.queue_file();
        self.projects_dir = conf.projects_dir();
    }

    /// What the configuration decides apart from the files: the agent markers and the change-request text.
    pub fn use_conf(&mut self, conf: &Conf) {
        self.agent_cwd_markers = conf.agent_cwd_markers();
        self.change_request = conf.change_request();
    }

    pub fn accounts_dir(&self) -> PathBuf {
        self.state.join("accounts")
    }
}

#[derive(Clone, Debug)]
pub struct PendingSession {
    pub repo: String,
    pub branch: String,
    pub commit_hash: String,
    pub cwd: String,
    pub started_at: f64,
}

pub struct Inner {
    pub settings: Map<String, Value>,
    pub sm: StateManager,
    pub persisted: Map<String, Value>,
    pub hist5: History,
    pub hist7: History,
    pub activity: Vec<Value>,
    pub events: Vec<Value>,
    pub event_dedup: HashMap<String, f64>,
    pub recent_usage: Vec<RecentUsage>,
    pub token_usage: Option<Vec<UsageRow>>,
    pub interner: Interner,
    pub pending: HashMap<String, PendingSession>,
    pub circuit_open: bool,
    pub circuit_open_at: f64,
    pub consecutive_exhausted: u32,
    pub consecutive_400s: u32,
    pub consecutive_400s_at: f64,
    pub last_rotation: f64,
    pub refresh_failures: HashMap<String, Value>,
    pub accounts_cache: Option<(f64, Vec<Account>)>,
    pub probe_log: Vec<f64>,
    pub inflight: i64,
    pub rate_headers: HashMap<String, (Headers, f64)>,
    pub rate_limit_cache: HashMap<String, (Value, f64)>,
    pub probe_inflight: std::collections::HashSet<String>,
    pub probe_failed_until: HashMap<String, f64>,
    pub model_blocks: models::ModelBlocks,
    pub monitor: monitor::Monitor,
    pub log_buffer: std::collections::VecDeque<Value>,
    pub discovery_sig: String,
    /// Fingerprint of a login removed as a duplicate -> the account kept for its email. Without it the active
    /// login that lost the dedup (shorter expiry) is saved again at the next request: save, dedup, save, every
    /// few seconds (19/11, a /login of an account already saved with a one-year token).
    pub dedup_fps: HashMap<String, String>,
}

pub struct Sb {
    pub cfg: Config,
    pub inner: Mutex<Inner>,
    pub login: cred::Login,
    pub http: reqwest::Client,
    /// One refresh at a time per account (createPerAccountLock), held across the OAuth call.
    pub refresh_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub log_file: Option<Mutex<std::fs::File>>,
    pub balance: gate::Balance,
    pub serial: gate::Serial,
    /// Live log lines for `/api/logs/stream`.
    pub log_tx: tokio::sync::broadcast::Sender<Value>,
    /// Epoch ms of the last API-key spend notice (0 = never): at most one per `apikey::NOTICE_WINDOW_MS`.
    pub api_notice_at: Arc<std::sync::atomic::AtomicU64>,
    /// True while a notice POST is in flight, so concurrent fallbacks do not write twice.
    pub api_notice_busy: Arc<std::sync::atomic::AtomicBool>,
    /// API keys refused for eligibility (credit finished, auth): name -> epoch ms until which they are not tried.
    pub api_key_rest: Mutex<HashMap<String, u64>>,
    /// Per account without a `.label`: in flight or in backoff for the e-mail lookup (label.rs).
    pub label_tries: Mutex<HashMap<String, label::Try>>,
    /// Woken when a login is saved without an e-mail, so the lookup does not wait for the next 5-minute round.
    pub label_wake: tokio::sync::Notify,
    /// Freno verso l'upstream quando la rete non arriva (gate::Upstream).
    pub upstream: gate::Upstream,
    /// Via diretta verso Anthropic e strada di riserva (route.rs).
    pub route: route::Route,
}

const LOG_BUFFER_MAX: usize = 2000;

/// redactSecrets: no OAuth token or API key reaches the log, whatever the call site does.
pub fn redact(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("sk-ant-") {
        out.push_str(&rest[..i]);
        let tail = &rest[i + 7..];
        let kind_len = tail.bytes().take_while(|c| c.is_ascii_alphanumeric() && c.is_ascii_lowercase() || c.is_ascii_digit()).count();
        if kind_len > 0 && tail.as_bytes().get(kind_len) == Some(&b'-') {
            let after = &tail[kind_len + 1..];
            let secret = after.bytes().take_while(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-').count();
            if secret >= 12 {
                out.push_str(&rest[i..i + 7 + kind_len + 1]);
                out.push_str("<redacted>");
                rest = &after[secret..];
                continue;
            }
        }
        out.push_str("sk-ant-");
        rest = tail;
    }
    out.push_str(rest);
    out
}

pub const CIRCUIT_COOLDOWN_MS: f64 = 2.0 * 60_000.0;
pub const CIRCUIT_OPEN_THRESHOLD: u32 = 3;
pub const CIRCUIT_400_THRESHOLD: u32 = 10;
const ACCOUNTS_CACHE_TTL: f64 = 5000.0;
// Ogni lettura è un processo `security` e un giro in securityd: a 2 s l'hub ne lanciava quasi 3 al secondo (20/12,
// 1660 in 10 minuti). Chi cambia il login passa da write_active o discover, che svuotano la cache; un token vecchio
// lo ripesca il ramo «400 vuoto» del proxy.
const KC_CACHE_TTL: f64 = 15_000.0;
const ACTIVITY_MAX_ENTRIES: usize = 500;
const ACTIVITY_MAX_AGE: f64 = 7.0 * 86_400_000.0;
const MAX_EVENT_LOG: usize = 50;
const EVENT_DEDUP_WINDOW: f64 = 5.0 * 60_000.0;
pub const MAX_HOLD_MIN: f64 = 24.0 * 60.0;
const PROBE_LOG_MAX_AGE: f64 = 7.0 * 86_400_000.0;

pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    write_atomic_with(path, |w| std::io::Write::write_all(w, data))
}

/// Like `write_atomic`, but the content is streamed by `fill`: a 20 MB file is never a 20 MB string in memory.
pub fn write_atomic_with(path: &Path, fill: impl FnOnce(&mut dyn std::io::Write) -> std::io::Result<()>) -> std::io::Result<()> {
    use std::io::Write;
    // Passato il posto, la copia giusta è quella del successore: qui si tiene in memoria e basta.
    if crate::handover::frozen() {
        return Ok(());
    }
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = path.with_file_name(format!("{name}.tmp-{}", std::process::id()));
    {
        let mut w = std::io::BufWriter::with_capacity(64 * 1024, std::fs::File::create(&tmp)?);
        fill(&mut w)?;
        w.flush()?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path)
}

/// token-usage.json read one row at a time from the file: parsed whole, 50 000 rows (20 MB) became a JSON tree with
/// a 240 MB peak and 112 MB that macOS kept (measured 14/11). A file that does not parse gives no rows, as before.
fn read_token_usage(path: &Path, interner: &mut Interner) -> Vec<UsageRow> {
    use serde::de::{Deserializer, SeqAccess, Visitor};
    struct Rows<'a>(&'a mut Interner);
    impl<'de> Visitor<'de> for Rows<'_> {
        type Value = Vec<UsageRow>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("an array of usage rows")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<UsageRow>, A::Error> {
            let mut out = Vec::with_capacity(seq.size_hint().unwrap_or(0));
            while let Some(v) = seq.next_element::<Value>()? {
                if let Some(r) = UsageRow::from_json(&v, self.0) {
                    out.push(r);
                }
            }
            Ok(out)
        }
    }
    let Ok(f) = std::fs::File::open(path) else { return Vec::new() };
    let mut de = serde_json::Deserializer::from_reader(std::io::BufReader::with_capacity(64 * 1024, f));
    // a half-read file gives no rows, not half of them: all or nothing, like read_json
    de.deserialize_seq(Rows(interner)).unwrap_or_default()
}

pub(crate) fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

pub fn default_settings() -> Map<String, Value> {
    let v = json!({
        "autoSwitch": true, "proxyEnabled": true, "rotationStrategy": "conserve", "rotationIntervalMin": 60,
        "notifications": true, "serializeRequests": false, "serializeDelayMs": 200, "maxConcurrentPerAccount": 8,
        "balanceWaitMs": 10000, "commitTokenUsage": false, "sessionMonitor": false, "usageCap5h": null,
        "usageCap7d": null, "usageCapHoldMin": 10, "usdEur": 0.92,
    });
    v.as_object().cloned().unwrap_or_default()
}

/// clampSettings of dashboard.mjs.
pub fn clamp_settings(s: &mut Map<String, Value>) {
    let n = |s: &Map<String, Value>, k: &str, def: f64, lo: f64, hi: f64| s.get(k).and_then(|v| v.as_f64()).filter(|v| v.is_finite()).map(|v| v.clamp(lo, hi)).unwrap_or(def);
    let m = n(s, "maxConcurrentPerAccount", 8.0, 1.0, 50.0).floor();
    s.insert("maxConcurrentPerAccount".into(), acct::num(m));
    let b = n(s, "balanceWaitMs", 10000.0, 0.0, 30000.0);
    s.insert("balanceWaitMs".into(), acct::num(b));
    for k in ["usageCap5h", "usageCap7d"] {
        let c = acct::sanitize_cap_percent(s.get(k).unwrap_or(&Value::Null));
        s.insert(k.into(), c.map(|c| json!(c)).unwrap_or(Value::Null));
    }
    let h = n(s, "usageCapHoldMin", 10.0, 0.0, MAX_HOLD_MIN).floor();
    s.insert("usageCapHoldMin".into(), acct::num(h));
    let u = n(s, "usdEur", 0.92, 0.1, 10.0);
    s.insert("usdEur".into(), acct::num(u));
}

impl Sb {
    pub fn open(cfg: Config) -> Arc<Sb> {
        let _ = std::fs::create_dir_all(cfg.accounts_dir());
        recover_tmp_files(&cfg.accounts_dir());
        let mut settings = default_settings();
        if let Some(Value::Object(o)) = read_json(&cfg.state.join("config.json")) {
            for (k, v) in o {
                settings.insert(k, v);
            }
        }
        clamp_settings(&mut settings);
        let now = now_ms();
        let persisted = read_json(&cfg.state.join("account-state.json")).and_then(|v| v.as_object().cloned()).unwrap_or_default();
        let mut hist5 = History::new(86_400_000.0, 120_000.0);
        let mut hist7 = History::new(7.0 * 86_400_000.0, 15.0 * 60_000.0);
        if let Some(h) = read_json(&cfg.state.join("utilization-history.json")) {
            for (fp, e) in h.get("fiveH").and_then(|x| x.as_object()).into_iter().flatten() {
                hist5.load(fp, usage::samples_from(e), now);
            }
            for (fp, e) in h.get("weekly").and_then(|x| x.as_object()).into_iter().flatten() {
                hist7.load(fp, usage::samples_from(e), now);
            }
        }
        let activity = read_json(&cfg.state.join("activity-log.json"))
            .and_then(|v| v.as_array().cloned())
            .map(|a| a.into_iter().filter(|e| e.get("ts").and_then(|t| t.as_f64()).unwrap_or(0.0) >= now - ACTIVITY_MAX_AGE).take(ACTIVITY_MAX_ENTRIES).collect())
            .unwrap_or_default();
        let probe_log = read_json(&cfg.state.join("probe-log.json"))
            .and_then(|v| v.as_array().cloned())
            .map(|a| a.iter().filter_map(|e| e.get("ts").and_then(|t| t.as_f64())).filter(|t| *t >= now - PROBE_LOG_MAX_AGE).collect())
            .unwrap_or_default();
        let inner = Inner {
            settings,
            sm: StateManager::default(),
            persisted,
            hist5,
            hist7,
            activity,
            events: Vec::new(),
            event_dedup: HashMap::new(),
            recent_usage: Vec::new(),
            token_usage: None,
            interner: Interner::default(),
            pending: HashMap::new(),
            circuit_open: false,
            circuit_open_at: 0.0,
            consecutive_exhausted: 0,
            consecutive_400s: 0,
            consecutive_400s_at: 0.0,
            last_rotation: 0.0,
            refresh_failures: HashMap::new(),
            accounts_cache: None,
            probe_log,
            inflight: 0,
            rate_headers: HashMap::new(),
            rate_limit_cache: HashMap::new(),
            probe_inflight: Default::default(),
            probe_failed_until: HashMap::new(),
            model_blocks: models::ModelBlocks::from_json(&read_json(&cfg.state.join("model-blocks.json")).unwrap_or(Value::Null)),
            monitor: monitor::Monitor { active: HashMap::new(), history: read_json(&cfg.state.join("session-history.json")).and_then(|v| v.as_array().cloned()).map(|mut a| { a.truncate(200); a }).unwrap_or_default() },
            log_buffer: Default::default(),
            discovery_sig: String::new(),
            dedup_fps: HashMap::new(),
        };
        let log_file = std::fs::OpenOptions::new().create(true).append(true).open(cfg.state.join("switchboard.log")).ok().map(Mutex::new);
        let http = upstream_client();
        let route = route::Route::new(http.clone(), &cfg.state, &cfg.upstream);
        let (log_tx, _) = tokio::sync::broadcast::channel(256);
        let sb = Arc::new(Sb { cfg, inner: Mutex::new(inner), login: Default::default(), http, refresh_locks: Mutex::new(HashMap::new()), log_file, balance: Default::default(), serial: Default::default(), log_tx, api_notice_at: Default::default(), api_notice_busy: Default::default(), api_key_rest: Mutex::new(HashMap::new()), label_tries: Mutex::new(HashMap::new()), label_wake: tokio::sync::Notify::new(), upstream: Default::default(), route });
        sb.hydrate();
        sb.inherit();
        sb
    }

    pub fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn log(&self, tag: &str, msg: &str) {
        let msg = redact(msg);
        let ts = now_ms() as i64;
        let line = format!("[{ts}] {tag}: {msg}");
        eprintln!("{line}");
        if let Some(f) = &self.log_file {
            use std::io::Write;
            if let Ok(mut f) = f.lock() {
                let _ = writeln!(f, "{line}");
            }
        }
        let entry = json!({"ts": ts, "tag": tag, "msg": msg, "line": line});
        {
            let mut g = self.lock();
            g.log_buffer.push_back(entry.clone());
            if g.log_buffer.len() > LOG_BUFFER_MAX {
                g.log_buffer.pop_front();
            }
        }
        let _ = self.log_tx.send(entry);
    }

    pub fn save_model_blocks(&self) {
        let v = self.lock().model_blocks.to_json(now_ms());
        let _ = write_atomic(&self.cfg.state.join("model-blocks.json"), v.to_string().as_bytes());
    }

    pub fn save_session_history(&self) {
        let v = Value::Array(self.lock().monitor.history.clone());
        let _ = write_atomic(&self.cfg.state.join("session-history.json"), serde_json::to_string_pretty(&v).unwrap_or_default().as_bytes());
    }

    /// hydrateFromDisk: the last rate-limit reading of each account, so a restart does not re-try a limited one.
    fn hydrate(&self) {
        let now = now_ms();
        let accounts = self.accounts();
        let mut g = self.lock();
        let mut fixes = Vec::new();
        for a in &accounts {
            let fp = acct::fingerprint(&a.token);
            let Some(ps) = g.persisted.get(&fp).cloned() else { continue };
            let misfiled = acct::is_misfiled_model_cooldown(&ps, now);
            let mut snap = ps.clone();
            if misfiled {
                snap["limited"] = json!(false);
                snap["retryAfter"] = json!(0);
                snap["blockKind"] = Value::Null;
                fixes.push(fp.clone());
            }
            g.sm.hydrate(&a.token, &a.name, &snap);
            let ra = snap.get("retryAfter").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if !misfiled && ra > now {
                let bk = snap.get("blockKind").and_then(|v| v.as_str()).unwrap_or("model").to_string();
                g.sm.mark_limited(&a.token, &a.name, ((ra - now) / 1000.0).ceil(), Some(&bk), now);
            }
        }
        for fp in fixes {
            update_persisted(&mut g, &fp, &json!({"limited": false, "retryAfter": 0, "blockKind": null}));
        }
        drop(g);
        self.save_persisted();
    }

    pub fn invalidate_accounts(&self) {
        self.lock().accounts_cache = None;
    }

    fn read_priority(&self, name: &str) -> f64 {
        std::fs::read_to_string(self.cfg.accounts_dir().join(format!("{name}.priority"))).ok().and_then(|s| parse_int(s.trim())).unwrap_or(0.0)
    }

    pub fn account_file(&self, name: &str) -> PathBuf {
        self.cfg.accounts_dir().join(format!("{name}.json"))
    }

    pub fn account_side(&self, name: &str, ext: &str) -> PathBuf {
        self.cfg.accounts_dir().join(format!("{name}.{ext}"))
    }

    pub fn read_cap_override(&self, name: &str) -> (Option<i64>, Option<i64>) {
        match read_json(&self.account_side(name, "cap")) {
            Some(v) => (acct::sanitize_cap_percent(v.get("fiveH").unwrap_or(&Value::Null)), acct::sanitize_cap_percent(v.get("sevenD").unwrap_or(&Value::Null))),
            None => (None, None),
        }
    }

    /// loadSavedAccounts + softenCapsWhenAlone, cached for 5 s like switchboard.
    pub fn accounts(&self) -> Vec<Account> {
        let now = now_ms();
        let cached = { self.lock().accounts_cache.clone() };
        let saved = match cached {
            Some((at, a)) if now - at < ACCOUNTS_CACHE_TTL => a,
            _ => {
                let a = self.load_saved_accounts();
                self.lock().accounts_cache = Some((now, a.clone()));
                a
            }
        };
        if self.reserve_confirmed_until() > 0.0 {
            return reserve::lift_caps(saved);
        }
        let g = self.lock();
        acct::soften_caps_when_alone(saved, &g.sm, now)
    }

    fn load_saved_accounts(&self) -> Vec<Account> {
        let Ok(rd) = std::fs::read_dir(self.cfg.accounts_dir()) else { return self.lock().accounts_cache.clone().map(|c| c.1).unwrap_or_default() };
        let mut names: Vec<String> = rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".json")).collect();
        names.sort();
        let global = {
            let g = self.lock();
            (acct::sanitize_cap_percent(g.settings.get("usageCap5h").unwrap_or(&Value::Null)), acct::sanitize_cap_percent(g.settings.get("usageCap7d").unwrap_or(&Value::Null)))
        };
        let mut out = Vec::new();
        for file in names {
            let Some(creds) = read_json(&self.cfg.accounts_dir().join(&file)) else { continue };
            let Some(token) = creds.pointer("/claudeAiOauth/accessToken").and_then(|t| t.as_str()).filter(|t| !t.is_empty()).map(String::from) else { continue };
            let name = file.trim_end_matches(".json").to_string();
            let label = std::fs::read_to_string(self.account_side(&name, "label")).map(|s| s.trim().to_string()).unwrap_or_default();
            let cap_override = self.read_cap_override(&name);
            let (cap5, cap7) = acct::resolve_caps(cap_override, global);
            out.push(Account {
                priority: self.read_priority(&name),
                disabled: self.account_side(&name, "disabled").exists(),
                expires_at: creds.pointer("/claudeAiOauth/expiresAt").and_then(|t| t.as_f64()).unwrap_or(0.0),
                name,
                label,
                token,
                creds,
                cap5,
                cap7,
                cap_override,
                cap_softened: false,
            });
        }
        out
    }

    pub fn read_active(&self) -> Option<Value> {
        self.cfg.active.read()
    }

    /// The active credentials, cached for KC_CACHE_TTL: the hot paths (every proxied request, every /api/profiles)
    /// read here, read_active stays for whoever needs the Keychain as it is now.
    pub fn active_creds(&self) -> Option<Value> {
        self.login.get(&self.cfg.active, KC_CACHE_TTL)
    }

    /// getActiveToken, from the cached credentials.
    pub fn active_token(&self) -> Option<String> {
        self.active_creds().and_then(|c| c.pointer("/claudeAiOauth/accessToken").and_then(|x| x.as_str()).map(String::from))
    }

    pub fn write_active(&self, creds: &Value) -> Result<(), String> {
        if crate::handover::frozen() {
            return Ok(());
        }
        self.login.put(&self.cfg.active, creds)
    }

    pub fn save_settings(&self) {
        let s = Value::Object(self.lock().settings.clone());
        let _ = write_atomic(&self.cfg.state.join("config.json"), serde_json::to_string_pretty(&s).unwrap_or_default().as_bytes());
    }

    pub fn save_persisted(&self) {
        let s = Value::Object(self.lock().persisted.clone());
        let _ = write_atomic(&self.cfg.state.join("account-state.json"), s.to_string().as_bytes());
    }

    pub fn save_history(&self) {
        let v = {
            let g = self.lock();
            json!({"fiveH": g.hist5.to_json(), "weekly": g.hist7.to_json()})
        };
        let _ = write_atomic(&self.cfg.state.join("utilization-history.json"), v.to_string().as_bytes());
    }

    pub fn log_activity(&self, kind: &str, detail: Value) {
        let now = now_ms();
        let v = {
            let mut g = self.lock();
            let mut e = Map::new();
            e.insert("ts".into(), acct::num(now));
            e.insert("type".into(), json!(kind));
            if let Value::Object(d) = detail {
                e.extend(d);
            }
            g.activity.insert(0, Value::Object(e));
            g.activity.retain(|e| e.get("ts").and_then(|t| t.as_f64()).unwrap_or(0.0) >= now - ACTIVITY_MAX_AGE);
            g.activity.truncate(ACTIVITY_MAX_ENTRIES);
            Value::Array(g.activity.clone())
        };
        let _ = write_atomic(&self.cfg.state.join("activity-log.json"), v.to_string().as_bytes());
    }

    /// logEvent: the proxy's recent events (deduplicated for rate-limited and all-exhausted), also in the activity log.
    pub fn log_event(&self, kind: &str, detail: Value) {
        let now = now_ms();
        {
            let mut g = self.lock();
            if kind == "rate-limited" || kind == "all-exhausted" {
                let key = if kind == "rate-limited" { format!("rate-limited:{}", detail.get("account").and_then(|a| a.as_str()).unwrap_or("")) } else { "all-exhausted".into() };
                if g.event_dedup.get(&key).is_some_and(|t| now - t < EVENT_DEDUP_WINDOW) {
                    return;
                }
                g.event_dedup.insert(key, now);
            }
            let mut e = Map::new();
            e.insert("ts".into(), acct::num(now));
            e.insert("type".into(), json!(kind));
            if let Value::Object(d) = &detail {
                e.extend(d.clone());
            }
            g.events.insert(0, Value::Object(e));
            g.events.truncate(MAX_EVENT_LOG);
        }
        self.log_activity(kind, detail);
    }

    pub fn load_token_usage<'a>(&self, g: &'a mut Inner) -> &'a mut Vec<UsageRow> {
        if g.token_usage.is_none() {
            let mut rows = read_token_usage(&self.cfg.state.join("token-usage.json"), &mut g.interner);
            // room for the cap plus a batch: the vector is never doubled to 100 000 rows (+9 MB) by an append
            rows.reserve_exact((usage::TOKEN_USAGE_MAX_ENTRIES + 2048).saturating_sub(rows.len()));
            g.token_usage = Some(rows);
        }
        g.token_usage.as_mut().expect("loaded")
    }

    /// appendTokenUsage for a batch: prune by age and count, then one write.
    /// The file (50 000 rows, ~20 MB) is streamed row by row straight from the rows, under the lock: building it as
    /// one JSON tree and one pretty string cost ~70 MB at every append, and macOS kept those pages (footprint
    /// 75 -> 135 MB in 12 minutes, 14/11); a copy of the rows still cost ~10 MB. The runtime has one thread, so the
    /// write blocked the other requests anyway: holding the lock for it costs nothing more.
    pub fn append_token_usage(&self, rows: Vec<Value>) {
        if rows.is_empty() {
            return;
        }
        let now = now_ms();
        let mut g = self.lock();
        let mut parsed: Vec<UsageRow> = Vec::new();
        for r in &rows {
            if let Some(u) = UsageRow::from_json(r, &mut g.interner) {
                parsed.push(u);
            }
        }
        let usage = self.load_token_usage(&mut g);
        usage.extend(parsed);
        usage.retain(|e| e.ts >= now - usage::TOKEN_USAGE_MAX_AGE);
        if usage.len() > usage::TOKEN_USAGE_MAX_ENTRIES {
            let cut = usage.len() - usage::TOKEN_USAGE_MAX_ENTRIES;
            usage.drain(..cut);
        }
        let out: &[UsageRow] = usage;
        // same bytes as serde_json::to_string_pretty of the whole array
        let fill = |w: &mut dyn std::io::Write| {
            use serde::ser::Serializer;
            let mut ser = serde_json::Serializer::pretty(w);
            ser.collect_seq(out.iter().map(UsageRow::to_json)).map_err(std::io::Error::other)
        };
        let r = write_atomic_with(&self.cfg.state.join("token-usage.json"), fill);
        drop(g);
        if let Err(e) = r {
            self.log("error", &format!("Failed to write token-usage.json: {e}"));
        }
    }

    pub fn is_circuit_open(&self) -> bool {
        let mut g = self.lock();
        if !g.circuit_open {
            return false;
        }
        if now_ms() - g.circuit_open_at > CIRCUIT_COOLDOWN_MS {
            g.circuit_open = false;
            g.consecutive_exhausted = 0;
            g.consecutive_400s = 0;
            drop(g);
            self.log("circuit", "Circuit breaker closed - retrying proxy mode");
            return false;
        }
        true
    }

    pub fn open_circuit(&self, reason: &str) {
        let mut g = self.lock();
        if g.circuit_open {
            return;
        }
        g.circuit_open = true;
        g.circuit_open_at = now_ms();
        drop(g);
        self.log("circuit", &format!("Circuit breaker OPEN ({reason}) - passthrough for {}s", CIRCUIT_COOLDOWN_MS / 1000.0));
    }

    pub fn setting_bool(&self, k: &str) -> bool {
        self.lock().settings.get(k).and_then(|v| v.as_bool()).unwrap_or(false)
    }

    pub fn setting_str(&self, k: &str) -> String {
        self.lock().settings.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string()
    }

    pub fn setting_num(&self, k: &str) -> f64 {
        self.lock().settings.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0)
    }
}

/// cleanupTmpFiles: an account write cut halfway leaves `<file>.tmp` (switchboard) or `<file>.tmp-<pid>` (here).
/// With the original present the leftover goes; without it, the leftover is the account and is put back.
fn recover_tmp_files(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        let original = if let Some(o) = n.strip_suffix(".json.tmp") {
            format!("{o}.json")
        } else if let Some((o, _)) = n.rsplit_once(".tmp-") {
            o.to_string()
        } else {
            continue;
        };
        let orig = dir.join(&original);
        if orig.exists() {
            let _ = std::fs::remove_file(e.path());
        } else {
            let _ = std::fs::rename(e.path(), orig);
        }
    }
}

/// parseInt(x, 10) for the shapes that reach it here: an optional sign and leading digits.
pub fn parse_int(s: &str) -> Option<f64> {
    let t = s.trim_start();
    let (sign, rest) = match t.strip_prefix('-') {
        Some(r) => (-1.0, r),
        None => (1.0, t.strip_prefix('+').unwrap_or(t)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() { None } else { digits.parse::<f64>().ok().map(|n| sign * n) }
}

/// updatePersistedState: merge field by field, a field is only overwritten when given.
pub fn update_persisted(g: &mut Inner, fp: &str, data: &Value) {
    let prev = g.persisted.get(fp).cloned().unwrap_or(json!({}));
    let pick = |k: &str, d: Value| data.get(k).cloned().or_else(|| prev.get(k).cloned()).unwrap_or(d);
    let row = json!({
        "utilization5h": pick("utilization5h", json!(0)),
        "utilization7d": pick("utilization7d", json!(0)),
        "resetAt": pick("resetAt", json!(0)),
        "resetAt7d": pick("resetAt7d", json!(0)),
        "limited": pick("limited", json!(false)),
        "retryAfter": pick("retryAfter", json!(0)),
        "blockKind": pick("blockKind", Value::Null),
        "noFiveHour": pick("noFiveHour", json!(false)),
        // only a caller holding a real reading passes updatedAt
        "updatedAt": pick("updatedAt", json!(0)),
        "checkedAt": acct::num(now_ms()),
    });
    g.persisted.insert(fp.to_string(), row);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_int_like_js() {
        assert_eq!(parse_int("12abc"), Some(12.0));
        assert_eq!(parse_int("-3"), Some(-3.0));
        assert_eq!(parse_int("x"), None);
    }

    #[test]
    fn token_usage_is_streamed_with_the_same_bytes_as_before() {
        let d = std::env::temp_dir().join(format!("sb-tu-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let sb = Sb::open(Config::bench(&d));
        let now = now_ms();
        let row = |i: f64| json!({"ts": now + i, "repo": "/r", "branch": "main", "commitHash": "abc", "model": "m", "inputTokens": 1, "outputTokens": 2, "cacheReadTokens": 3, "cacheCreationTokens": 4, "account": "a", "x": {"k": [1]}});
        sb.append_token_usage(vec![row(0.0), row(1.0)]);
        sb.append_token_usage(vec![row(2.0)]);
        let text = std::fs::read_to_string(d.join("token-usage.json")).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v.as_array().map(Vec::len), Some(3));
        assert_eq!(text, serde_json::to_string_pretty(&v).unwrap());
        assert_eq!(v[2]["x"]["k"][0], 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn tmp_leftovers_are_recovered_or_dropped() {
        let d = std::env::temp_dir().join(format!("sb-tmp-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&d);
        std::fs::write(d.join("a.json.tmp-9"), "new").unwrap();
        std::fs::write(d.join("b.json"), "keep").unwrap();
        std::fs::write(d.join("b.json.tmp"), "half").unwrap();
        recover_tmp_files(&d);
        assert_eq!(std::fs::read_to_string(d.join("a.json")).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(d.join("b.json")).unwrap(), "keep");
        assert!(!d.join("b.json.tmp").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn secrets_are_redacted() {
        // built from pieces: the source never holds a string that looks like a real key
        let fake = ["sk-ant-oat01-", "ABCDEFGHIJKLMNOP"].concat();
        assert_eq!(redact(&format!("tok {fake} end")), "tok sk-ant-oat01-<redacted> end");
        assert_eq!(redact("sk-ant-api03-short"), "sk-ant-api03-short");
        assert_eq!(redact("plain"), "plain");
    }

    #[test]
    fn settings_clamp() {
        let mut s = default_settings();
        s.insert("maxConcurrentPerAccount".into(), json!(99.7));
        s.insert("usageCap5h".into(), json!(150));
        clamp_settings(&mut s);
        assert_eq!(s["maxConcurrentPerAccount"], json!(50));
        assert_eq!(s["usageCap5h"], Value::Null);
        assert_eq!(s["usdEur"], json!(0.92));
    }
}


/// The client toward Anthropic. HTTP/2 multiplexes every agent's request on one connection: over HTTP/1 each concurrent
/// request opened its own TLS connection, and the bursts of new connections are what the home router's IDS blocked as a
/// "DoS Attack" (card eb410d92, evening of 09/12). The pings and TCP keepalive notice a connection the network dropped
/// silently within ~30 s, instead of leaving a request waiting for headers until the client gives up.
pub fn upstream_client() -> reqwest::Client {
    upstream_builder().build().expect("http client")
}

pub(crate) fn upstream_builder() -> reqwest::ClientBuilder {
    use std::time::Duration;
    reqwest::Client::builder()
        .pool_idle_timeout(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(10))
        .tcp_keepalive(Duration::from_secs(30))
        .http2_keep_alive_interval(Duration::from_secs(20))
        .http2_keep_alive_timeout(Duration::from_secs(10))
        .http2_keep_alive_while_idle(true)
}
