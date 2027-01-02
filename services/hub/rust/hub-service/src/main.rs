//! hub-service: il servizio unico dell'hub (traccia R1). Un processo, un listener principale più alias,
//! `/health`, stato sotto un solo scrittore, log. Ruolo hub (C2, ex :3360): le API native rispondono qui, il resto va al
//! Node dell'hub su `--hub-upstream` (porta interna su loopback), le pagine rimandano a Topics con un 302.
//! Le porte vive (3336, 3335, 3360) si prendono solo con `--live` (C1: il servizio sotto launchd); senza, il binario gira solo da banco.
//! R4: the main port is the message proxy (ex :3336, also on ::1), `--api-alias` is the account API (ex :3335).
use axum::{
    Router,
    extract::State,
    http::{Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use hub_core::conf::Conf;
use hub_service::handover::{self, Control, Order};
use hub_service::hub::{self, Hub};
use hub_service::sb::{Config, Sb};
use hub_service::{LIVE_PORTS, arg};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct Svc {
    started: std::time::Instant,
    log: Mutex<File>,
}

impl Svc {
    fn log(&self, line: &str) {
        eprintln!("{line}");
        if let Ok(mut f) = self.log.lock() {
            let _ = writeln!(f, "{line}");
        }
    }
}

fn json(status: StatusCode, body: String) -> Response {
    (status, [(header::CONTENT_TYPE, "application/json")], body).into_response()
}

/// The hub role (ex :3360) and the account API (ex :3335) share this: the service log, the account state and the
/// hub API.
struct HubRole {
    svc: Arc<Svc>,
    sb: Arc<Sb>,
    hub: Arc<Hub>,
    ports: Vec<u16>,
}

const BODY_LIMIT: usize = 8 * 1024 * 1024;

/// Una richiesta sulle porte API: chi ha passato il posto non risponde più (la copia giusta è dal successore), chi lo
/// sta per passare aspetta che le scritture in corso finiscano. Il 503 tocca solo a chi ha aperto la connessione prima
/// della pausa e manda la richiesta dopo. `/api/refresh` non si conta: lo copre il fermo dei rinnovi, e durante il
/// passaggio aspetta quello, cioè proprio chi aspetterebbe lui.
async fn api_turn(req: axum::extract::Request, then: impl AsyncFnOnce(axum::extract::Request) -> Response) -> Response {
    if handover::frozen() {
        return closing(json(StatusCode::SERVICE_UNAVAILABLE, "{\"error\":\"riavvio in corso, riprova\"}".into()));
    }
    let writes = req.method() != Method::GET && req.method() != Method::HEAD && !req.uri().path().ends_with("/api/refresh");
    let _writing = writes.then(handover::WriteGuard::begin);
    closing(then(req).await)
}

/// Una connessione per richiesta: sul loopback non costa niente, e così nessun client ha in tasca una connessione di un
/// worker che se ne sta andando proprio mentre ci scrive la richiesta dopo.
fn closing(mut r: Response) -> Response {
    r.headers_mut().insert(header::CONNECTION, axum::http::HeaderValue::from_static("close"));
    r
}

async fn hub_role(State(h): State<Arc<HubRole>>, req: axum::extract::Request) -> Response {
    api_turn(req, async |req| handle(&h, req).await).await
}

async fn handle(h: &HubRole, req: axum::extract::Request) -> Response {
    let path = req.uri().path().to_string();
    if req.method() == Method::GET && path == "/health" {
        return json(StatusCode::OK, format!(
            "{{\"status\":\"ok\",\"service\":\"hub-service\",\"uptime\":{},\"build\":{{\"commit\":\"{}\",\"tree\":\"{}\"}}}}",
            h.svc.started.elapsed().as_secs(),
            env!("HUB_BUILD_COMMIT"),
            env!("HUB_BUILD_TREE")
        ));
    }
    // the hub's own prefix for the account API (and the one from before the rename): same router, no hop through Node
    for prefix in ["/switchboard", "/vdm"] { // legacy-alias: vecchio prefisso di rotta
        if let Some(rest) = path.strip_prefix(prefix).filter(|r| r.starts_with('/')) {
            let (mut parts, body) = req.into_parts();
            let pq = parts.uri.query().map(|q| format!("{rest}?{q}")).unwrap_or_else(|| rest.to_string());
            parts.uri = pq.parse().unwrap_or_default();
            return api_with_guard(h, axum::extract::Request::from_parts(parts, body)).await;
        }
    }
    if !path.starts_with("/api/") {
        if req.method() == Method::GET || req.method() == Method::HEAD {
            return hub::page_redirect(false);
        }
        return json(StatusCode::NOT_FOUND, "{\"error\":\"not found\"}".to_string());
    }
    let (parts, body) = req.into_parts();
    let body = axum::body::to_bytes(body, BODY_LIMIT).await.unwrap_or_default();
    if let Some(r) = h.hub.native(&parts.method, &parts.uri, &parts.headers, &body).await {
        return r;
    }
    if hub_service::sb::hub::is_hub_path(parts.uri.path()) {
        if let Some(r) = origin_refused(&parts, &h.ports) {
            return r;
        }
        if let Some(r) = h.sb.hub_api(&parts.method, parts.uri.path(), parts.uri.query().unwrap_or(""), &body).await {
            return r;
        }
    }
    h.hub.forward(parts.method, &parts.uri, &parts.headers, body).await
}

/// The bridge port (Z1): hub-core and switchboard ask here what the Node hub used to answer.
async fn bridge_role(State(h): State<Arc<HubRole>>, req: axum::extract::Request) -> Response {
    api_turn(req, async |req| {
        let (parts, body) = req.into_parts();
        let body = axum::body::to_bytes(body, BODY_LIMIT).await.unwrap_or_default();
        h.hub.bridge_any(&parts.method, &parts.uri, &body).await
    })
    .await
}

fn origin_refused(parts: &axum::http::request::Parts, ports: &[u16]) -> Option<Response> {
    if parts.method == Method::GET || parts.method == Method::HEAD {
        return None;
    }
    let origin = parts.headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())?;
    (!hub_service::sb::hub::origin_allowed(origin, ports))
        .then(|| json(StatusCode::FORBIDDEN, serde_json::json!({"error": format!("scrittura rifiutata: origine esterna {origin}")}).to_string()))
}

/// The account API (ex :3335): the hub API first (native), writes to the hub endpoints only from this machine
/// (see `sb::hub::origin_allowed`), then switchboard's router.
async fn api_with_guard(h: &HubRole, req: axum::extract::Request) -> Response {
    let (parts, body) = req.into_parts();
    let body = axum::body::to_bytes(body, BODY_LIMIT).await.unwrap_or_default();
    if let Some(r) = h.hub.native(&parts.method, &parts.uri, &parts.headers, &body).await {
        return r;
    }
    if hub_service::sb::hub::is_hub_path(parts.uri.path()) {
        if let Some(r) = origin_refused(&parts, &h.ports) {
            return r;
        }
    }
    h.sb.handle_api(parts.method, parts.uri.path(), parts.uri.query().unwrap_or(""), body).await
}

/// Un solo scrittore sullo stato: un file di blocco creato in modo esclusivo, con il pid; un blocco di un
/// processo morto si riprende.
fn take_lock(state: &PathBuf) -> Result<PathBuf, String> {
    fs::create_dir_all(state).map_err(|e| e.to_string())?;
    let lock = state.join("hub-service.lock");
    for _ in 0..2 {
        match OpenOptions::new().write(true).create_new(true).open(&lock) {
            Ok(mut f) => {
                let _ = write!(f, "{}", std::process::id());
                return Ok(lock);
            }
            Err(_) => {
                let pid = fs::read_to_string(&lock).unwrap_or_default();
                let alive = pid.trim().parse::<u32>().ok().is_some_and(|p| hub_service::rss_mb(p).is_some());
                if alive {
                    return Err(format!("lo stato ha già uno scrittore (pid {})", pid.trim()));
                }
                let _ = fs::remove_file(&lock);
            }
        }
    }
    Err("blocco dello stato non preso".into())
}

/// Clients that take the base URL without `/v1` (the jcode binary) call `/messages`: the Messages API lives at
/// `/v1/messages`, so the unversioned path is rewritten before routing. Anything else passes untouched.
fn with_api_version(url: String) -> String {
    let path = url.split('?').next().unwrap_or("");
    if path == "/messages" || path.starts_with("/messages/") {
        format!("/v1{url}")
    } else {
        url
    }
}

async fn proxy_role(State(sb): State<Arc<Sb>>, req: axum::extract::Request) -> Response {
    let (parts, body) = req.into_parts();
    let url = parts.uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    let url = with_api_version(url);
    closing(sb.handle_proxy(parts.method, url, parts.headers, body).await)
}

async fn api_role(State(h): State<Arc<HubRole>>, req: axum::extract::Request) -> Response {
    api_turn(req, async |req| api_with_guard(&h, req).await).await
}

/// Le porte, nell'ordine in cui il supervisore le passa al worker.
#[derive(Clone, Copy, PartialEq)]
enum Role {
    Proxy,
    Api,
    Hub,
    Bridge,
}

struct Bind {
    role: Role,
    host: &'static str,
    port: u16,
}

/// Il proxy risponde su IPv4 e IPv6: un client che risolve localhost in ::1 non deve trovare la porta chiusa.
fn binds(main_port: u16, api: &[u16], hub: &[u16], bridge: Option<u16>) -> Vec<Bind> {
    let local = |role, port| Bind { role, host: "127.0.0.1", port };
    let mut v = vec![local(Role::Proxy, main_port), Bind { role: Role::Proxy, host: "::1", port: main_port }];
    v.extend(api.iter().map(|p| local(Role::Api, *p)));
    v.extend(hub.iter().map(|p| local(Role::Hub, *p)));
    v.extend(bridge.map(|p| local(Role::Bridge, p)));
    v
}

/// Le porte si riprovano per qualche secondo: un worker di prima può non essere ancora uscito.
fn open_ports(binds: &[Bind], patience: Duration) -> Result<Vec<std::net::TcpListener>, String> {
    let end = std::time::Instant::now() + patience;
    let mut out = Vec::new();
    for b in binds {
        loop {
            match std::net::TcpListener::bind((b.host, b.port)) {
                Ok(l) => {
                    out.push(l);
                    break;
                }
                Err(e) if std::time::Instant::now() >= end => return Err(format!("porta {} su {}: {e}", b.port, b.host)),
                Err(_) => std::thread::sleep(Duration::from_millis(200)),
            }
        }
    }
    Ok(out)
}

/// I lavori che un worker fa solo finché il posto è suo.
struct Duty {
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Duty {
    fn start(sb: &Arc<Sb>, hub: &Arc<Hub>, brake: Option<&(hub_service::shed_live::Shared, String, PathBuf)>) -> Duty {
        let mut tasks = sb.spawn_background();
        tasks.extend(hub.spawn_sampler());
        // R5: il freno del Mac e il trust girano qui (prima nel Node dell'hub: si accende uno solo dei due, vedi --shed)
        if let Some((b, node, dir)) = brake {
            tasks.extend(hub_service::shed_live::spawn(b.clone(), node.clone(), dir.clone()));
        }
        Duty { tasks }
    }

    fn stop(&mut self) {
        self.tasks.drain(..).for_each(|t| t.abort());
    }
}

/// Il passaggio non si fa adesso: il supervisore risponde «resume» e si torna come prima.
async fn refuse(ctl: &mut Option<Control>, why: &str) {
    if let Some(c) = ctl {
        c.say(&format!("refused: {why}")).await;
    }
}

/// Quanto si aspettano le risposte in corso prima di uscire lo stesso.
const DRAIN_MAX: Duration = Duration::from_secs(20 * 60);
/// Le API no: un flusso di log aperto non finisce mai. Una lettura a freddo del ponte (una scansione intera) sì.
const DRAIN_API_MAX: Duration = Duration::from_secs(90);

fn flag_ports(args: &[String], name: &str) -> Vec<u16> {
    args.iter().enumerate().filter(|(_, a)| *a == name).map(|(i, _)| args.get(i + 1).and_then(|p| p.parse().ok()).unwrap_or(0)).collect()
}

/// `hub-service handoff-accounts --state DIR --to DIR --epoch N`: passa la cartella `accounts/` al nuovo nodo
/// principale (copia, epoca nuova nella copia, sorgente rinominata in `accounts.passato-N`). Da fermo: l'hub di
/// questo stato va spento prima, o almeno non deve star rinnovando (il lock lo dice).
fn handoff_command(args: &[String]) -> ! {
    let (Some(state), Some(to), Some(epoch)) = (arg(args, "--state"), arg(args, "--to"), arg(args, "--epoch").and_then(|e| e.parse::<u64>().ok())) else {
        eprintln!("uso: hub-service handoff-accounts --state DIR --to DIR --epoch N");
        std::process::exit(2);
    };
    match hub_service::sb::epoch::handoff_accounts(&PathBuf::from(state), &PathBuf::from(to), epoch) {
        Ok(past) => {
            println!("{}", past.display());
            std::process::exit(0);
        }
        Err(e) => {
            eprintln!("passaggio rifiutato: {e}");
            std::process::exit(1);
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("handoff-accounts") {
        handoff_command(&args);
    }
    let main_port: u16 = arg(&args, "--port").and_then(|p| p.parse().ok()).unwrap_or(0);
    let hub_aliases = flag_ports(&args, "--alias");
    let api_aliases = flag_ports(&args, "--api-alias");
    let ports: Vec<u16> = std::iter::once(main_port).chain(hub_aliases.iter().copied()).chain(api_aliases.iter().copied()).collect();
    let live = args.iter().any(|a| a == "--live");
    let shed = args.iter().any(|a| a == "--shed");
    let keychain = args.iter().any(|a| a == "--keychain");
    if (keychain && !hub_service::sb::cred::keychain_available()) || (shed && !cfg!(target_os = "macos")) {
        eprintln!("--keychain e --shed sono solo di macOS: sul Linux il deposito è un file (--active-file) e il freno del Mac non c'è");
        std::process::exit(2);
    }
    let epoch: Option<u64> = arg(&args, "--epoch").map(|e| e.parse().unwrap_or_else(|_| {
        eprintln!("--epoch vuole un intero");
        std::process::exit(2);
    }));
    if ports[0] == 0 || ports.iter().any(|p| *p == 0 || (!live && LIVE_PORTS.contains(p))) {
        eprintln!("uso: hub-service --port N [--alias N]... [--api-alias N]... [--state DIR] [--upstream URL] [--hub-upstream URL] [--oauth-url URL] [--keychain] [--active-file FILE] [--subscription-only] [--epoch N] [--live] [--shed] [--bridge-port N] [--supervise|--no-supervise] [--data-dir DIR] [--hub-dir DIR] [--print-paths]; porte vive ({LIVE_PORTS:?}) rifiutate senza --live");
        std::process::exit(2);
    }
    // `--data-dir` and `--hub-dir` are the env variables of the same meaning, set before anything reads the configuration
    for (flag, var) in [("--data-dir", "USAGE_HUB_DATA_DIR"), ("--hub-dir", "USAGE_HUB_DIR")] {
        if let Some(v) = arg(&args, flag) {
            // SAFETY: still one thread, nothing has read the environment yet
            unsafe { std::env::set_var(var, v) };
        }
    }
    let conf = Conf::load();
    let state = arg(&args, "--state").map(PathBuf::from).unwrap_or_else(|| conf.state_dir());
    // `--print-paths`: show what the configuration resolves to and leave, touching nothing (no lock, no port)
    if args.iter().any(|a| a == "--print-paths") {
        let mut v = conf.describe();
        v["state"] = serde_json::Value::from(state.to_string_lossy().into_owned());
        println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
        std::process::exit(0);
    }
    let bridge_port: Option<u16> = arg(&args, "--bridge-port").and_then(|p| p.parse().ok());
    // Z1: la porta del ponte la apre il servizio solo se non c'è un Node dell'hub dietro
    let own_bridge = bridge_port.filter(|_| arg(&args, "--hub-upstream").is_none());
    let binds = binds(main_port, &api_aliases, &hub_aliases, own_bridge);
    let inherited = handover::inherited_fds();
    let supervised = !args.iter().any(|a| a == "--no-supervise") && (live || args.iter().any(|a| a == "--supervise"));
    let mut lock = None;
    if inherited.is_none() {
        let l = take_lock(&state).unwrap_or_else(|e| {
            eprintln!("{e}");
            std::process::exit(1);
        });
        let listeners = open_ports(&binds, Duration::from_secs(if supervised { 10 } else { 0 })).unwrap_or_else(|e| {
            eprintln!("{e}");
            let _ = fs::remove_file(&l);
            std::process::exit(1);
        });
        if supervised {
            let exe = std::env::current_exe().expect("exe");
            hub_service::supervise::Supervisor { args, state, lock: l, listeners, exe }.run();
        }
        lock = Some((l, listeners));
    }
    if inherited.as_ref().is_some_and(|f| f.len() != binds.len() + 1) {
        eprintln!("descrittori ereditati non uguali alle porte chieste");
        std::process::exit(1);
    }
    let log = OpenOptions::new().create(true).append(true).open(state.join("hub-service.log")).expect("log");
    let svc = Arc::new(Svc { started: std::time::Instant::now(), log: Mutex::new(log) });
    let mut cfg = Config::bench(&state);
    cfg.use_conf(&conf);
    if let Some(u) = arg(&args, "--upstream") {
        cfg.upstream = u;
    }
    if let Some(u) = arg(&args, "--oauth-url") {
        cfg.oauth_url = u;
    }
    cfg.hub_upstream = arg(&args, "--hub-upstream");
    // Z1: senza il Node dell'hub, ciò che il servizio non calcola da sé va al ponte su una porta di loopback sua
    // (`--bridge-port`, di solito la 3361 che era del Node): hub-core e switchboard lo vedono come l'upstream di prima.
    if cfg.hub_upstream.is_none() {
        if let Some(bp) = bridge_port {
            cfg.hub_upstream = Some(format!("http://127.0.0.1:{bp}"));
        }
    }
    // The live service reports API-key spend to "Ti aspetta"; a bench run only if told where.
    cfg.attesa_url = arg(&args, "--attesa-url").or_else(|| live.then(|| "http://127.0.0.1:3360/api/attesa".to_string()));
    // The real login: only when asked, so a bench run can never write the Keychain item Claude Code reads.
    if keychain {
        cfg.use_keychain();
    }
    // Linux: le credenziali attive di Claude Code sono un file (`~/.claude/.credentials.json`), non il Keychain.
    if let Some(f) = arg(&args, "--active-file") {
        cfg.use_active_file(PathBuf::from(f));
    }
    // Nodo principale a soli abbonamenti: niente ripiego a chiave API, qualunque cosa dica api-accounts.json.
    cfg.subscription_only = args.iter().any(|a| a == "--subscription-only");
    cfg.epoch = epoch;
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
    rt.block_on(async {
        let (listeners, mut ctl) = match (inherited, lock.as_ref()) {
            (Some(fds), _) => {
                // SAFETY: i descrittori vengono dal supervisore, presi qui una volta sola (la variabile è già tolta).
                let ctl = unsafe { Control::from_fd(fds[0]) }.expect("canale");
                (unsafe { handover::listeners_from(&fds) }, Some(ctl))
            }
            (None, Some((_, l))) => (l.iter().map(|x| x.try_clone().expect("listener")).collect(), None),
            (None, None) => unreachable!("senza descrittori ereditati le porte si sono aperte qui sopra"),
        };
        // Il worker aspetta il suo turno prima di toccare lo stato: fino al «go» è di chi c'è adesso.
        if let Some(c) = &mut ctl {
            handover::exit_with_parent();
            c.say("standby").await;
            if c.next().await != Order::Go {
                std::process::exit(0);
            }
        }
        let upstream = cfg.hub_upstream.clone();
        let sb = Sb::open(cfg);
        let hub = Hub::new(upstream, ports.clone(), sb.http.clone());
        let hub = Arc::new(if own_bridge.is_some() { hub.via_bridge() } else { hub });
        let brake = shed.then(|| {
            let hub_dir = conf.hub_dir.clone();
            let node = std::env::var("HUB_NODE").unwrap_or_else(|_| {
                ["/opt/homebrew/bin/node", "/usr/local/bin/node"].iter().find(|p| std::path::Path::new(p).exists()).unwrap_or(&"node").to_string()
            });
            (hub_service::shed_live::open(&conf, node.clone()), node, hub_dir)
        });
        let role = Arc::new(HubRole { svc: svc.clone(), sb: sb.clone(), hub: hub.clone(), ports: ports.clone() });
        // Col supervisore si accetta solo a posto confermato («settle»): prima, chi lo uccide non taglia niente.
        let (gate, open) = handover::gate(ctl.is_none());
        let (leave, leaving) = tokio::sync::watch::channel(false);
        let mut proxies = Vec::new();
        let mut others = Vec::new();
        for (b, l) in binds.iter().zip(listeners) {
            let l = handover::GatedListener::new(l, open.clone()).expect("listener");
            let app = match b.role {
                Role::Proxy => Router::new().fallback(proxy_role).with_state(sb.clone()),
                Role::Api => Router::new().fallback(api_role).with_state(role.clone()),
                Role::Hub => Router::new().fallback(hub_role).with_state(role.clone()),
                Role::Bridge => Router::new().fallback(bridge_role).with_state(role.clone()),
            };
            let mut leaving = leaving.clone();
            let t = tokio::spawn(async move {
                let bye = async move {
                    let _ = leaving.wait_for(|v| *v).await;
                };
                axum::serve(l, app).with_graceful_shutdown(bye).await.ok();
            });
            if b.role == Role::Proxy { proxies.push(t) } else { others.push(t) }
        }
        if let Some(bp) = own_bridge {
            svc.log(&format!("ponte dell'hub su 127.0.0.1:{bp}"));
        }
        svc.log(&format!("hub-service su {ports:?}"));
        // Senza supervisore il posto è suo da subito; col supervisore quando dice che il passaggio è chiuso.
        let mut duty = match &mut ctl {
            None => Some(Duty::start(&sb, &hub, brake.as_ref())),
            Some(c) => {
                c.say("ready").await;
                None
            }
        };
        // shutdown() of switchboard: SIGTERM (launchd) or SIGINT, and the live sessions go to the history first.
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("sigterm");
        // SIGHUP è del supervisore: qui ucciderebbe il processo
        let mut hup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup()).expect("sighup");
        loop {
            let order = tokio::select! {
                _ = tokio::signal::ctrl_c() => Order::Stop,
                _ = term.recv() => Order::Stop,
                _ = hup.recv() => Order::Go,
                o = async { match &mut ctl { Some(c) => c.next().await, None => std::future::pending().await } } => o,
            };
            match order {
                Order::Go => {}
                Order::Settle => {
                    if duty.is_none() && !handover::frozen() {
                        let _ = gate.send(true);
                        duty = Some(Duty::start(&sb, &hub, brake.as_ref()));
                    }
                }
                Order::Handover => {
                    // 1. Le attese lunghe si fanno accettando ancora: un rinnovo a metà (un refresh token speso e non
                    // scritto è un account perso), poi i lavori di fondo e il freno, che non lascia niente fermo.
                    handover::hold_refresh(true);
                    if !handover::refreshes_done(Duration::from_secs(45)).await {
                        refuse(&mut ctl, "rinnovo di un token in corso").await;
                        continue;
                    }
                    if let Some(d) = &mut duty {
                        d.stop();
                    }
                    duty = None;
                    if let Some((b, _, _)) = &brake {
                        hub_service::shed_live::close(b, "passaggio del posto").await;
                    }
                    // 2. Le connessioni nuove aspettano il successore; chi è appena entrato e le scritture finiscono. Una
                    // scrittura che non finisce ferma il passaggio: da congelati direbbe «fatto» senza scrivere.
                    let _ = gate.send(false);
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    if !handover::writes_done(Duration::from_secs(3)).await {
                        refuse(&mut ctl, "una scrittura API non ha finito in 3 s").await;
                        continue;
                    }
                    // 3. Tutto su disco, poi nessuna scrittura.
                    sb.save_handover();
                    handover::set_frozen(true);
                    svc.log("posto passato: finisco le risposte in corso");
                    if let Some(c) = &mut ctl {
                        c.say("handed").await;
                    }
                }
                Order::Resume => {
                    sb.drop_handover();
                    handover::set_frozen(false);
                    handover::hold_refresh(false);
                    sb.invalidate_accounts();
                    let _ = gate.send(true);
                    if let Some((b, _, _)) = &brake {
                        hub_service::shed_live::reopen(b).await;
                    }
                    if duty.is_none() {
                        duty = Some(Duty::start(&sb, &hub, brake.as_ref()));
                    }
                    svc.log("passaggio non riuscito: il posto resta a questo worker");
                    if let Some(c) = &mut ctl {
                        c.say("resumed").await;
                    }
                }
                Order::Drain => {
                    handover::set_retiring();
                    // una connessione presa un attimo prima della pausa ha il tempo di mandare la sua richiesta
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    let _ = leave.send(true);
                    let finish = |tasks: Vec<tokio::task::JoinHandle<()>>, max| tokio::time::timeout(max, async {
                        for t in tasks {
                            let _ = t.await;
                        }
                    });
                    let (proxy, _) = tokio::join!(finish(std::mem::take(&mut proxies), DRAIN_MAX), finish(std::mem::take(&mut others), DRAIN_API_MAX));
                    if proxy.is_err() {
                        svc.log("risposte ancora in corso dopo 20 min: esco lo stesso");
                    }
                    return;
                }
                Order::Stop | Order::Gone => {
                    if handover::frozen() {
                        return;
                    }
                    // un rinnovo già spedito ha speso il suo refresh token: si fa in tempo a scriverlo
                    handover::hold_refresh(true);
                    handover::refreshes_done(Duration::from_secs(2)).await;
                    if let Some(d) = &mut duty {
                        d.stop();
                    }
                    sb.leave_unclaimed();
                    if sb.lock().monitor.close_all(hub_service::sb::acct::now_ms()) {
                        sb.save_session_history();
                    }
                    // spegnendo il servizio niente resta fermo: un processo in SIGSTOP per sempre è peggio del carico
                    if let Some((b, _, _)) = &brake {
                        svc.log("freno: riprendo i lavori fermi (spegnimento)");
                        // un giro del freno può tenere il blocco per mezzo minuto: oltre, li riprende chi riparte
                        let _ = tokio::time::timeout(Duration::from_millis(1500), hub_service::shed_live::close(b, "spegnimento del hub")).await;
                    }
                    return;
                }
            }
        }
    });
    if let Some((l, _)) = lock {
        let _ = fs::remove_file(&l);
    }
    // senza aspettare i lavori bloccanti in giro (un node da due minuti): qui non c'è più niente da salvare
    std::process::exit(0);
}
