//! The hub API (traccia R2), one copy for the `hub-core` binary and `hub-service`.
use crate::conf::{Conf, RouteConf};
use crate::feedback::operator;
use crate::{attesa, js, pacing, route, store, wire};

use axum::{
    body::Bytes,
    http::{HeaderMap, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

struct Cfg {
    fixtures: Option<PathBuf>,
    state: PathBuf,
    live: bool,
    // dove stanno i file veri e come si comporta il classificatore: da configurazione (vedi `conf`)
    conf: Conf,
    route: RouteConf,
    // le porte da cui una pagina può scrivere (Origin), oltre a 3360
    ports: Vec<u16>,
    upstream: Option<String>,
    // ultime righe di ritmo lette, per portare avanti una lettura saltata (carryLastReading)
    last_rows: Mutex<Vec<Value>>,
    // progetti vivi dell'upstream (priorità e budget del progetto per gate e route), riletti ogni 30 s
    projects: Mutex<(f64, Value)>,
}

// Come il banco JS (test/golden/capture.mjs): il decisore in rete non c'è, risponde lo stub del caso o niente.
const DECIDER_OFF: &str = "decisore spento nel banco";

fn reply(status: StatusCode, body: &Value) -> Response {
    (status, [(header::CONTENT_TYPE, "application/json")], js::stringify(body)).into_response()
}

fn fail(e: impl std::fmt::Display) -> Response {
    reply(StatusCode::BAD_GATEWAY, &json!({ "error": e.to_string() }))
}

/// Tutto ciò che una richiesta legge: nel banco viene dal caso, dal vivo dai file e dall'upstream.
struct Ctx {
    now: f64,
    home: String,
    input: Value,
    overrides_file: PathBuf,
    queue_file: PathBuf,
    attesa_file: PathBuf,
    feedback_dir: PathBuf,
    diary_dir: PathBuf,
    projects_dir: PathBuf,
    budgets: js::Obj,
}

fn query_get(query: &str, key: &str) -> Option<String> {
    form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}

/// Nel banco la configurazione della rotta sta nei casi (`route-config.json`), mai nella casa di chi lo lancia.
fn bench_route(fixtures: &Path) -> RouteConf {
    let v = std::fs::read_to_string(fixtures.join("route-config.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
    RouteConf::from_value(&v)
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

fn write_seed(file: &Path, text: String) -> std::io::Result<()> {
    if let Some(d) = file.parent() { std::fs::create_dir_all(d)?; }
    std::fs::write(file, text)
}

async fn build_ctx(cfg: &Cfg, headers: &HeaderMap) -> Result<Ctx, Response> {
    if cfg.live {
        let c = &cfg.conf;
        let home = c.home.to_string_lossy().into_owned();
        let budgets = std::fs::read_to_string(c.budgets_file()).ok()
            .and_then(|t| js::parse_json(&t).ok()).and_then(|v| v.get("projects").and_then(|p| p.as_object().cloned())).unwrap_or_default();
        let overview = match &cfg.upstream {
            Some(u) => wire::get_json(u, "/api/overview", 20).await.unwrap_or(json!({})),
            None => json!({}),
        };
        let last_rows = cfg.last_rows.lock().map(|g| g.clone()).unwrap_or_default();
        let projects = live_projects(cfg).await;
        return Ok(Ctx {
            now: now_ms(), home: home.clone(),
            input: json!({ "overview": overview, "lastRows": last_rows, "projects": projects }),
            overrides_file: c.overrides_file(),
            queue_file: c.queue_file(),
            attesa_file: c.attesa_file(),
            feedback_dir: c.feedback_dir(),
            diary_dir: c.diary_dir(),
            projects_dir: c.projects_dir(),
            budgets,
        });
    }
    let name = headers.get("x-hub-case").and_then(|v| v.to_str().ok()).unwrap_or("");
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(reply(StatusCode::BAD_REQUEST, &json!({ "error": "x-hub-case mancante o non valido" })));
    }
    let file = cfg.fixtures.as_ref().map(|d| d.join("cases").join(name).join("input.json")).unwrap_or_default();
    let input = std::fs::read_to_string(&file).ok().and_then(|t| js::parse_json(&t).ok())
        .ok_or_else(|| reply(StatusCode::NOT_FOUND, &json!({ "error": format!("caso non trovato: {name}") })))?;
    let dir = cfg.state.join(name);
    let ctx = Ctx {
        now: js::num(input.get("now")),
        home: input.get("home").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(|| std::env::var("HOME").unwrap_or_default()),
        overrides_file: dir.join("overrides.json"), queue_file: dir.join("queue.json"), attesa_file: dir.join("ti-aspetta.jsonl"),
        feedback_dir: dir.join("feedback"), diary_dir: dir.join("diario"), projects_dir: dir.join("projects"),
        budgets: input.get("budgets").and_then(|v| v.as_object().cloned()).unwrap_or_default(),
        input,
    };
    // il registro del caso, copiato da capo a ogni richiesta che riparte: i casi non si sporcano fra loro
    if headers.contains_key("x-hub-reset") || !dir.exists() {
        let _ = std::fs::remove_dir_all(&dir);
        let seed = |k: &str| ctx.input.get(k).and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let r = write_seed(&ctx.attesa_file, seed("attesaLog").iter().map(|r| format!("{}\n", js::stringify(r))).collect())
            .and_then(|_| write_seed(&ctx.overrides_file, format!("{}\n", serde_json::to_string_pretty(&Value::Array(seed("overrides"))).unwrap_or_default())))
            .and_then(|_| write_seed(&ctx.queue_file, js::stringify(&json!({ "items": seed("queue") }))))
            .and_then(|_| std::fs::create_dir_all(&ctx.feedback_dir))
            .and_then(|_| {
                // un progetto di prova con il suo .git: la card «card:<progetto>-xxxxxx/id» lo riconosce
                for p in ctx.input.get("repos").and_then(|v| v.as_array()).into_iter().flatten().filter_map(|x| x.as_str()) {
                    std::fs::create_dir_all(ctx.projects_dir.join(p).join(".git"))?;
                }
                Ok(())
            });
        if let Err(e) = r {
            return Err(reply(StatusCode::INTERNAL_SERVER_ERROR, &json!({ "error": e.to_string() })));
        }
    }
    Ok(ctx)
}

async fn live_projects(cfg: &Cfg) -> Value {
    let Some(up) = &cfg.upstream else { return json!([]) };
    let fresh = cfg.projects.lock().ok().filter(|g| now_ms() - g.0 < 30_000.0).map(|g| g.1.clone());
    if let Some(p) = fresh { return p; }
    let got = wire::get_json(up, "/api/live", 20).await.ok().and_then(|v| v.get("projects").cloned());
    let mut g = cfg.projects.lock().unwrap_or_else(|e| e.into_inner());
    // se l'upstream non risponde si tiene l'ultima lettura buona
    if let Some(p) = got { *g = (now_ms(), p); } else { g.0 = now_ms() - 25_000.0; }
    g.1.clone()
}

fn pace_rows(cfg: &Cfg, ctx: &Ctx) -> Vec<js::Obj> {
    let rows = pacing::build_pace(ctx.input.get("overview").unwrap_or(&json!({})), ctx.now);
    let last = ctx.input.get("lastRows").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let rows = pacing::carry_last_reading(rows, &last, ctx.now);
    if cfg.live && let Ok(mut g) = cfg.last_rows.lock() {
        *g = rows.iter().cloned().map(Value::Object).collect();
    }
    rows
}

fn read_overrides(ctx: &Ctx) -> Vec<Value> {
    store::active(&store::load_overrides(&ctx.overrides_file), ctx.now)
}

fn q_from(uri: &Uri) -> String {
    uri.query().unwrap_or("").to_string()
}

fn url_matches(url: &str, prefix: &str) -> bool {
    url.starts_with(prefix)
}

/// Endpoints this module answers; `/api/live` and `/api/overview` only live (they come from the upstream).
pub fn serves(path: &str) -> bool {
    let is = |p: &str| path == p;
    is("/api/pace") || is("/api/attesa") || is("/api/gates") || is("/api/overview") || is("/api/live") || is("/api/heavy") || is("/api/exhausted")
        || path.starts_with("/api/route") || path.starts_with("/api/gate") || path.starts_with("/api/queue") || path.starts_with("/api/override")
        || path.starts_with("/api/hold") || path.starts_with("/api/feedback")
}

/// The hub API (pace, gate, route, queue, override, hold, exhausted, attesa, heavy): one copy, served by the `hub-core`
/// binary and by `hub-service`.
pub struct Api {
    cfg: Cfg,
}

impl Api {
    /// Bench: every request picks its case with `x-hub-case` from `fixtures`.
    pub fn bench(fixtures: PathBuf, state: PathBuf, port: u16) -> Api {
        let route = bench_route(&fixtures);
        Api { cfg: Cfg { fixtures: Some(fixtures), state, live: false, conf: Conf::load(), route, ports: vec![port], upstream: None, last_rows: Mutex::new(vec![]), projects: Mutex::new((0.0, json!([]))) } }
    }

    /// Live: real clock and files; what is computed elsewhere comes from `upstream`.
    pub fn live(upstream: Option<String>, ports: Vec<u16>) -> Api {
        Api::live_at(upstream, ports, None)
    }

    /// Live with the real files under `home` instead of $HOME (the env overrides still win).
    pub fn live_at(upstream: Option<String>, ports: Vec<u16>, home: Option<PathBuf>) -> Api {
        Api::live_with(upstream, ports, home.map_or_else(Conf::load, |h| Conf::under(&h)))
    }

    /// Live with an explicit configuration (where the files are, how the route behaves).
    pub fn live_with(upstream: Option<String>, ports: Vec<u16>, conf: Conf) -> Api {
        let state = std::env::temp_dir().join(format!("hub-core-{}", std::process::id()));
        let route = conf.route();
        Api { cfg: Cfg { fixtures: None, state, live: true, conf, route, ports, upstream, last_rows: Mutex::new(vec![]), projects: Mutex::new((0.0, json!([]))) } }
    }

    pub async fn handle(&self, method: Method, uri: &Uri, headers: &HeaderMap, body: Bytes) -> Response {
        handle(&self.cfg, method, uri, headers, body).await
    }
}

async fn handle(cfg: &Cfg, method: Method, uri: &Uri, headers: &HeaderMap, body: Bytes) -> Response {
    let url = uri.path_and_query().map_or("", |p| p.as_str()).to_string();
    let path = uri.path().to_string();
    if !path.starts_with("/api/") {
        return reply(StatusCode::NOT_IMPLEMENTED, &json!({ "error": "not yet ported" }));
    }
    // Le scritture solo da questa macchina: una pagina web qualsiasi può fare POST a 127.0.0.1, ma il browser ci mette la sua Origin.
    if method != Method::GET && method != Method::HEAD {
        if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
            let ok = ["127.0.0.1", "localhost"].iter().any(|h| [3360u16].iter().chain(&cfg.ports).any(|p| origin == format!("http://{h}:{p}")));
            if !ok {
                return reply(StatusCode::FORBIDDEN, &json!({ "error": format!("scrittura rifiutata: origine esterna {origin}") }));
            }
        }
    }
    let query = q_from(uri);
    let is = |p: &str| path == p;
    let ported = serves(&path);
    let live_only = is("/api/live") || is("/api/overview");
    if !ported || (live_only && !cfg.live) {
        return reply(StatusCode::NOT_IMPLEMENTED, &json!({ "error": "not yet ported" }));
    }
    // sono proxati: li calcola l'upstream (script e file che il servizio sempre acceso non deve portarsi dietro)
    if is("/api/live") {
        return match &cfg.upstream {
            Some(u) => match wire::get_raw(u, &url, 120).await { Ok((s, b)) => (StatusCode::from_u16(s).unwrap_or(StatusCode::BAD_GATEWAY), [(header::CONTENT_TYPE, "application/json")], b).into_response(), Err(e) => fail(e) },
            None => fail("upstream non configurato"),
        };
    }
    if is("/api/overview") {
        return match &cfg.upstream {
            Some(u) => match wire::get_raw(u, &url, 20).await { Ok((_, b)) => ([(header::CONTENT_TYPE, "application/json")], b).into_response(), Err(e) => reply(StatusCode::OK, &json!({ "ok": false, "error": e.to_string() })) },
            None => reply(StatusCode::OK, &json!({ "ok": false, "error": "upstream non configurato" })),
        };
    }
    let ctx = match build_ctx(cfg, headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let pq = |k: &str| query_get(&query, k);
    let text = String::from_utf8_lossy(&body).to_string();
    let read_json = || js::parse_json(if text.trim().is_empty() { "{}" } else { &text });
    let ok = |v: Value| reply(StatusCode::OK, &v);

    if path.starts_with("/api/queue") {
        return match method {
            Method::POST => {
                let b = match read_json() { Ok(v) => v, Err(e) => return fail(e) };
                let env = store::EnqueueEnv { now: ctx.now, home: &ctx.home, projects_dir: &ctx.projects_dir };
                match store::enqueue(&b, &ctx.queue_file, &env) {
                    Ok(item) => {
                        if !js::truthy(item.get("dedup")) { diary(&ctx, "delega", "coda", &store::queue_diary_line(&item)); }
                        ok(item)
                    }
                    Err(e) => fail(e),
                }
            }
            Method::DELETE => ok(json!({ "ok": store::cancel(pq("id").as_deref(), &ctx.queue_file) })),
            _ => ok(json!({ "items": store::load_queue(&ctx.queue_file) })),
        };
    }
    if path.starts_with("/api/override") || path.starts_with("/api/hold") {
        let hold = path.starts_with("/api/hold");
        return match method {
            Method::POST => {
                let b = match read_json() { Ok(v) => v, Err(e) => return fail(e) };
                match if hold { store::add_hold(&b, ctx.now, &ctx.overrides_file) } else { store::add_override(&b, ctx.now, &ctx.overrides_file) } {
                    Ok(o) => ok(o),
                    Err(e) => fail(e),
                }
            }
            Method::DELETE => {
                let n = if hold { store::revoke_hold(ctx.now, &ctx.overrides_file) } else { store::revoke_override(pq("provider").as_deref(), ctx.now, &ctx.overrides_file) };
                match n { Ok(n) => ok(json!({ "removed": n })), Err(e) => fail(e) }
            }
            _ => ok(Value::Array(read_overrides(&ctx).into_iter().filter(|o| !js::truthy(o.get("exhausted")) && js::truthy(o.get("hold")) == hold).collect())),
        };
    }
    if is("/api/exhausted") && method == Method::POST {
        let b = match read_json() { Ok(v) => v, Err(e) => return fail(e) };
        return match store::add_exhausted(&b, ctx.now, &ctx.overrides_file) {
            Ok(o) => ok(o),
            Err(e) => reply(StatusCode::BAD_REQUEST, &json!({ "error": e })),
        };
    }
    if path.starts_with("/api/feedback") {
        if method == Method::POST {
            let b = match read_json() { Ok(v) => v, Err(e) => return fail(e) };
            let by = operator();
            let mut probe = json!({ "by": by, "src": "hub" });
            if let (Some(p), Some(o)) = (probe.as_object_mut(), b.as_object()) { for (k, v) in o { p.insert(k.clone(), v.clone()); } }
            if let Some(err) = store::validate_feedback(&probe) {
                return reply(StatusCode::BAD_REQUEST, &json!({ "error": err }));
            }
            // «cambia» accoda anche una richiesta di modifica che ha bisogno del modello delle automazioni: la fa l'upstream
            if js::is_str(b.get("kind"), "vote") && js::is_str(b.get("v"), "cambia") {
                return match &cfg.upstream {
                    Some(u) => match wire::post_raw(u, &url, &text, 30).await { Ok((s, r)) => (StatusCode::from_u16(s).unwrap_or(StatusCode::BAD_GATEWAY), [(header::CONTENT_TYPE, "application/json")], r).into_response(), Err(e) => fail(e) },
                    None => reply(StatusCode::NOT_IMPLEMENTED, &json!({ "error": "not yet ported" })),
                };
            }
            return match store::append_feedback(&b, &ctx.feedback_dir, ctx.now, &by) {
                Ok(row) => ok(json!({ "ok": true, "row": row, "queued": null })),
                Err(e) => fail(e),
            };
        }
        // le letture del feedback (stato per chiave, aperti) vengono dal modello delle automazioni
        return match &cfg.upstream {
            Some(u) => match wire::get_raw(u, &url, 30).await { Ok((s, b)) => (StatusCode::from_u16(s).unwrap_or(StatusCode::BAD_GATEWAY), [(header::CONTENT_TYPE, "application/json")], b).into_response(), Err(e) => fail(e) },
            None => reply(StatusCode::NOT_IMPLEMENTED, &json!({ "error": "not yet ported" })),
        };
    }
    if is("/api/attesa") {
        if method == Method::POST {
            let b = match read_json() { Ok(v) => v, Err(e) => return fail(e) };
            if let Some(err) = attesa::validate(&b) {
                return reply(StatusCode::BAD_REQUEST, &json!({ "error": err }));
            }
            return match attesa::write_attesa(&b, &ctx.attesa_file, ctx.now) {
                Ok(row) => ok(json!({ "ok": true, "row": row })),
                Err(e) => fail(e),
            };
        }
        // server.mjs riordina ciò che readAttesa ha già ordinato: con un comparatore incoerente il secondo giro sposta ancora
        let mut items = attesa::read_attesa(&ctx.attesa_file, ctx.now);
        js::sort_by(&mut items, attesa::by_urgency);
        return ok(json!({ "at": js::n(ctx.now), "items": items }));
    }

    // ritmo, gate, rotta: tutti partono dalle righe di ritmo
    let rows = pace_rows(cfg, &ctx);
    let overrides = read_overrides(&ctx);
    let empty = json!([]);
    let projects = ctx.input.get("projects").unwrap_or(&empty);
    if is("/api/pace") {
        return ok(Value::Array(rows.into_iter().map(Value::Object).collect()));
    }
    if is("/api/heavy") {
        let live: Vec<&js::Obj> = rows.iter().filter(|r| js::num(r.get("used")) < 100.0 && !js::nullish(r.get("last24h"))).collect();
        let pick = |r: &js::Obj, extra: bool| {
            let mut m = js::Obj::new();
            for k in ["provider", "account", "last24h", "perDay"] { m.insert(k.into(), r.get(k).cloned().unwrap_or(Value::Null)); }
            if extra { m.insert("used".into(), r.get("used").cloned().unwrap_or(Value::Null)); }
            Value::Object(m)
        };
        let over: Vec<Value> = live.iter().filter(|r| js::num(r.get("last24h")) > js::num(r.get("perDay")) && js::num(r.get("resetsAt")) - ctx.now >= 86_400_000.0).map(|r| pick(r, false)).collect();
        let today: Vec<Value> = live.iter().map(|r| pick(r, true)).collect();
        let sessions = match (&cfg.upstream, cfg.live) {
            (Some(u), true) => wire::get_json(u, "/api/heavy", 20).await.ok().and_then(|v| v.get("sessions").cloned()).unwrap_or(json!([])),
            _ => ctx.input.get("heavySessions").cloned().unwrap_or(json!([])),
        };
        return ok(json!({ "over": over, "today": today, "sessions": sessions }));
    }
    if is("/api/gates") {
        let mut classes = js::Obj::new();
        for c in ["interattivo", "gusto", "massivo", "batch"] {
            let g = match pacing::gate(&rows, c, &pacing::GateOpts { now: ctx.now, reserve: cfg.route.reserves.claude, skip: vec![], provider: None, project: None, overrides: &overrides, conf: &cfg.route }) { Ok(g) => g, Err(e) => return fail(e) };
            let mut m = js::Obj::new();
            m.insert("order".into(), json!(cfg.route.class_order(c).unwrap_or_default()));
            m.extend(g);
            classes.insert(c.into(), Value::Object(m));
        }
        let mut brakes = js::Obj::new();
        for p in ["muse", "codex"] {
            let g = match pacing::gate(&rows, "batch", &pacing::GateOpts { now: ctx.now, reserve: cfg.route.reserves.claude, skip: vec![], provider: Some(p.into()), project: None, overrides: &overrides, conf: &cfg.route }) { Ok(g) => g, Err(e) => return fail(e) };
            brakes.insert(p.into(), Value::Object(g));
        }
        return ok(json!({ "classes": classes, "brakes": brakes, "providers": pacing::provider_states(&rows, ctx.now, &overrides, &cfg.route), "overrides": overrides, "reserve": js::n(cfg.route.reserves.claude) }));
    }
    if url_matches(&url, "/api/gate") {
        let project = route::project_for(projects, pq("project").as_deref().unwrap_or(""), "", None, &ctx.budgets, &ctx.home);
        let skip: Vec<String> = pq("skip").unwrap_or_default().split(',').filter(|s| !s.is_empty()).map(str::to_string).collect();
        let reserve = pq("reserve").filter(|r| !r.is_empty()).map_or(cfg.route.reserves.claude, |r| js::num(Some(&Value::from(r))));
        let opts = pacing::GateOpts { now: ctx.now, reserve, skip, provider: None, project: Some(&project), overrides: &overrides, conf: &cfg.route };
        return match pacing::gate(&rows, &pq("class").unwrap_or_else(|| "batch".into()), &opts) { Ok(g) => ok(Value::Object(g)), Err(e) => fail(e) };
    }
    // /api/route
    let project = pq("project").unwrap_or_default();
    let task = pq("task").unwrap_or_default();
    let info = route::project_for(projects, &project, &task, pq("priority").as_deref(), &ctx.budgets, &ctx.home);
    let cls = pq("class");
    // dal vivo il decisore dei compiti lo ha l'upstream (rete); senza, o se tace, valgono le regole
    let stub = if cfg.live && cls.as_deref().is_none_or(str::is_empty) {
        match &cfg.upstream {
            Some(u) => wire::get_json(u, &format!("/api/route?{query}"), 20).await.ok().filter(|v| v.get("cls").is_some()),
            None => None,
        }
    } else { ctx.input.get("classify").cloned() };
    let off = if cfg.live { "decisore non raggiungibile" } else { DECIDER_OFF };
    let classify = move |_: &str| stub.clone().ok_or_else(|| off.to_string());
    let writer = pq("writer").unwrap_or_default();
    let q = route::RouteReq { task: &task, project: &project, project_info: Some(&info), cls: cls.as_deref(), writer: &writer, overrides: &overrides, conf: &cfg.route, now: ctx.now };
    match route::route(&rows, &q, &classify) {
        Ok(r) => ok(Value::Object(r)),
        Err(e) => fail(e),
    }
}

/// Una riga del diario dell'hub (file del giorno nel fuso del dispositivo, append): il diario non deve fermare chi scrive.
fn diary(ctx: &Ctx, source: &str, kind: &str, text: &str) {
    let day = crate::fuso::local_day(ctx.now);
    let row = json!({ "ts": js::n(ctx.now), "source": source, "text": text, "kind": kind, "outcome": "ok" });
    let _ = std::fs::create_dir_all(&ctx.diary_dir);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(ctx.diary_dir.join(format!("{day}.jsonl"))) {
        use std::io::Write;
        let _ = writeln!(f, "{}", js::stringify(&row));
    }
}

