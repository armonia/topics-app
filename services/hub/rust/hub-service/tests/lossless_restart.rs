//! Il riavvio del proxy senza perdite: una risposta in corso finisce intera, nessuna connessione rifiutata, lo stato
//! passa al worker nuovo, e un worker nuovo rotto non prende il posto di quello che va.
mod common;
use common::*;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct Hub {
    proc: Proc,
    _fake: Proc,
    dir: TmpDir,
    bin: PathBuf,
    proxy: u16,
    api: u16,
    fake_port: u16,
}

impl Hub {
    /// The binary sits in the test folder (a hard link, a copy across disks), so the «new binary» replaces it as it does live.
    fn start(name: &str) -> Hub {
        Hub::start_with(name, &[])
    }

    fn start_with(name: &str, extra: &[&str]) -> Hub {
        let dir = tmp_dir(name);
        write(&dir.join("state/accounts/auto-1.json"), &creds("tok-a", Some("rt-a"), far_ms()));
        write(&dir.join("state/accounts/auto-1.label"), "a@example.test");
        write(&dir.join("state/active-credentials.json"), &creds("tok-a", Some("rt-a"), far_ms()));
        write(&dir.join("state/config.json"), r#"{"rotationStrategy":"sticky","usageCapHoldMin":0}"#);
        let bin = dir.join("hub-service");
        let built = env!("CARGO_BIN_EXE_hub-service");
        if std::fs::hard_link(built, &bin).is_err() {
            std::fs::copy(built, &bin).unwrap();
        }
        let (fake, fake_port) = fake_anthropic();
        let (proxy, api) = (free_port(), free_port());
        let proc = Proc(spawn(
            Command::new(&bin)
                .args(["--supervise", "--port", &proxy.to_string(), "--api-alias", &api.to_string(), "--state"])
                .arg(dir.join("state"))
                .args(["--upstream", &format!("http://127.0.0.1:{fake_port}"), "--oauth-url", &format!("http://127.0.0.1:{fake_port}/v1/oauth/token")])
                .args(extra)
                .env("USAGE_HUB_DIR", &dir)
                .env("HOME", &dir)
                .stdout(Stdio::null())
                .stderr(Stdio::null()),
        ));
        let h = Hub { proc, _fake: fake, dir, bin, proxy, api, fake_port };
        h.wait("il primo worker", |v| v["generation"] == json!(1));
        h
    }

    /// Un altro file al posto del binario, come lo scambio dal vivo.
    fn install(&self, bytes: &[u8]) {
        let new = self.dir.join("hub-service.new");
        std::fs::write(&new, bytes).unwrap();
        status(Command::new("chmod").args(["+x", new.to_str().unwrap()]));
        std::fs::rename(&new, &self.bin).unwrap();
    }

    fn report(&self) -> Value {
        std::fs::read(self.dir.join("state/hub-service.workers.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
    }

    fn wait(&self, what: &str, ok: impl Fn(&Value) -> bool) -> Value {
        let end = Instant::now() + Duration::from_secs(30);
        loop {
            let v = self.report();
            if ok(&v) {
                return v;
            }
            assert!(Instant::now() < end, "{what}: {v}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn signal(&self, sig: &str) {
        assert!(status(Command::new("kill").args([sig, &self.proc.0.id().to_string()])).success());
    }

    fn reload(&self) -> Value {
        let before = self.report()["at"].clone();
        self.signal("-HUP");
        self.wait("il passaggio", |v| v["at"] != before && !v["reload"].is_null())
    }
}

fn send(s: &mut TcpStream, port: u16, method: &str, path: &str, extra: &str, body: &str) -> std::io::Result<()> {
    write!(s, "{method} {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\ncontent-type: application/json\r\nauthorization: Bearer tok-a\r\n{extra}content-length: {}\r\n\r\n{body}", body.len())
}

/// Una richiesta su una connessione sua; il corpo intero, comunque arrivi.
fn call(port: u16, method: &str, path: &str, extra: &str, body: &str) -> Result<(u16, String), String> {
    let mut s = TcpStream::connect(("127.0.0.1", port)).map_err(|e| format!("connect: {e}"))?;
    s.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
    send(&mut s, port, method, path, &format!("connection: close\r\n{extra}"), body).map_err(|e| format!("send: {e}"))?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).map_err(|e| format!("read: {e}"))?;
    let t = String::from_utf8_lossy(&raw).into_owned();
    let status = t.split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or_else(|| format!("risposta vuota: {t:?}"))?;
    Ok((status, t))
}

const STREAM: &str = r#"{"model":"claude-sonnet-4-5","stream":true,"max_tokens":8,"messages":[{"role":"user","content":"ciao"}]}"#;
/// Same request, but its system prompt declares the folder of the session: a session only takes the requests of its own folder.
const STREAM_IN_TMP: &str = r#"{"model":"claude-sonnet-4-5","stream":true,"max_tokens":8,"system":"Primary working directory: /tmp","messages":[{"role":"user","content":"ciao"}]}"#;
const PLAIN: &str = r#"{"model":"claude-sonnet-4-5","max_tokens":8,"messages":[{"role":"user","content":"ciao"}]}"#;

fn alive(pid: u64) -> bool {
    status(Command::new("kill").args(["-0", &pid.to_string()]).stderr(Stdio::null())).success()
}

fn gone(pid: u64, within: Duration) -> bool {
    let end = Instant::now() + within;
    while alive(pid) {
        if Instant::now() > end {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    true
}

#[test]
fn a_running_answer_survives_and_no_request_is_refused() {
    let h = Hub::start("lossless-stream");
    let port = h.proxy;
    let first = h.report()["worker"].as_u64().unwrap();
    // A twelve second answer, across two handovers: long enough to still be running after the traffic below, on a slow
    // machine too.
    let slow = std::thread::spawn(move || call(port, "POST", "/v1/messages", "x-fake-chunk-ms: 2000\r\n", STREAM));
    std::thread::sleep(Duration::from_millis(1500));
    let stop = Arc::new(AtomicBool::new(false));
    let (done, bad) = (Arc::new(AtomicUsize::new(0)), Arc::new(Mutex::new(Vec::<String>::new())));
    let mut hammers = Vec::new();
    for i in 0..8 {
        let (stop, done, bad) = (stop.clone(), done.clone(), bad.clone());
        hammers.push(std::thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                let r = if i % 2 == 0 { call(port, "POST", "/v1/messages", "", STREAM) } else { call(port, "POST", "/v1/messages", "", PLAIN) };
                match r {
                    Ok((200, t)) if i % 2 == 1 || t.contains("message_stop") => {
                        done.fetch_add(1, Ordering::SeqCst);
                    }
                    other => bad.lock().unwrap().push(format!("{other:?}").chars().take(300).collect()),
                }
            }
        }));
    }
    std::thread::sleep(Duration::from_millis(300));
    let one = h.reload();
    assert_eq!(one["reload"]["ok"], json!(true), "{one}");
    std::thread::sleep(Duration::from_millis(300));
    let two = h.reload();
    assert_eq!(two["reload"]["ok"], json!(true), "{two}");
    assert_eq!(two["generation"], json!(3));
    std::thread::sleep(Duration::from_millis(500));
    // How many requests fit in a fixed pause depends on the machine: go on until the traffic the check below wants has
    // passed, or give up after a few seconds and let it say how little there was.
    let enough = Instant::now() + Duration::from_secs(4);
    while done.load(Ordering::SeqCst) <= 50 && Instant::now() < enough {
        std::thread::sleep(Duration::from_millis(20));
    }
    stop.store(true, Ordering::SeqCst);
    hammers.into_iter().for_each(|t| t.join().unwrap());
    let bad = bad.lock().unwrap().clone();
    assert!(bad.is_empty(), "{} richieste perse su {}: {:?}", bad.len(), done.load(Ordering::SeqCst) + bad.len(), &bad[..bad.len().min(3)]);
    assert!(done.load(Ordering::SeqCst) > 50, "troppo poche richieste: {}", done.load(Ordering::SeqCst));
    assert!(alive(first), "il primo worker deve vivere finché ha una risposta in corso");
    let (status, text) = slow.join().unwrap().expect("la risposta lenta");
    assert_eq!(status, 200);
    assert!(text.contains("message_start") && text.contains("message_stop"), "risposta tagliata: {text}");
    assert!(gone(first, Duration::from_secs(10)), "il primo worker doveva uscire a risposta finita");
}

#[test]
fn state_and_usage_follow_the_new_worker() {
    let h = Hub::start("lossless-state");
    let (port, api) = (h.proxy, h.api);
    let (s, _) = call(api, "POST", "/api/session-start", "", r#"{"session_id":"s1","cwd":"/tmp"}"#).unwrap();
    assert_eq!(s, 200);
    let (s, _) = call(port, "POST", "/v1/messages", "", STREAM_IN_TMP).unwrap();
    assert_eq!(s, 200);
    let slow = std::thread::spawn(move || call(port, "POST", "/v1/messages", "x-fake-chunk-ms: 600\r\n", STREAM_IN_TMP));
    std::thread::sleep(Duration::from_millis(900));
    let r = h.reload();
    assert_eq!(r["reload"]["ok"], json!(true), "{r}");
    assert!(!h.dir.join("state/handover.json").exists(), "il passaggio si legge una volta sola");
    // un'impostazione cambiata dal worker nuovo non la riscrive quello vecchio
    let (s, _) = call(api, "POST", "/api/settings", "", r#"{"usageCapHoldMin":7}"#).unwrap();
    assert_eq!(s, 200);
    assert_eq!(slow.join().unwrap().unwrap().0, 200);
    let left = h.dir.join("state/usage-left");
    let end = Instant::now() + Duration::from_secs(5);
    while std::fs::read_dir(&left).map(|d| d.count()).unwrap_or(0) == 0 {
        assert!(Instant::now() < end, "il consumo della risposta finita dopo il passaggio non è arrivato");
        std::thread::sleep(Duration::from_millis(50));
    }
    // la sessione era aperta nel worker vecchio: due risposte, una prima e una a cavallo del passaggio
    let (s, t) = call(api, "POST", "/api/session-stop", "", r#"{"session_id":"s1"}"#).unwrap();
    assert_eq!(s, 200);
    assert!(t.contains("\"claimed\":2"), "{t}");
    let cfg: Value = serde_json::from_slice(&std::fs::read(h.dir.join("state/config.json")).unwrap()).unwrap();
    assert_eq!(cfg["usageCapHoldMin"], json!(7));
}

#[test]
fn a_stop_leaves_the_unclaimed_usage_to_the_next_start() {
    let mut h = Hub::start("lossless-unclaimed");
    assert_eq!(call(h.proxy, "POST", "/v1/messages", "", STREAM).unwrap().0, 200);
    h.signal("-TERM");
    h.proc.0.wait().unwrap();
    let rows: Vec<Value> = std::fs::read_dir(h.dir.join("state/usage-left"))
        .expect("il consumo non attribuito resta su disco")
        .map(|f| serde_json::from_slice(&std::fs::read(f.unwrap().path()).unwrap()).unwrap())
        .collect();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0]["output"].as_f64(), Some(2.0));
}

#[test]
fn a_broken_new_binary_never_takes_the_place() {
    let h = Hub::start("lossless-broken");
    let first = h.report()["worker"].as_u64().unwrap();
    // l'ultimo muore dopo che il posto gli è stato passato: chi c'era se lo riprende
    let after_go = "#!/bin/bash\nfd=${HUB_WORKER_FDS%%,*}\necho 0 standby >&$fd\nread -r x <&$fd\nexit 1\n";
    for script in ["#!/bin/sh\nexit 1\n", "#!/bin/sh\nsleep 2\nexit 0\n", after_go] {
        h.install(script.as_bytes());
        let r = h.reload();
        assert_eq!(r["reload"]["ok"], json!(false), "{r}");
        assert_eq!(r["worker"].as_u64(), Some(first));
        assert_eq!(call(h.proxy, "POST", "/v1/messages", "", STREAM).unwrap().0, 200);
        assert_eq!(call(h.api, "POST", "/api/settings", "", r#"{"usageCapHoldMin":3}"#).unwrap().0, 200);
        let cfg: Value = serde_json::from_slice(&std::fs::read(h.dir.join("state/config.json")).unwrap()).unwrap();
        assert_eq!(cfg["usageCapHoldMin"], json!(3), "il worker rimasto al suo posto scrive ancora");
        call(h.api, "POST", "/api/settings", "", r#"{"usageCapHoldMin":0}"#).unwrap();
    }
    // rimesso il binario buono, il passaggio riesce
    h.install(&std::fs::read(env!("CARGO_BIN_EXE_hub-service")).unwrap());
    assert_eq!(h.reload()["reload"]["ok"], json!(true));
}

#[test]
fn the_reload_script_passes_the_place_and_refuses_without_a_supervisor() {
    let mut h = Hub::start("lossless-script");
    let first = h.report()["worker"].as_u64().unwrap();
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../../scripts/hub-reload.sh");
    let run = |h: &Hub| {
        let o = output(Command::new("sh").args([script, "--label", "", "--state"]).arg(h.dir.join("state")));
        (o.status.code(), String::from_utf8_lossy(&o.stderr).into_owned())
    };
    assert_eq!(run(&h), (Some(0), String::new()));
    assert_ne!(h.report()["worker"].as_u64(), Some(first));
    h.install(b"#!/bin/sh\nexit 1\n");
    assert_eq!(run(&h).0, Some(1), "un binario rotto non passa");
    assert_eq!(call(h.proxy, "POST", "/v1/messages", "", STREAM).unwrap().0, 200);
    h.proc.0.kill().unwrap();
    h.proc.0.wait().unwrap();
    assert_eq!(run(&h).0, Some(4));
}

#[test]
fn a_slow_api_answer_is_finished_by_the_old_worker() {
    // un upstream che risponde dopo quattro secondi, come una lettura a freddo del ponte
    let up = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let up_port = up.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in up.incoming().flatten() {
            std::thread::spawn(move || {
                let mut s = s;
                let _ = s.read(&mut [0u8; 4096]);
                std::thread::sleep(Duration::from_secs(4));
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}");
            });
        }
    });
    let hub = free_port();
    let h = Hub::start_with("lossless-api", &["--alias", &hub.to_string(), "--hub-upstream", &format!("http://127.0.0.1:{up_port}")]);
    let slow = std::thread::spawn(move || call(hub, "GET", "/api/qualcosa", "", ""));
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(h.reload()["reload"]["ok"], json!(true));
    assert_eq!(slow.join().unwrap().expect("la lettura in corso").0, 200);
}

#[test]
fn refreshes_asked_during_the_handover_do_not_stop_it() {
    let h = Hub::start("lossless-refresh");
    let api = h.api;
    let stop = Arc::new(AtomicBool::new(false));
    let askers: Vec<_> = (0..3)
        .map(|_| {
            let stop = stop.clone();
            std::thread::spawn(move || {
                let mut codes = Vec::new();
                while !stop.load(Ordering::SeqCst) {
                    codes.push(call(api, "POST", "/api/refresh", "", r#"{"name":"auto-1"}"#).map(|r| r.0));
                }
                codes
            })
        })
        .collect();
    std::thread::sleep(Duration::from_millis(300));
    for _ in 0..3 {
        let r = h.reload();
        assert_eq!(r["reload"]["ok"], json!(true), "{r}");
        std::thread::sleep(Duration::from_millis(200));
    }
    stop.store(true, Ordering::SeqCst);
    let codes: Vec<_> = askers.into_iter().flat_map(|t| t.join().unwrap()).collect();
    assert!(codes.iter().filter(|c| **c == Ok(200)).count() > 3, "{codes:?}");
    let acct: Value = serde_json::from_slice(&std::fs::read(h.dir.join("state/accounts/auto-1.json")).unwrap()).unwrap();
    let left = acct.pointer("/claudeAiOauth/refreshToken").and_then(Value::as_str).unwrap().to_string();
    // l'ultimo token emesso è quello sul disco: nessun rinnovo è andato perso in un passaggio
    let calls = call(h.fake_port, "GET", "/_oauth_calls", "", "").unwrap().1;
    let n = calls.rsplit(':').next().unwrap().trim_end_matches('}').trim().to_string();
    assert_eq!(left, format!("rt-new-{n}"));
}

#[test]
fn a_write_in_progress_stops_the_handover() {
    let h = Hub::start("lossless-write");
    let first = h.report()["worker"].as_u64().unwrap();
    let body = r#"{"usageCapHoldMin":9}"#;
    let mut s = TcpStream::connect(("127.0.0.1", h.api)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    write!(s, "POST /api/settings HTTP/1.1\r\nhost: 127.0.0.1:{}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{}", h.api, body.len(), &body[..5]).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let r = h.reload();
    assert_eq!(r["reload"]["ok"], json!(false), "{r}");
    assert!(r["reload"]["error"].as_str().unwrap().contains("scrittura"), "{r}");
    assert_eq!(r["worker"].as_u64(), Some(first));
    s.write_all(&body.as_bytes()[5..]).unwrap();
    let mut t = Vec::new();
    s.read_to_end(&mut t).unwrap();
    assert!(String::from_utf8_lossy(&t).starts_with("HTTP/1.1 200"));
    let cfg: Value = serde_json::from_slice(&std::fs::read(h.dir.join("state/config.json")).unwrap()).unwrap();
    assert_eq!(cfg["usageCapHoldMin"], json!(9), "chi risponde «fatto» ha scritto");
    assert_eq!(h.reload()["reload"]["ok"], json!(true));
}

#[test]
fn workers_that_keep_dying_close_the_ports() {
    let mut h = Hub::start("lossless-loop");
    let first = h.report()["worker"].as_u64().unwrap();
    h.install(b"#!/bin/sh\nexit 1\n");
    status(Command::new("kill").args(["-9", &first.to_string()]));
    let end = Instant::now() + Duration::from_secs(30);
    let code = loop {
        if let Some(s) = h.proc.0.try_wait().unwrap() {
            break s.code();
        }
        assert!(Instant::now() < end, "il supervisore doveva arrendersi");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(code, Some(1));
    assert!(TcpStream::connect(("127.0.0.1", h.proxy)).is_err(), "a porte aperte i client restano appesi");
}

#[test]
fn a_dead_worker_is_replaced_and_the_port_never_closes() {
    let h = Hub::start("lossless-dead");
    let first = h.report()["worker"].as_u64().unwrap();
    // SIGHUP è del supervisore: al worker non fa niente
    status(Command::new("kill").args(["-HUP", &first.to_string()]));
    std::thread::sleep(Duration::from_millis(200));
    assert!(alive(first));
    status(Command::new("kill").args(["-9", &first.to_string()]));
    let t = Instant::now();
    assert_eq!(call(h.proxy, "POST", "/v1/messages", "", STREAM).expect("la richiesta aspetta il worker nuovo").0, 200);
    assert!(t.elapsed() < Duration::from_secs(5));
    assert_ne!(h.report()["worker"].as_u64(), Some(first));
}

#[test]
fn stopping_the_supervisor_stops_everything() {
    let mut h = Hub::start("lossless-stop");
    let first = h.report()["worker"].as_u64().unwrap();
    h.signal("-TERM");
    let end = Instant::now() + Duration::from_secs(5);
    while h.proc.0.try_wait().unwrap().is_none() {
        assert!(Instant::now() < end, "il supervisore doveva uscire entro 5 s");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(gone(first, Duration::from_secs(1)), "il worker deve uscire col supervisore");
    assert!(TcpStream::connect(("127.0.0.1", h.proxy)).is_err());
    assert!(!h.dir.join("state/hub-service.lock").exists());
}

#[test]
fn a_worker_without_its_supervisor_leaves_the_ports() {
    let mut h = Hub::start("lossless-orphan");
    let first = h.report()["worker"].as_u64().unwrap();
    h.proc.0.kill().unwrap();
    h.proc.0.wait().unwrap();
    assert!(gone(first, Duration::from_secs(5)), "un worker orfano tiene le porte occupate");
}

