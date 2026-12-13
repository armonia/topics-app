#![cfg(unix)]
//! Barra da capo a fondo del nostro processo, sul finto canale: port di tools/barra.py.
//! Il finto Bot API di tools/mock.py è qui dentro (solo std + serde_json/ureq, già nel crate).
//! Dura una decina di minuti: il guasto di 3 minuti è intero come in Python, che non aveva scorciatoie via env.
//! Solo unix: il motore di prova è uno script sh e il crash usa i gruppi di processo.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const CHAT: i64 = 424242;

// ---------- finto Bot API di Telegram ----------

struct Mock {
    mode: String,
    uid: i64,
    mid: i64,
    updates: Vec<Value>,
    sent: Vec<Value>,
    attempts: Vec<Value>,
}

fn now_s() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

fn start_mock() -> (u16, Arc<Mutex<Mock>>) {
    let mock = Arc::new(Mutex::new(Mock { mode: "ok".into(), uid: 900000, mid: 5000, updates: vec![], sent: vec![], attempts: vec![] }));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let m = Arc::clone(&mock);
    // il ciclo di accept vive quanto il test: un thread per connessione come ThreadingHTTPServer
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let m = Arc::clone(&m);
            std::thread::spawn(move || handle(stream, m));
        }
    });
    (port, mock)
}

fn read_request(stream: &TcpStream) -> Option<(String, String, String, Vec<u8>)> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let mut parts = line.split_whitespace();
    let (method, target) = (parts.next()?.to_string(), parts.next()?.to_string());
    let (mut len, mut ctype) = (0usize, String::new());
    loop {
        let mut h = String::new();
        reader.read_line(&mut h).ok()?;
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        let low = h.to_ascii_lowercase();
        if let Some(v) = low.strip_prefix("content-length:") {
            len = v.trim().parse().unwrap_or(0);
        }
        if let Some(v) = low.strip_prefix("content-type:") {
            ctype = v.trim().to_string();
        }
    }
    let mut body = vec![0u8; len];
    if len > 0 {
        reader.read_exact(&mut body).ok()?;
    }
    Some((method, target, ctype, body))
}

/// Argomenti dell'API: query della GET più oggetto JSON del POST, come in mock.py.
fn request_args(query: &str, ctype: &str, body: &[u8]) -> HashMap<String, Value> {
    let mut args = HashMap::new();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').map_or((pair, ""), |(k, v)| (k, v));
        args.insert(k.to_string(), Value::String(v.to_string()));
    }
    if ctype.contains("json")
        && let Ok(Value::Object(obj)) = serde_json::from_slice(body)
    {
        args.extend(obj);
    }
    args
}

fn arg_str(args: &HashMap<String, Value>, k: &str) -> String {
    match args.get(k) {
        Some(Value::String(s)) => s.clone(),
        Some(v) if !v.is_null() => v.to_string(),
        _ => String::new(),
    }
}

fn arg_i64(args: &HashMap<String, Value>, k: &str) -> i64 {
    match args.get(k) {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        Some(Value::String(s)) => s.parse().unwrap_or(0),
        _ => 0,
    }
}

fn arg_f64(args: &HashMap<String, Value>, k: &str) -> f64 {
    match args.get(k) {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.parse().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn update(uid: i64, mid: i64, text: &str) -> Value {
    json!({"update_id": uid, "message": {
        "message_id": mid, "date": now_s(), "text": text,
        "from": {"id": CHAT, "is_bot": false, "first_name": "Prova", "username": "prova"},
        "chat": {"id": CHAT, "type": "private", "first_name": "Prova", "username": "prova"}}})
}

fn telegram(mock: &Arc<Mutex<Mock>>, method: &str, args: &HashMap<String, Value>) -> (u16, &'static str, Value) {
    match method {
        "getMe" => (200, "OK", json!({"ok": true, "result": {"id": 999, "is_bot": true, "first_name": "Banco",
            "username": "banco_bot", "can_join_groups": true, "can_read_all_group_messages": false, "supports_inline_queries": false}})),
        "getUpdates" => {
            let (offset, end) = (arg_i64(args, "offset"), Instant::now() + Duration::from_secs_f64(arg_f64(args, "timeout").min(5.0)));
            loop {
                // come Telegram: un messaggio esce dalla coda solo quando l'offset lo conferma. Toglierlo alla
                // consegna lo faceva sparire nella lettura lunga di un processo appena ucciso
                let out = {
                    let mut m = mock.lock().unwrap();
                    m.updates.retain(|u| u["update_id"].as_i64().unwrap_or(0) >= offset);
                    m.updates.clone()
                };
                if !out.is_empty() || Instant::now() >= end {
                    return (200, "OK", json!({"ok": true, "result": out}));
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
        "sendMessage" | "editMessageText" => {
            let text = arg_str(args, "text");
            let mode = {
                let mut m = mock.lock().unwrap();
                let mode = m.mode.clone();
                m.attempts.push(json!({"t": now_s(), "text": text, "mode": mode}));
                mode
            };
            if mode == "fail" {
                return (502, "Bad Gateway", json!({"ok": false, "error_code": 502, "description": "Bad Gateway"}));
            }
            if mode == "stall" {
                std::thread::sleep(Duration::from_secs(600));
            }
            let mut m = mock.lock().unwrap();
            m.mid += 1;
            let mid = m.mid;
            m.sent.push(json!({"t": now_s(), "text": text, "method": method}));
            (200, "OK", json!({"ok": true, "result": {"message_id": mid, "date": now_s(), "text": text, "chat": {"id": CHAT, "type": "private"}}}))
        }
        "getChat" => (200, "OK", json!({"ok": true, "result": {"id": CHAT, "type": "private"}})),
        "getMyCommands" => (200, "OK", json!({"ok": true, "result": []})),
        // sendChatAction e il resto: il canale vero risponde ok senza registrare niente
        _ => (200, "OK", json!({"ok": true, "result": true})),
    }
}

fn route(mock: &Arc<Mutex<Mock>>, method: &str, path: &str, args: &HashMap<String, Value>) -> (u16, &'static str, Value) {
    if path == "/_sent" {
        let m = mock.lock().unwrap();
        return (200, "OK", json!({"sent": m.sent, "attempts": m.attempts, "llm_calls": 0}));
    }
    if path == "/_mode" && method == "POST" {
        mock.lock().unwrap().mode = arg_str(args, "mode");
        return (200, "OK", json!({"ok": true}));
    }
    if path == "/_inject" && method == "POST" {
        let text = arg_str(args, "text");
        let mut m = mock.lock().unwrap();
        m.uid += 1;
        m.mid += 1;
        let (uid, mid) = (m.uid, m.mid);
        m.updates.push(update(uid, mid, &text));
        return (200, "OK", json!({"ok": true}));
    }
    if let Some(rest) = path.strip_prefix("/bot") {
        return telegram(mock, rest.rsplit('/').next().unwrap_or(""), args);
    }
    (404, "Not Found", json!({"ok": false}))
}

fn handle(mut stream: TcpStream, mock: Arc<Mutex<Mock>>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let Some((method, target, ctype, body)) = read_request(&stream) else { return };
    let (path, query) = target.split_once('?').map_or((target.as_str(), ""), |(p, q)| (p, q));
    let args = request_args(query, &ctype, &body);
    let (code, reason, value) = route(&mock, &method, path, &args);
    let bytes = serde_json::to_vec(&value).unwrap();
    let head = format!("HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len());
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&bytes);
}

// ---------- il processo e le sonde ----------

fn api(port: u16, path: &str, body: Option<Value>) -> Value {
    let url = format!("http://127.0.0.1:{port}{path}");
    let mut r = match body {
        Some(b) => ureq::post(&url).send_json(b).unwrap(),
        None => ureq::get(&url).call().unwrap(),
    };
    r.body_mut().read_json().unwrap()
}

fn sent(port: u16, mark: &str) -> usize {
    api(port, "/_sent", None)["sent"].as_array().unwrap().iter().filter(|m| m["text"].as_str().unwrap_or("").contains(mark)).count()
}

fn wait(port: u16, mark: &str, secs: u64) -> usize {
    let end = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < end && sent(port, mark) == 0 {
        std::thread::sleep(Duration::from_secs(1));
    }
    sent(port, mark)
}

fn kill_group(pid: u32, sig: &str) {
    let _ = Command::new("kill").arg(format!("-{sig}")).arg("--").arg(format!("-{pid}")).status();
}

/// Il processo gira in un suo gruppo: alla morte non restano motori orfani. Alla distruzione uccide tutto,
/// così un'asserzione che fallisce non lascia un `run` a girare sulla macchina.
struct Proc {
    child: Option<Child>,
}

impl Proc {
    fn start(home: &Path) -> Self {
        Self::start_as(home, Some("tutti"), &[])
    }

    /// `role` None = no `JARVIS_HOST_ROLE`: the service reads the folder's `host-role` file.
    fn start_as(home: &Path, role: Option<&str>, env: &[(&str, &str)]) -> Self {
        let log = std::fs::OpenOptions::new().create(true).append(true).open(home.join("processo.log")).unwrap();
        let mut c = Command::new(BIN);
        c.arg("run").env("JARVIS_CHANNELS_HOME", home).env_remove("JARVIS_HOST_ROLE").envs(role.map(|r| ("JARVIS_HOST_ROLE", r))).envs(env.iter().copied()).stdout(log.try_clone().unwrap()).stderr(log).process_group(0);
        Self { child: Some(c.spawn().unwrap()) }
    }

    fn exited(&mut self) -> bool {
        self.child.as_mut().is_some_and(|c| c.try_wait().unwrap_or(None).is_some())
    }

    fn wait_dead(&mut self, secs: u64) {
        for _ in 0..secs * 2 {
            if self.exited() {
                return;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    }

    fn kill9(&mut self) {
        if let Some(c) = self.child.as_mut() {
            kill_group(c.id(), "KILL");
            let _ = c.wait();
        }
    }

    fn kill_term(&mut self) {
        if let Some(c) = self.child.as_mut() {
            kill_group(c.id(), "TERM");
        }
        self.wait_dead(30);
        if !self.exited() {
            self.kill9();
        }
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        self.kill9();
    }
}

// ---------- config e job come in barra.py ----------

fn write_engine_cfg(home: &Path) -> PathBuf {
    let p = home.join("motore.sh");
    std::fs::write(&p, "#!/bin/sh\nt=$(cat)\ncase \"$t\" in *LENTO*) sleep 20 ;; esac\ncase \"$t\" in\n  *SILENZIO*) printf 'Ragiono ancora\\nNO_REPLY\\n' ;;\n  *INGLESE*) echo \"Now let me check this\" ;;\n  *) echo \"Fatto per $t su $JARVIS_TURN_KEY\" ;;\nesac\n").unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    p
}

fn write_jobs(home: &Path) {
    let job = |id: &str, argv: Vec<String>| json!({"id": id, "name": id, "paused": false, "schedule": {"kind": "every", "minutes": 1},
        "run": {"kind": "command", "argv": argv}, "deliver": {"channel": "finto", "chat": "424242"}});
    let echo = |t: &str| vec![BIN.to_string(), "echo".into(), t.into()];
    let mut c3 = job("c3", echo("PAUSA1"));
    c3["paused"] = json!(true);
    let jobs = serde_json::to_vec_pretty(&json!([job("c1", echo("CRON1 annuncio del cron")), job("c2", echo("NO_REPLY")), c3])).unwrap();
    std::fs::write(home.join("jobs.json"), jobs).unwrap();
}

/// In Rust l'elenco degli ammessi sta nelle regole, non nel turno: `allow` di barra.py diventa `regole.dm.finto`.
fn write_config(home: &Path, port: u16, engine: &Path, allow: &[&str]) {
    let cfg = serde_json::to_vec_pretty(&json!({
        "channels": {"finto": {"base": format!("http://127.0.0.1:{port}/botfinto")}},
        "turno": {"cmd": [engine.display().to_string()], "maxSeconds": 60},
        "regole": {"dm": {"finto": allow}}}))
    .unwrap();
    std::fs::write(home.join("config.json"), cfg).unwrap();
}

fn log_what(home: &Path) -> Vec<String> {
    let c = rusqlite::Connection::open(home.join("channels.sqlite")).unwrap();
    c.prepare("SELECT what FROM log").unwrap().query_map([], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
}

#[test]
fn bar_fake_channel() {
    let home = std::env::temp_dir().join(format!("barra-{}-{}", std::process::id(), now_s()));
    std::fs::create_dir_all(&home).unwrap();
    let (port, _) = start_mock();
    let engine = write_engine_cfg(&home);
    write_jobs(&home);
    write_config(&home, port, &engine, &["424242"]);

    let mut p = Proc::start(&home);
    std::thread::sleep(Duration::from_secs(2));

    api(port, "/_inject", Some(json!({"text": "BUONO1"})));
    assert_eq!(wait(port, "Fatto per BUONO1", 20), 1, "il turno torna dal motore");

    api(port, "/_inject", Some(json!({"text": "SILENZIO1"})));
    // due turni distinti: messaggi a raffica nella stessa chat diventano un turno solo (card 50d27e01)
    std::thread::sleep(Duration::from_secs(4));
    api(port, "/_inject", Some(json!({"text": "INGLESE1"})));
    std::thread::sleep(Duration::from_secs(5));
    let texts = api(port, "/_sent", None)["sent"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["text"].as_str())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(!texts.contains("NO_REPLY"), "NO_REPLY non parte");
    assert!(!texts.contains("Now let me"), "narrazione inglese non parte");
    let reg = log_what(&home);
    assert!(reg.contains(&"annullato:no_reply".to_string()) && reg.contains(&"annullato:narrazione_inglese".to_string()), "annulli nel registro");

    // crash a metà turno: il motore lavora, il processo muore, il turno riparte dopo il riavvio
    api(port, "/_inject", Some(json!({"text": "LENTO1"})));
    std::thread::sleep(Duration::from_secs(3));
    p.kill9();
    p = Proc::start(&home);
    std::thread::sleep(Duration::from_secs(2));
    api(port, "/_inject", Some(json!({"text": "SVEGLIA1"})));
    assert!(wait(port, "Fatto per LENTO1", 60) >= 1, "turno interrotto ripreso");
    assert_eq!(wait(port, "Fatto per SVEGLIA1", 30), 1, "messaggio dopo il riavvio");

    // canale giù 3 minuti: la risposta aspetta in coda e arriva quando torna, una volta sola
    api(port, "/_mode", Some(json!({"mode": "fail"})));
    api(port, "/_inject", Some(json!({"text": "GUASTO1"})));
    std::thread::sleep(Duration::from_secs(180));
    assert_eq!(sent(port, "Fatto per GUASTO1"), 0, "nessun invio a canale giù");
    api(port, "/_mode", Some(json!({"mode": "ok"})));
    assert_eq!(wait(port, "Fatto per GUASTO1", 330), 1, "consegnato dopo il guasto");

    // cron: quello attivo annuncia, NO_REPLY no, quello in pausa mai
    assert!(wait(port, "CRON1", 90) >= 1, "il cron annuncia");
    assert!(sent(port, "NO_REPLY") == 0 && sent(port, "PAUSA1") == 0, "il cron NO_REPLY tace e quello in pausa non parte");

    // mittente estraneo: mai al motore
    p.kill_term();
    write_config(&home, port, &engine, &["111"]);
    p = Proc::start(&home);
    std::thread::sleep(Duration::from_secs(2));
    api(port, "/_inject", Some(json!({"text": "ESTRANEO1"})));
    std::thread::sleep(Duration::from_secs(10));
    assert_eq!(sent(port, "ESTRANEO1"), 0, "mittente estraneo fermato");
    p.kill_term();
}

/// A Mac in the `mac` role (from its `host-role` file) opens NO channel: the fake channel never sees a message, two
/// WhatsApp devices are impossible. Its own `mac` job still runs and its announcement is relayed to the main node
/// through `JARVIS_RELAY_CMD`; the `principale` job in the same file does not run here.
#[test]
fn a_mac_role_service_opens_no_channel_runs_mac_jobs_and_relays() {
    let home = std::env::temp_dir().join(format!("ruolo-mac-{}-{}", std::process::id(), now_s()));
    std::fs::create_dir_all(&home).unwrap();
    let (port, _) = start_mock();
    let engine = write_engine_cfg(&home);
    write_config(&home, port, &engine, &["424242"]);
    let job = |id: &str, host: &str, text: &str| json!({"id": id, "name": id, "paused": false, "host": host, "schedule": {"kind": "at", "at": (chrono::Utc::now() + chrono::Duration::seconds(4)).to_rfc3339()},
        "run": {"kind": "command", "argv": [BIN, "echo", text]}, "deliver": {"channel": "finto", "chat": "424242"}});
    std::fs::write(home.join("jobs.json"), serde_json::to_vec(&json!([job("m1", "mac", "MACJOB1"), job("p1", "principale", "MAINJOB1")])).unwrap()).unwrap();
    std::fs::write(home.join("host-role"), "{\"role\":\"mac\",\"epoch\":1}").unwrap();
    let relay = home.join("relay.sh");
    let got = home.join("relay.out");
    std::fs::write(&relay, format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{0}'\ncat >> '{0}'\necho >> '{0}'\n", got.display())).unwrap();
    std::fs::set_permissions(&relay, std::fs::Permissions::from_mode(0o755)).unwrap();
    let cmd = serde_json::to_string(&[relay.display().to_string()]).unwrap();
    let mut p = Proc::start_as(&home, None, &[("JARVIS_RELAY_CMD", &cmd)]);
    let end = Instant::now() + Duration::from_secs(40);
    while Instant::now() < end && !std::fs::read_to_string(&got).unwrap_or_default().contains("MACJOB1") {
        std::thread::sleep(Duration::from_secs(2));
    }
    let relayed = std::fs::read_to_string(&got).unwrap_or_default();
    p.kill_term();
    assert!(relayed.contains("MACJOB1") && relayed.contains("finto 424242"), "the mac job ran and was relayed: {relayed:?}");
    assert!(!relayed.contains("MAINJOB1"), "the principale job does not run on the Mac");
    assert!(relayed.contains("_mac battito"), "the Mac's heartbeat goes to the main node through the relay: {relayed:?}");
    assert_eq!(api(port, "/_sent", None)["sent"].as_array().unwrap().len(), 0, "no channel opened on the Mac");
    assert!(log_what(&home).contains(&"ruolo_senza_canali".to_string()));
}
