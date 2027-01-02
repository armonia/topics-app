//! The hub role of the single service (ex :3360, tracce R2, R3 e C2).
//! Native here: the hub API of hub-core (pace, gate, route, queue, override, hold, exhausted, attesa, heavy), the
//! backup of the Mac, the project settings and the safe close of a process. The heavy reads (board, Mac, processes,
//! services) are the Node hub's: while it runs (`--hub-upstream`) everything not native is forwarded
//! to it untouched; without it the reads go through `bridge` (one short-lived `hub-read.mjs` per read, with a copy).
//! The hub's pages are now in Topics: they answer 302.
use crate::bridge::Bridge;
use crate::macsample::{self, Ring};
use crate::procclose::{self, RealSys, Refusal, Sys};
use crate::reads::{Paths, Reads, system::System};
use crate::settings;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderValue, Method, Response, StatusCode, Uri, header};
use hub_core::api::Api;
use hub_core::conf::Conf;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// Where the hub's pages went (hub-smistamento). The fragment never reaches a server: the browser keeps the one of
/// the old bookmark across a 302 without one, and Topics opens the right place from it.
pub const TOPICS_URL: &str = "https://127.0.0.1:3333/";

/// Reads that tray and bridge ask for and that only the hub modules compute (see `bridge`). The system reads of `reads`
/// (`/api/machines`, `/api/services`, `/api/pc`, `/api/mac/trust`) are answered before this list; they come back here only
/// when their own source is missing (a trust round not made yet).
const BRIDGED: [&str; 9] = [
    "/api/machines", "/api/board", "/api/mac", "/api/mac/trust", "/api/automations/summary", "/api/alerts",
    "/api/forecast", "/api/services", "/api/pc",
];

const SAMPLE_EVERY: Duration = Duration::from_secs(15);
/// Five minutes without a read of `/api/mac` and the sampler stops by itself.
const SAMPLE_WHILE_READ_MS: u64 = 300_000;

pub struct Hub {
    core: Api,
    upstream: Option<String>,
    http: reqwest::Client,
    bridge: Bridge,
    /// The hub's config file as it is: project groups and the assistant's chats, for the names in `/api/mac`.
    config: Value,
    /// Native system reads (machines, services, PC, trust); the rest of the system reads go through `bridge`.
    sys: std::sync::Arc<System>,
    /// Reads answered natively (alerts, forecast, automations summary); what they cannot read goes to the bridge.
    reads: Reads,
    /// The instance root (`state/backup-mac.json`, `.git/modules/private`), not the service's state.
    root: PathBuf,
    ports: Vec<u16>,
    ring: Mutex<Ring>,
    last_mac_read: AtomicU64,
    /// Z1: l'upstream è il ponte di questo stesso servizio (`--bridge-port`), non il Node: le letture si fanno come senza.
    via_bridge: bool,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn json_reply(status: StatusCode, v: &Value) -> Response<Body> {
    let mut r = Response::new(Body::from(v.to_string()));
    *r.status_mut() = status;
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    r
}

fn raw_reply(status: u16, body: String) -> Response<Body> {
    let mut r = Response::new(Body::from(body));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    r
}

/// `/` of :3360 goes to Topics as it is; `/` of the account API (:3335) went to the hub's `#accounts`, now Topics'.
pub fn page_redirect(accounts: bool) -> Response<Body> {
    let mut r = Response::new(Body::empty());
    *r.status_mut() = StatusCode::FOUND;
    let to = if accounts { format!("{TOPICS_URL}#accounts") } else { TOPICS_URL.to_string() };
    r.headers_mut().insert(header::LOCATION, HeaderValue::from_str(&to).unwrap_or(HeaderValue::from_static(TOPICS_URL)));
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    r
}

fn query_pid(uri: &Uri) -> Option<u32> {
    uri.query()?.split('&').find_map(|kv| kv.strip_prefix("pid=")?.parse().ok())
}

/// The headers worth passing to the Node hub and back: the rest (host, length, connection) belongs to each hop.
const PASS_REQ: [header::HeaderName; 4] = [header::CONTENT_TYPE, header::ORIGIN, header::ACCEPT, header::USER_AGENT];
const PASS_RES: [header::HeaderName; 3] = [header::CONTENT_TYPE, header::CACHE_CONTROL, header::LOCATION];

impl Hub {
    pub fn new(upstream: Option<String>, ports: Vec<u16>, http: reqwest::Client) -> Hub {
        Hub::at(upstream, ports, http, None)
    }

    /// `home` moves the real files (queue, overrides, «Ti aspetta», backup) under another folder: for tests.
    pub fn at(upstream: Option<String>, ports: Vec<u16>, http: reqwest::Client, home: Option<PathBuf>) -> Hub {
        let conf = home.map_or_else(Conf::load, |h| Conf::under(&h));
        let root = conf.root();
        Hub {
            bridge: Bridge::new(conf.hub_dir.clone()),
            config: conf.raw().clone(),
            sys: std::sync::Arc::new(System::new(Paths::from_conf(&conf))),
            reads: Reads::new(conf.clone()),
            core: Api::live_with(upstream.clone(), ports.clone(), conf),
            upstream,
            http,
            root,
            ports,
            ring: Mutex::new(Ring::default()),
            last_mac_read: AtomicU64::new(0),
            via_bridge: false,
        }
    }

    /// L'upstream è il ponte (`--bridge-port`): ciò che non è nativo va lì, ma tutto il resto si comporta come senza Node.
    pub fn via_bridge(mut self) -> Hub {
        self.via_bridge = true;
        self
    }

    pub fn has_upstream(&self) -> bool {
        self.upstream.is_some() && !self.via_bridge
    }

    /// A page of this machine may write, any other page may not (the browser adds its Origin; curl and the tray none).
    fn origin_ok(&self, headers: &HeaderMap) -> bool {
        headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()).is_none_or(|o| crate::sb::hub::origin_allowed(o, &self.ports))
    }

    /// `None` = not answered here (the caller forwards it or passes it to the account API).
    pub async fn native(&self, method: &Method, uri: &Uri, headers: &HeaderMap, body: &Bytes) -> Option<Response<Body>> {
        let path = uri.path();
        // overview, feedback and the automations are answered by `sb::hub`; /api/live is the Node hub's
        let r2 = hub_core::api::serves(path) && path != "/api/overview" && path != "/api/live" && !path.starts_with("/api/feedback");
        if r2 {
            return Some(self.core.handle(method.clone(), uri, headers, body.clone()).await);
        }
        let write = method != Method::GET && method != Method::HEAD;
        if path == "/api/backup-mac" && method == Method::GET {
            return Some(self.backup_mac());
        }
        if path == "/api/mac/backup" && method == Method::GET {
            return Some(self.mac_backup());
        }
        if path == "/api/memory-sync" && method == Method::GET {
            return Some(self.memory_sync());
        }
        if path == "/api/project-settings" {
            if method == Method::GET {
                return Some(json_reply(StatusCode::OK, &settings::read(&settings::budgets_file())));
            }
            // while the Node hub runs it saves and refreshes its own copy of the projects at once: it keeps the write
            if method == Method::POST && !self.has_upstream() {
                if !self.origin_ok(headers) {
                    return Some(json_reply(StatusCode::FORBIDDEN, &json!({"error": "scrittura rifiutata: origine esterna"})));
                }
                let req: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
                return Some(match settings::save(&settings::budgets_file(), &req) {
                    Ok(v) => json_reply(StatusCode::OK, &v),
                    Err(e) => json_reply(StatusCode::BAD_REQUEST, &json!({ "error": e })),
                });
            }
            return None;
        }
        if path == "/api/mac/procs/start" && method == Method::GET {
            let Some(pid) = query_pid(uri) else { return Some(json_reply(StatusCode::BAD_REQUEST, &json!({"error": "pid mancante"}))) };
            return Some(match RealSys.read(pid) {
                Some(p) => json_reply(StatusCode::OK, &json!({ "pid": pid, "started": p.started })),
                None => json_reply(StatusCode::NOT_FOUND, &json!({"error": "processo non trovato"})),
            });
        }
        if path == "/api/mac/procs/close" && method == Method::POST {
            if !self.origin_ok(headers) {
                return Some(json_reply(StatusCode::FORBIDDEN, &json!({"error": "scrittura rifiutata: origine esterna"})));
            }
            return Some(self.close_proc(body).await);
        }
        if !write && !self.has_upstream() && path == "/api/mac/cpu" {
            return Some(match crate::reads::census_read::cpu_by_pid().await {
                Ok(v) => json_reply(StatusCode::OK, &v),
                Err(e) => json_reply(StatusCode::INTERNAL_SERVER_ERROR, &json!({ "error": e })),
            });
        }
        if !write && !self.has_upstream() && path == "/api/mac/procs" {
            let fresh = uri.query().is_some_and(|q| q.split('&').any(|kv| kv == "fresh=1"));
            return Some(match self.sys.procs.get(fresh).await {
                Ok(v) => json_reply(StatusCode::OK, &v),
                Err(e) => json_reply(StatusCode::INTERNAL_SERVER_ERROR, &json!({ "error": "censimento non disponibile", "detail": e.chars().take(200).collect::<String>() })),
            });
        }
        if !write && !self.has_upstream() {
            if let Some(v) = self.sys.serve(path, uri.query()).await {
                return Some(json_reply(StatusCode::OK, &v));
            }
        }
        if !write && BRIDGED.contains(&path) && !self.has_upstream() {
            return Some(self.bridged(uri).await);
        }
        None
    }

    /// The Mac's backup as Topics draws it (one line: last run and the runs before it), from the same state file.
    /// No module of the Node hub answered this path: every poll started a process to say 404.
    fn mac_backup(&self) -> Response<Body> {
        let state = std::fs::read_to_string(self.root.join("state/backup-mac.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
        let ticks = state.as_ref().and_then(|v| v["runs"].as_array());
        let (Some(v), Some(ticks), Some(last)) = (&state, ticks, ticks.and_then(|r| r.last())) else {
            return json_reply(StatusCode::NOT_FOUND, &json!({"error": "nessuno stato di backup"}));
        };
        let detail = if last["ok"] == json!(true) { Value::Null } else { v["last_error"].clone() };
        json_reply(StatusCode::OK, &json!({"last": {"at": last["at"], "ok": last["ok"], "detail": detail}, "ticks": ticks}))
    }

    /// Same JSON as server.mjs: the state written by scripts/backup-mac, plus when the private repo was last saved.
    fn backup_mac(&self) -> Response<Body> {
        let Some(mut v) = std::fs::read_to_string(self.root.join("state/backup-mac.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok())
        else {
            return json_reply(StatusCode::NOT_FOUND, &json!({"error": "nessuno stato di backup"}));
        };
        let head = self.root.join(".git/modules/private/logs/HEAD");
        if let (Some(o), Ok(m)) = (v.as_object_mut(), std::fs::metadata(head).and_then(|m| m.modified())) {
            if let Ok(d) = m.duration_since(std::time::UNIX_EPOCH) {
                o.insert("private_at".into(), json!(d.as_secs()));
            }
        }
        json_reply(StatusCode::OK, &v)
    }

    /// The state left by scripts/memory-sync/memory-sync-state after each night's sync of memories and harness
    /// (`state/memory-sync.json`). Always the same object, also before any round: the tray reads it as it is.
    fn memory_sync(&self) -> Response<Body> {
        let file: Value = std::fs::read_to_string(self.root.join("state/memory-sync.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
        let field = |k: &str| file.get(k).cloned().unwrap_or(Value::Null);
        let list = |k: &str| file.get(k).filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([]));
        json_reply(
            StatusCode::OK,
            &json!({
                "last_run": field("last_run"), "last_ok": field("last_ok"), "last_rc": field("last_rc"), "last_error": field("last_error"),
                "runs": list("runs"), "parts": list("parts"),
            }),
        )
    }

    async fn close_proc(&self, body: &Bytes) -> Response<Body> {
        let req: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
        let (Some(pid), Some(started)) = (req["pid"].as_u64(), req["started"].as_str().map(str::to_string)) else {
            return json_reply(StatusCode::BAD_REQUEST, &json!({"error": "servono pid e started (l'istante di nascita letto con /api/mac/procs/start)"}));
        };
        let r = tokio::task::spawn_blocking(move || procclose::close(&RealSys, pid as u32, &started, Duration::from_secs(5))).await;
        let (code, v) = match r {
            Ok(Ok(o)) => (StatusCode::OK, json!({ "ok": true, "pid": pid, "outcome": format!("{o:?}").to_lowercase() })),
            Ok(Err(Refusal::NotFound)) => (StatusCode::NOT_FOUND, json!({ "ok": false, "error": "processo non trovato" })),
            Ok(Err(Refusal::Reused { now })) => (StatusCode::CONFLICT, json!({ "ok": false, "error": "pid riusato: non è il processo visto", "startedNow": now })),
            Ok(Err(Refusal::System(why))) => (StatusCode::FORBIDDEN, json!({ "ok": false, "error": format!("non si chiude: {why}") })),
            Ok(Err(Refusal::Failed(e))) => (StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": e })),
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": e.to_string() })),
        };
        json_reply(code, &v)
    }

    async fn sample_once(&self) {
        let now = now_ms();
        if let Ok(Some(s)) = tokio::task::spawn_blocking(move || macsample::take(now)).await {
            self.ring.lock().unwrap_or_else(|e| e.into_inner()).push(s);
        }
    }

    /// The Mac sampler runs only while someone reads `/api/mac` (with the Node hub running, it has its own).
    pub fn spawn_sampler(self: &std::sync::Arc<Self>) -> Option<tokio::task::JoinHandle<()>> {
        if self.has_upstream() {
            return None;
        }
        let me = self.clone();
        Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(SAMPLE_EVERY).await;
                if now_ms().saturating_sub(me.last_mac_read.load(Ordering::Relaxed)) < SAMPLE_WHILE_READ_MS {
                    me.sample_once().await;
                }
            }
        }))
    }

    async fn bridged(&self, uri: &Uri) -> Response<Body> {
        let path = uri.path();
        if let Some(v) = self.native_read(path).await {
            return raw_reply(200, hub_core::js::stringify(&v));
        }
        let full = uri.path_and_query().map(|p| p.as_str()).unwrap_or(path);
        if path == "/api/mac" {
            // the backup is read from its file even when the rest of the Mac does not answer
            let backup = std::fs::read_to_string(self.root.join("state/backup-mac.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
            let mut v = self.mac(full).await;
            self.last_mac_read.store(now_ms(), Ordering::Relaxed);
            if self.ring.lock().unwrap_or_else(|e| e.into_inner()).0.is_empty() {
                self.sample_once().await;
            }
            let verdict = self.ring.lock().unwrap_or_else(|e| e.into_inner()).verdict(now_ms());
            if let Some(o) = v.as_object_mut() {
                o.insert("backup".into(), backup);
                // the snapshot knows the rate only after 60 s of its own samples: until then the ring's one
                if let Some((pages, debt)) = verdict.filter(|_| o.get("pagesReadBackPerS").is_none_or(Value::is_null)) {
                    o.insert("pagesReadBackPerS".into(), json!(pages));
                    o.insert("debtGBPerMin".into(), json!(debt));
                }
            }
            return json_reply(StatusCode::OK, &v);
        }
        match self.bridge.get(full).await {
            Ok(f) => raw_reply(f.status, f.body),
            Err(e) => json_reply(StatusCode::BAD_GATEWAY, &json!({ "error": "lettura non riuscita", "detail": e })),
        }
    }

    /// `/api/mac` computed here; where `vm_stat` does not answer (not macOS) the bridge still does.
    async fn mac(&self, full: &str) -> Value {
        if let Some(v) = self.sys.mac(&self.config, &self.root).await {
            return v;
        }
        match self.bridge.get(full).await {
            Ok(f) if f.status == 200 => serde_json::from_str::<Value>(&f.body).unwrap_or_else(|_| json!({})),
            _ => json!({}),
        }
    }

    /// The reads computed here (`reads`); `None` sends the read to the bridge.
    async fn native_read(&self, path: &str) -> Option<Value> {
        match path {
            "/api/alerts" => self.reads.alerts(),
            "/api/automations/summary" => self.reads.automations_summary(),
            "/api/forecast" => {
                // the quotas come from the bridge's copy of the overview (the one the pace already keeps warm)
                let ov = self.bridge.get("/api/overview").await.ok().filter(|f| f.status == 200)?;
                let ov: Value = serde_json::from_str(&ov.body).ok().filter(|v: &Value| v.get("providers").is_some_and(Value::is_array))?;
                Some(Reads::forecast(&ov))
            }
            _ => None,
        }
    }

    /// Everything not native goes to the Node hub (on its loopback port), status, type and body as they come,
    /// streamed: a 1 MB board is not held in this process.
    /// The bridge port (Z1): every hub read or write that is not native goes to a short-lived `hub-read.mjs`.
    pub async fn bridge_any(&self, method: &Method, uri: &Uri, body: &Bytes) -> Response<Body> {
        let full = uri.path_and_query().map(|p| p.as_str()).unwrap_or("/");
        if !uri.path().starts_with("/api/") {
            return json_reply(StatusCode::NOT_FOUND, &json!({"error": "not found"}));
        }
        // computed here on the main port: the bridge port answers the same, with no process
        if method == Method::GET && uri.path() == "/api/mac" {
            return self.bridged(uri).await;
        }
        let r = if method == Method::POST { self.bridge.post(full, body).await.map(|(s, b)| (s, b)) } else { self.bridge.get(full).await.map(|f| (f.status, f.body)) };
        match r {
            Ok((s, b)) => raw_reply(s, b),
            Err(e) => json_reply(StatusCode::BAD_GATEWAY, &json!({ "error": "lettura non riuscita", "detail": e })),
        }
    }

    pub async fn forward(&self, method: Method, uri: &Uri, headers: &HeaderMap, body: Bytes) -> Response<Body> {
        let Some(up) = &self.upstream else {
            return json_reply(StatusCode::NOT_IMPLEMENTED, &json!({"error": "not yet ported"}));
        };
        let url = format!("{}{}", up.trim_end_matches('/'), uri.path_and_query().map(|p| p.as_str()).unwrap_or("/"));
        let mut req = self.http.request(method, &url).timeout(Duration::from_secs(180)).body(body);
        for h in PASS_REQ.iter() {
            if let Some(v) = headers.get(h) {
                req = req.header(h, v);
            }
        }
        match req.send().await {
            Ok(r) => {
                let mut out = Response::builder().status(r.status().as_u16());
                for h in PASS_RES.iter() {
                    if let Some(v) = r.headers().get(h) {
                        out = out.header(h, v);
                    }
                }
                out.body(Body::from_stream(r.bytes_stream())).unwrap_or_else(|_| json_reply(StatusCode::BAD_GATEWAY, &json!({"error": "risposta dell'hub illeggibile"})))
            }
            Err(e) => json_reply(StatusCode::BAD_GATEWAY, &json!({"error": format!("hub Node non raggiungibile: {e}")})),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_go_to_topics_and_accounts_keep_their_place() {
        let r = page_redirect(false);
        assert_eq!(r.status(), StatusCode::FOUND);
        assert_eq!(r.headers()[header::LOCATION], TOPICS_URL);
        assert_eq!(page_redirect(true).headers()[header::LOCATION], "https://127.0.0.1:3333/#accounts");
    }

    /// The tray sums these over the pids of a unit: without the route the app starts `ps` itself.
    #[tokio::test]
    async fn the_cpu_of_every_process_is_served() {
        let h = Hub::at(None, vec![41360], reqwest::Client::new(), Some(std::env::temp_dir()));
        let r = h.native(&Method::GET, &"/api/mac/cpu".parse().unwrap(), &HeaderMap::new(), &Bytes::new()).await.expect("native");
        assert_eq!(r.status(), StatusCode::OK);
        let v: Value = serde_json::from_slice(&axum::body::to_bytes(r.into_body(), 1 << 22).await.unwrap()).unwrap();
        assert!(v["cpu"][std::process::id().to_string()].is_number(), "{v}");
        let parsed = crate::reads::census_read::parse_cpu("    1   0.0\n  345  12,5\nbad line\n");
        assert_eq!(Value::Object(parsed), json!({"1": 0.0, "345": 12.5}));
    }

    /// `/api/mac` is measured by the service: with no Node module to call it still has the whole answer.
    /// Only macOS has the tools it reads.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_mac_is_read_without_node() {
        let dir = std::env::temp_dir().join(format!("hub-mac-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let h = Hub::at(None, vec![41360], reqwest::Client::new(), Some(dir.clone()));
        let r = h.native(&Method::GET, &"/api/mac".parse().unwrap(), &HeaderMap::new(), &Bytes::new()).await.expect("native");
        let v: Value = serde_json::from_slice(&axum::body::to_bytes(r.into_body(), 1 << 22).await.unwrap()).unwrap();
        for k in ["cores", "effort", "history", "mem", "hogs", "trees", "paused", "backup"] {
            assert!(v.get(k).is_some(), "{k} missing: {v}");
        }
        assert!(!v["hogs"].as_array().unwrap().is_empty(), "{v}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// @covers HUBBR-24
    /// Topics polls this for its backup line: answered here, from the state file, with no Node process.
    #[tokio::test]
    async fn the_backup_line_is_served_from_the_state_file() {
        let dir = std::env::temp_dir().join(format!("hub-mac-backup-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("state")).unwrap();
        std::fs::write(dir.join("state/backup-mac.json"), r#"{"last_error":"disk full","runs":[{"at":3,"ok":true},{"at":9,"ok":false}]}"#).unwrap();
        let mut h = Hub::at(None, vec![41360], reqwest::Client::new(), Some(dir.clone()));
        h.root = dir.clone();
        let r = h.native(&Method::GET, &"/api/mac/backup".parse().unwrap(), &HeaderMap::new(), &Bytes::new()).await.expect("native");
        assert_eq!(r.status(), StatusCode::OK);
        let v: Value = serde_json::from_slice(&axum::body::to_bytes(r.into_body(), 1 << 16).await.unwrap()).unwrap();
        assert_eq!(v, json!({"last": {"at": 9, "ok": false, "detail": "disk full"}, "ticks": [{"at": 3, "ok": true}, {"at": 9, "ok": false}]}));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn r2_is_native_and_the_rest_is_not() {
        let dir = std::env::temp_dir().join(format!("hub-role-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // i file veri non si toccano: coda, override, «Ti aspetta» e diario sotto la cartella del test
        let h = Hub::at(None, vec![41360], reqwest::Client::new(), Some(dir.clone()));
        let get = |p: &str| p.parse::<Uri>().unwrap();
        for p in ["/api/queue", "/api/attesa", "/api/pace", "/api/gates", "/api/heavy", "/api/hold", "/api/override", "/api/route?task=x&class=mechanical"] {
            let r = h.native(&Method::GET, &get(p), &HeaderMap::new(), &Bytes::new()).await.expect(p);
            assert_eq!(r.status(), StatusCode::OK, "{p}");
        }
        // a write from a foreign page is refused, in hub-core's code too
        let mut evil = HeaderMap::new();
        evil.insert(header::ORIGIN, HeaderValue::from_static("http://evil.example"));
        let r = h.native(&Method::POST, &get("/api/queue"), &evil, &Bytes::from_static(b"{}")).await.unwrap();
        assert_eq!(r.status(), StatusCode::FORBIDDEN);
        let r = h.native(&Method::POST, &get("/api/mac/procs/close"), &evil, &Bytes::from_static(b"{}")).await.unwrap();
        assert_eq!(r.status(), StatusCode::FORBIDDEN);
        let r = h.native(&Method::POST, &get("/api/mac/procs/close"), &HeaderMap::new(), &Bytes::from_static(b"{}")).await.unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
        let r = h.native(&Method::POST, &get("/api/queue"), &HeaderMap::new(), &Bytes::from_static(br#"{"task":"t","dir":"/tmp"}"#)).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert!(dir.join(".cache/claude-usage-hub/queue.json").exists());
        assert_eq!(h.native(&Method::GET, &get("/api/backup-mac"), &HeaderMap::new(), &Bytes::new()).await.unwrap().status(), StatusCode::NOT_FOUND);
        std::fs::create_dir_all(dir.join(".local/share/usage-hub/state")).unwrap();
        std::fs::write(dir.join(".local/share/usage-hub/state/backup-mac.json"), r#"{"ok":true}"#).unwrap();
        assert_eq!(h.native(&Method::GET, &get("/api/backup-mac"), &HeaderMap::new(), &Bytes::new()).await.unwrap().status(), StatusCode::OK);
        // memory-sync: the full object also with no state file, then the file's own values
        let body = |r: Response<Body>| async move { serde_json::from_slice::<Value>(&axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap()).unwrap() };
        let r = h.native(&Method::GET, &get("/api/memory-sync"), &HeaderMap::new(), &Bytes::new()).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(body(r).await, json!({"last_run": null, "last_ok": null, "last_rc": null, "last_error": null, "runs": [], "parts": []}));
        std::fs::write(
            dir.join(".local/share/usage-hub/state/memory-sync.json"),
            r#"{"last_run":10,"last_ok":8,"last_rc":4,"last_error":"exit 4","runs":[{"at":8,"ok":true},{"at":10,"ok":false}],"parts":[{"name":"Memorie e regole","ok":false,"last_ok":8,"detail":"x"}],"extra":1}"#,
        )
        .unwrap();
        let v = body(h.native(&Method::GET, &get("/api/memory-sync"), &HeaderMap::new(), &Bytes::new()).await.unwrap()).await;
        assert_eq!((v["last_run"].clone(), v["last_ok"].clone(), v["last_rc"].clone(), v["last_error"].clone()), (json!(10), json!(8), json!(4), json!("exit 4")));
        assert_eq!(v["runs"].as_array().unwrap().len(), 2);
        assert_eq!(v["parts"][0]["name"], "Memorie e regole");
        assert!(v.get("extra").is_none(), "only the contract's keys go out");
        std::fs::write(dir.join(".local/share/usage-hub/state/memory-sync.json"), "{rotto").unwrap();
        let v = body(h.native(&Method::GET, &get("/api/memory-sync"), &HeaderMap::new(), &Bytes::new()).await.unwrap()).await;
        assert_eq!(v["runs"], json!([]), "a torn file answers like no state");
        for p in ["/api/overview", "/api/live", "/api/feedback", "/api/projects", "/api/diario"] {
            assert!(h.native(&Method::GET, &get(p), &HeaderMap::new(), &Bytes::new()).await.is_none(), "{p}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
