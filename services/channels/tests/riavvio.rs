#![cfg(unix)]
//! Barra del riavvio senza perdite (08/11, requisito del proprietario: «reggere riavvii istantanei senza perdere neanche un
//! token»). Il servizio vero (`jarvis-channels run`) sul canale finto, con un claude finto lento, viene fermato a metà
//! lavoro come lo ferma launchd: SIGTERM (o SIGKILL) al processo principale, poi SIGKILL al suo gruppo. Il servizio
//! nuovo deve finire il lavoro senza rifarlo:
//!   - il turno nel muro finisce una volta sola e il finto claude parte una volta sola (niente `--resume`, niente token rifatti);
//!   - ciò che l'agente manda arriva in chat una volta sola, anche il messaggio che era a metà invio quando il servizio
//!     è morto (rimandato con lo stesso id di consegna, che il canale finto scarta come Discord col `nonce`);
//!   - la coda non perde né raddoppia niente;
//!   - il servizio nuovo è pronto in meno di 2 s;
//!   - un cron a comando a metà giro non riparte da capo e la sua uscita arriva una volta.
//! Il finto Bot API sta qui dentro, solo std. Mai la cartella vera del servizio: tutto in una temporanea.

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
const OWNER: i64 = 424242;
const GROUP: i64 = -777;
// il messaggio che il canale tiene appeso alla prima consegna: il servizio muore mentre lo sta mandando
const SLOW: &str = "PARTE1";

#[derive(Default)]
struct Mock {
    uid: i64,
    mid: i64,
    updates: Vec<Value>,
    // id di consegna → (testo, message_id): ciò che è arrivato in chat, una volta per id
    delivered: HashMap<String, (String, i64)>,
    // senza id di consegna (righe vecchie, attività): arrivate così come sono
    plain: Vec<String>,
    attempts: Vec<(String, String)>,
}

fn now_s() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

fn start_mock() -> (u16, Arc<Mutex<Mock>>) {
    let mock = Arc::new(Mutex::new(Mock { uid: 700000, mid: 100, ..Default::default() }));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let m = Arc::clone(&mock);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let m = Arc::clone(&m);
            std::thread::spawn(move || handle(stream, m));
        }
    });
    (port, mock)
}

fn handle(mut stream: TcpStream, mock: Arc<Mutex<Mock>>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let target = line.split_whitespace().nth(1).unwrap_or("").to_string();
    let (mut len, mut delivery) = (0usize, None);
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h).is_err() {
            return;
        }
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        let (k, v) = h.split_once(':').unwrap_or((h, ""));
        match k.to_ascii_lowercase().as_str() {
            "content-length" => len = v.trim().parse().unwrap_or(0),
            "x-jarvis-delivery" => delivery = Some(v.trim().to_string()),
            _ => {}
        }
    }
    let mut body = vec![0u8; len];
    if len > 0 && reader.read_exact(&mut body).is_err() {
        return;
    }
    let (path, query) = target.split_once('?').unwrap_or((&target, ""));
    let mut args: HashMap<String, Value> = serde_json::from_slice::<Value>(&body).ok().and_then(|v| v.as_object().cloned()).map(|o| o.into_iter().collect()).unwrap_or_default();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        args.insert(k.into(), Value::String(v.into()));
    }
    let method = path.rsplit('/').next().unwrap_or("");
    let value = telegram(&mock, method, &args, delivery);
    let bytes = serde_json::to_vec(&value).unwrap();
    let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len());
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&bytes);
}

fn num(args: &HashMap<String, Value>, k: &str) -> f64 {
    match args.get(k) {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.parse().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn telegram(mock: &Arc<Mutex<Mock>>, method: &str, args: &HashMap<String, Value>, delivery: Option<String>) -> Value {
    match method {
        "getMe" => json!({"ok": true, "result": {"id": 999, "is_bot": true, "first_name": "Banco", "username": "banco_bot"}}),
        "getUpdates" => {
            let (offset, end) = (num(args, "offset") as i64, Instant::now() + Duration::from_secs_f64(num(args, "timeout").min(2.0)));
            loop {
                let out = {
                    let mut m = mock.lock().unwrap();
                    m.updates.retain(|u| u["update_id"].as_i64().unwrap_or(0) >= offset);
                    m.updates.clone()
                };
                if !out.is_empty() || Instant::now() >= end {
                    return json!({"ok": true, "result": out});
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        "sendMessage" => {
            let text = args.get("text").and_then(Value::as_str).unwrap_or("").to_string();
            let (mid, first_slow) = {
                let mut m = mock.lock().unwrap();
                m.attempts.push((delivery.clone().unwrap_or_default(), text.clone()));
                let first = m.attempts.iter().filter(|(_, t)| t.contains(SLOW)).count() == 1 && text.contains(SLOW);
                // come Discord con `nonce` + `enforce_nonce`: lo stesso id rimanda il messaggio già creato
                let known = delivery.as_ref().and_then(|d| m.delivered.get(d)).map(|(_, id)| *id);
                let mid = known.unwrap_or_else(|| {
                    m.mid += 1;
                    let id = m.mid;
                    match &delivery {
                        Some(d) => {
                            m.delivered.insert(d.clone(), (text.clone(), id));
                        }
                        None => m.plain.push(text.clone()),
                    }
                    id
                });
                (mid, first)
            }; // arrivato in chat, ma la conferma tarda: il servizio muore prima di saperlo
            if first_slow {
                std::thread::sleep(Duration::from_secs(6));
            }
            json!({"ok": true, "result": {"message_id": mid, "date": now_s(), "text": text, "chat": {"id": OWNER, "type": "private"}}})
        }
        _ => json!({"ok": true, "result": true}),
    }
}

fn inject(mock: &Arc<Mutex<Mock>>, text: &str, chat: i64) {
    let mut m = mock.lock().unwrap();
    m.uid += 1;
    m.mid += 1;
    let (uid, mid) = (m.uid, m.mid);
    let kind = if chat > 0 { "private" } else { "group" };
    m.updates.push(json!({"update_id": uid, "message": {"message_id": mid, "date": now_s(), "text": text,
        "from": {"id": if chat < 0 { 31337 } else { OWNER }, "is_bot": false, "first_name": if chat < 0 { "Ospite" } else { "Prova" }},
        "chat": {"id": chat, "type": kind, "title": "Gruppo prova"}}}));
}

/// Quante volte un testo è arrivato in chat (per id di consegna, più quelli senza).
fn arrived(mock: &Arc<Mutex<Mock>>, mark: &str) -> usize {
    let m = mock.lock().unwrap();
    m.delivered.values().filter(|(t, _)| t.contains(mark)).count() + m.plain.iter().filter(|t| t.contains(mark)).count()
}

fn attempts(mock: &Arc<Mutex<Mock>>, mark: &str) -> Vec<String> {
    mock.lock().unwrap().attempts.iter().filter(|(_, t)| t.contains(mark)).map(|(d, _)| d.clone()).collect()
}

fn all_texts(mock: &Arc<Mutex<Mock>>) -> Vec<String> {
    let m = mock.lock().unwrap();
    m.delivered.values().map(|(t, _)| t.clone()).chain(m.plain.iter().cloned()).collect()
}

// ---------- il servizio, fermato come lo ferma launchd ----------

struct Bench {
    home: PathBuf,
    env: Vec<(String, String)>,
    child: Option<Child>,
}

// il claude finto: conta le partenze, manda un messaggio, lavora 25 s, ne manda un altro, risponde col JSON di claude.
// 25 s: PARTE1 è trattenuta al più 10 s (un turno murato può ancora passare la richiesta a Jarvis, `HOLD_MAX_MS`) e la
// coda la manda nel suo giro di 5 s; il segnale deve cadere col turno ancora in volo anche dopo l'uscita lenta su
// SIGTERM (2 s per l'invio a metà); con 6 s il turno finiva prima e la prova non provava niente
const CLAUDE: &str = "#!/bin/sh\nmode=new; sid=''; prev=''\nfor a in \"$@\"; do case \"$prev\" in --resume) mode=resume; sid=$a;; --session-id) sid=$a;; esac; prev=$a; done\n\
     cat > /dev/null\necho \"start $$ $mode\" >> \"$CALLS\"\n\
     mkdir -p \"$PROJ/p\"; echo '{\"type\":\"user\"}' >> \"$PROJ/p/$sid.jsonl\"\n\
     jc s \"PARTE1 dal muro\" >/dev/null\nsleep 25\njc s \"PARTE2 dal muro\" >/dev/null\necho \"end $$\" >> \"$CALLS\"\n\
     printf '{\"subtype\":\"success\",\"is_error\":false,\"result\":\"testo finale privato\",\"session_id\":\"%s\"}' \"$sid\"\n";

/// Un claude finto che lavora 12 s quando parte nella modalità `when` («new» o «resume») e risponde subito nell'altra,
/// sempre col JSON `result` (con la sessione al posto di %s). bash, not sh: the result carries `\"` and dash's printf keeps the backslash, which breaks the JSON.
fn claude_with(when: &str, result: &str) -> String {
    format!(
        "#!/bin/bash\nmode=new; sid=''; prev=''\nfor a in \"$@\"; do case \"$prev\" in --resume) mode=resume; sid=$a;; --session-id) sid=$a;; esac; prev=$a; done\n\
         cat > /dev/null\necho \"start $$ $mode\" >> \"$CALLS\"\n\
         mkdir -p \"$PROJ/p\"; echo '{{\"type\":\"user\"}}' >> \"$PROJ/p/$sid.jsonl\"\n\
         [ \"$mode\" = {when} ] && sleep 12\necho \"end $$\" >> \"$CALLS\"\nprintf '{result}' \"$sid\"\n"
    )
}

impl Bench {
    fn new(name: &str, port: u16, jobs: Value) -> Bench {
        Bench::with(name, port, jobs, CLAUDE)
    }

    fn with(name: &str, port: u16, jobs: Value, script: &str) -> Bench {
        let base = std::env::temp_dir().join(format!("jc-riavvio-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (home, uhome, ws) = (base.join("home"), base.join("userhome"), base.join("ws"));
        for d in [&home, &uhome, &ws] {
            std::fs::create_dir_all(d).unwrap();
        }
        let calls = base.join("calls.log");
        std::fs::write(&calls, "").unwrap();
        let claude = base.join("claude");
        // guest turns ask `claude --version` first (2.1.299 or later, see engine::guest_claude_check). Nel muro claude gira
        // nel suo sandbox con l'ambiente del motore (niente CALLS né JC): registra nella sua configurazione isolata e
        // manda con `jc s` passando dal ponte, come il Bash vero (run-client.mjs)
        let tools_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tools");
        let prelude = format!("\n[ \"$1\" = --version ] && {{ echo '2.1.339 (Claude Code)'; exit 0; }}\n\
            if [ -n \"$JARVIS_BRIDGE_URL\" ]; then CALLS=\"$CLAUDE_CONFIG_DIR/calls.log\"; PROJ=\"$CLAUDE_CONFIG_DIR/projects\"\n\
              jc() {{ node '{client}' \"$JARVIS_BRIDGE_URL\" \"$(printf 'jc %s \"%s\"' \"$1\" \"$2\" | /usr/bin/base64)\" \"$(printf %s \"$PWD\" | /usr/bin/base64)\"; }}\n\
            else PROJ=\"$HOME/.claude/projects\"; jc() {{ \"$JC\" \"$@\"; }}; fi\n", client = tools_dir.join("run-client.mjs").display());
        std::fs::write(&claude, script.replacen('\n', &prelude, 1)).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let tools = Path::new(env!("CARGO_MANIFEST_DIR")).join("tools");
        let cfg = json!({"channels": {"finto": {"base": format!("http://127.0.0.1:{port}/botfinto")}},
            "turno": {"cmd": [], "maxSeconds": 120},
            "regole": {"owners": [format!("finto:{OWNER}")], "dm": {"finto": [OWNER.to_string()]},
                "groups": [{"channel": "finto", "chat": GROUP.to_string(), "active": true, "mention": false}]},
            "main": {"channel": "finto", "chat": OWNER.to_string()}});
        std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
        // il muro finto della misura: nessun sandbox, ponte e broker veri
        let engine = json!({"agents": {"main": {"workspace": ws}}, "policy": tools.join("riavvio/guard/policy.js"), "topics": "http://127.0.0.1:9"});
        std::fs::write(home.join("engine.json"), engine.to_string()).unwrap();
        std::fs::write(home.join("jobs.json"), jobs.to_string()).unwrap();
        let s = |p: &Path| p.display().to_string();
        let env = vec![
            ("JARVIS_CHANNELS_HOME".into(), s(&home)),
            ("HOME".into(), s(&uhome)),
            ("CLAUDE_BIN".into(), s(&claude)),
            ("CALLS".into(), s(&calls)),
            ("JC".into(), BIN.into()),
            ("JARVIS_CHANNELS_TOOLS".into(), s(&tools)),
            ("JARVIS_QUADRA_URL".into(), String::new()),
            // the bench stands in for a confined machine: its guest turns are fake and read no secret
            ("JC_ALLOW_UNCONFINED_GUESTS".into(), "1".into()),
            // claude murato parla col proxy degli account (qui nessuno: il claude è finto)
            ("ANTHROPIC_BASE_URL".into(), "http://127.0.0.1:9".into()),
        ];
        Bench { home, env, child: None }
    }

    /// Le partenze del claude finto: fuori dal muro nel file del banco, nel muro nella configurazione isolata del gruppo.
    fn calls(&self) -> String {
        let guests = std::fs::read_dir(self.home.join("guest-claude")).into_iter().flatten().flatten().map(|d| d.path().join("calls.log"));
        std::iter::once(self.home.parent().unwrap().join("calls.log")).chain(guests).map(|f| std::fs::read_to_string(f).unwrap_or_default()).collect()
    }

    fn db(&self) -> rusqlite::Connection {
        rusqlite::Connection::open(self.home.join("channels.sqlite")).unwrap()
    }

    fn boots(&self) -> i64 {
        self.db().query_row("SELECT COUNT(*) FROM log WHERE what = 'avvio'", [], |r| r.get(0)).unwrap_or(0)
    }

    /// Parte in un gruppo suo, come un job di launchd; torna quando ha scritto «avvio» (pronto) e quanto ci ha messo.
    fn start(&mut self) -> Duration {
        let before = if self.home.join("channels.sqlite").exists() { self.boots() } else { 0 };
        let log = std::fs::OpenOptions::new().create(true).append(true).open(self.home.join("processo.log")).unwrap();
        let t0 = Instant::now();
        let mut c = Command::new(BIN);
        // un turno per messaggio, subito: l'attesa della raffica (15 s) la prova muro_una_risposta
        c.arg("run").env("JARVIS_HOST_ROLE", "tutti").envs(self.env.iter().map(|(k, v)| (k, v))).stdout(log.try_clone().unwrap()).stderr(log).process_group(0);
        self.child = Some(c.spawn().unwrap());
        while t0.elapsed() < Duration::from_secs(20) {
            if self.home.join("channels.sqlite").exists() && self.boots() > before {
                return t0.elapsed();
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("il servizio non è partito: {}", std::fs::read_to_string(self.home.join("processo.log")).unwrap_or_default());
    }

    /// Come launchd: il segnale al principale; uscito (o dopo ExitTimeOut, 20 s) SIGKILL al suo gruppo.
    fn stop(&mut self, sig: &str) -> Duration {
        let mut c = self.child.take().unwrap();
        let pid = c.id() as i32;
        let t0 = Instant::now();
        unsafe { libc::kill(pid, if sig == "TERM" { libc::SIGTERM } else { libc::SIGKILL }) };
        while t0.elapsed() < Duration::from_secs(20) && c.try_wait().unwrap().is_none() {
            std::thread::sleep(Duration::from_millis(10));
        }
        let took = t0.elapsed();
        unsafe { libc::kill(-pid, libc::SIGKILL) };
        let _ = c.wait();
        took
    }

    /// Aspetta che `done` sia vero, al più `secs`.
    fn until(&self, secs: u64, done: impl Fn() -> bool) -> bool {
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end {
            if done() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        done()
    }

    /// Il registro del processo e le note, per capire un rosso.
    fn diag(&self) -> String {
        let notes: Vec<String> = {
            let c = self.db();
            let mut q = c.prepare("SELECT what, COALESCE(detail, '') FROM log ORDER BY rowid").unwrap();
            q.query_map([], |r| Ok(format!("{}: {}", r.get::<_, String>(0)?, r.get::<_, String>(1)?))).unwrap().flatten().collect()
        };
        let runs: Vec<String> = {
            let c = self.db();
            let mut q = c.prepare("SELECT job, start, end, status, COALESCE(dir, '') FROM cron_runs").unwrap();
            q.query_map([], |r| Ok(format!("{} {} {:?} {} {}", r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?))).unwrap().flatten().collect()
        };
        let files: Vec<String> = walk(&self.home.join("runs"));
        format!("{}\n{}\ncron_runs {runs:?}\nfile {files:?}\njobs {}", std::fs::read_to_string(self.home.join("processo.log")).unwrap_or_default(), notes.join("\n"), std::fs::read_to_string(self.home.join("jobs.json")).unwrap_or_default())
    }

    /// Un turno in coda scritto direttamente nel database, come lo lascia un processo morto prima di prenderlo.
    fn seed_turn(&self, key: &str, channel: &str, meta: Value) {
        let db = jarvis_channels::store::open(&self.home.join("channels.sqlite").display().to_string()).unwrap();
        db.lock().unwrap().execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, ?2, 'g', NULL, 'group', 'fammi il lavoro lungo', 'pending', ?3, ?4)",
            (key, channel, jarvis_channels::store::now_ms(), meta.to_string()),
        ).unwrap();
    }

    fn count(&self, sql: &str) -> i64 {
        self.db().query_row(sql, [], |r| r.get(0)).unwrap_or(-1)
    }

    fn runs_left(&self) -> Vec<String> {
        std::fs::read_dir(self.home.join("runs")).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| !n.starts_with('.')).collect()
    }

    fn outbox(&self) -> Vec<(String, String)> {
        let c = self.db();
        let mut q = c.prepare("SELECT origin, status FROM outbox ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().flatten().collect()
    }
}

fn walk(d: &Path) -> Vec<String> {
    let mut out = vec![];
    for e in std::fs::read_dir(d).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(walk(&p));
        } else {
            out.push(format!("{} = {}", p.display(), std::fs::read_to_string(&p).unwrap_or_default().chars().take(200).collect::<String>()));
        }
    }
    out
}

impl Drop for Bench {
    fn drop(&mut self) {
        if let Some(mut c) = self.child.take() {
            unsafe { libc::kill(-(c.id() as i32), libc::SIGKILL) };
            let _ = c.wait();
        }
        // i giri staccati rimasti (un'asserzione fallita a metà): via anche loro
        for d in std::fs::read_dir(self.home.join("runs")).into_iter().flatten().flatten() {
            if let Some(p) = std::fs::read_to_string(d.path().join("pid")).ok().and_then(|p| p.trim().parse::<i32>().ok()) {
                unsafe { libc::kill(-p, libc::SIGKILL) };
            }
        }
        let _ = std::fs::remove_dir_all(self.home.parent().unwrap());
    }
}

/// Un turno nel muro a metà (claude finto nel suo `sleep`, PARTE1 a metà invio): il servizio si ferma e riparte.
fn wall_turn_survives(sig: &str) {
    let (port, mock) = start_mock();
    let mut b = Bench::new(&format!("muro-{sig}"), port, json!([]));
    b.start();
    inject(&mock, "fammi la lista dei clienti", GROUP);
    assert!(b.until(30, || !attempts(&mock, SLOW).is_empty()), "il turno non è partito: {}", b.calls());
    std::thread::sleep(Duration::from_millis(500));
    let stopped = b.stop(sig);
    let ready = b.start();
    let done = b.until(50, || {
        let c = b.db();
        let open: i64 = c.query_row("SELECT COUNT(*) FROM turns WHERE status <> 'done'", [], |r| r.get(0)).unwrap_or(1);
        let queued: i64 = c.query_row("SELECT COUNT(*) FROM outbox WHERE status IN ('pending', 'sending')", [], |r| r.get(0)).unwrap_or(1);
        open == 0 && queued == 0 && arrived(&mock, "PARTE2") > 0
    });
    let calls = b.calls();
    let outbox = b.outbox();
    eprintln!("{sig}: uscita {stopped:?}, pronto {ready:?}, chiamate:\n{calls}\ncoda {outbox:?}\ntentativi PARTE1 {:?}\n{}", attempts(&mock, SLOW), b.diag());
    assert!(done, "il turno non è finito: {calls}\n{outbox:?}\n{:?}", all_texts(&mock));
    // il turno era ancora in volo quando il servizio è morto: lo ha chiuso il servizio nuovo
    let closed_by_new = b.diag().split("avvio:").nth(2).is_some_and(|after| after.contains("testo_finale_privato"));
    assert!(closed_by_new, "il segnale è caduto a turno già finito: {}", b.diag());
    assert_eq!(calls.matches("start ").count(), 1, "il claude finto è partito una volta sola (nessun token rifatto): {calls}");
    assert!(!calls.contains("resume"), "nessuna ripresa con --resume: {calls}");
    assert_eq!(calls.matches("end ").count(), 1, "{calls}");
    assert_eq!(arrived(&mock, "PARTE1"), 1, "il messaggio a metà invio arriva una volta: {:?}", all_texts(&mock));
    assert_eq!(arrived(&mock, "PARTE2"), 1, "{:?}", all_texts(&mock));
    let tries = attempts(&mock, SLOW);
    assert!(tries.len() == 2 && tries[0] == tries[1] && !tries[0].is_empty(), "rimandato col suo id di consegna, non con uno nuovo: {tries:?}");
    assert!(!all_texts(&mock).iter().any(|t| t.contains('❌') || t.contains("privato")), "niente guasti né testo privato in chat: {:?}", all_texts(&mock));
    assert!(outbox.iter().all(|(_, s)| s == "sent"), "la coda non perde niente: {outbox:?}");
    assert_eq!(outbox.iter().filter(|(o, _)| o.starts_with("invio:")).count(), 2, "e non raddoppia: {outbox:?}");
    let turns: i64 = b.db().query_row("SELECT COUNT(*) FROM turns", [], |r| r.get(0)).unwrap();
    assert_eq!(turns, 1);
    assert!(ready < Duration::from_secs(2), "pronto in {ready:?}");
    assert!(stopped < Duration::from_secs(5), "uscita in {stopped:?}");
}

#[test]
fn a_wall_turn_survives_sigterm_without_redoing_anything() {
    wall_turn_survives("TERM");
}

#[test]
fn a_wall_turn_survives_sigkill_without_redoing_anything() {
    wall_turn_survives("KILL");
}

/// Un cron a comando a metà giro: non riparte da capo, la sua uscita arriva una volta, il giro è chiuso bene.
fn cron_survives(sig: &str) {
    let (port, mock) = start_mock();
    let calls_cmd = "echo \"cron start $$\" >> \"$CALLS\"; sleep 6; echo \"cron end $$\" >> \"$CALLS\"; echo CRONFATTO";
    // ogni minuto, con l'ultimo giro 58 s fa: parte fra 2 s, o subito se l'avvio è lento (un orario fisso, saltato da
    // un avvio lento sotto carico, non partirebbe più)
    let jobs = json!([{"id": "c1", "name": "giro di prova", "paused": false, "schedule": {"kind": "every", "minutes": 1},
        "run": {"kind": "command", "argv": ["/bin/sh", "-c", calls_cmd]}, "deliver": {"channel": "finto", "chat": OWNER.to_string()}}]);
    let mut b = Bench::new(&format!("cron-{sig}"), port, jobs);
    let seed = jarvis_channels::store::now_ms() - 58_000;
    jarvis_channels::store::open(&b.home.join("channels.sqlite").display().to_string()).unwrap().lock().unwrap()
        .execute("INSERT INTO cron_runs (job, start, end, status) VALUES ('c1', ?1, ?1, 'ok')", [seed]).unwrap();
    b.start();
    assert!(b.until(20, || b.calls().contains("cron start")), "il cron non è partito: {}", b.diag());
    std::thread::sleep(Duration::from_secs(1));
    b.stop(sig);
    let ready = b.start();
    let done = b.until(30, || arrived(&mock, "CRONFATTO") > 0 && b.db().query_row("SELECT COUNT(*) FROM cron_runs WHERE end IS NULL", [], |r| r.get::<_, i64>(0)).unwrap_or(1) == 0);
    std::thread::sleep(Duration::from_secs(1));
    let calls = b.calls();
    let runs: Vec<(String, Option<String>)> = {
        let c = b.db();
        let mut q = c.prepare("SELECT status, error FROM cron_runs WHERE start > ?1").unwrap();
        q.query_map([seed], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().flatten().collect()
    };
    assert!(done, "il giro non è finito: {calls} {runs:?}");
    assert_eq!(calls.matches("cron start").count(), 1, "il comando non riparte da capo: {calls}");
    assert_eq!(arrived(&mock, "CRONFATTO"), 1, "{:?}", all_texts(&mock));
    assert_eq!(runs, vec![("ok".to_string(), None)], "un giro solo, chiuso bene e non «interrotto da un riavvio»");
    assert!(ready < Duration::from_secs(2), "pronto in {ready:?}");
}

#[test]
fn a_command_cron_survives_sigterm_without_starting_over() {
    cron_survives("TERM");
}

#[test]
fn a_command_cron_survives_sigkill_without_starting_over() {
    cron_survives("KILL");
}

/// L'id di consegna è della riga, non del tentativo: uguale prima e dopo un crash, e nei limiti dei canali (il `nonce` di
/// Discord ammette 25 caratteri, il pezzo aggiunge il suo numero; il message id WhatsApp ha la forma dei client web).
#[test]
fn the_delivery_id_belongs_to_the_row_and_fits_the_channels() {
    use jarvis_channels::outbox::delivery_id;
    let (a, b) = (delivery_id(1_234_567, 1_794_176_604_712), delivery_id(1_234_567, 1_794_176_604_712));
    assert_eq!(a, b);
    assert_ne!(a, delivery_id(1_234_568, 1_794_176_604_712));
    assert!(a.len() <= 22, "{a}");
    let wa = jarvis_channels::channels::whatsapp::message_id_of(&a);
    assert_eq!(wa, jarvis_channels::channels::whatsapp::message_id_of(&b));
    assert!(wa.starts_with("3EB0") && wa.len() == 20 && wa[4..].bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_lowercase()), "{wa}");
    // FNV-1a fissato: se cambiasse (un'altra funzione d'impronta) i rinvii dopo un aggiornamento avrebbero un id nuovo
    assert_eq!(jarvis_channels::detach_run::fnv1a(b"a"), 0xaf63dc4c8601ec8c);
}

/// Un giro in più rimasto a metà da un riavvio riparte all'avvio col testo che aveva, e la sua riga sparisce a giro finito.
#[tokio::test(flavor = "multi_thread")]
async fn a_follow_up_round_cut_by_a_restart_runs_again_with_the_same_text() {
    use jarvis_channels::outbox::Outbox;
    use jarvis_channels::turn::{TurnConfig, TurnQueue};
    let dir = std::env::temp_dir().join(format!("jc-riavvio-giro-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = jarvis_channels::store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let seen = dir.join("visto");
    let job = jarvis_channels::bg::register(&db, &jarvis_channels::bg::NewJob {
        turn_id: 5, key: "f:1", channel: "f", chat: "1", thread: None, chat_type: "dm", topic_id: "", kind: "command", reference: "p1",
        label: "copia", eta_min: None, meta: r#"{"owner":true}"#, wakes: true, started: 1,
    })
    .unwrap();
    db.lock().unwrap().execute("INSERT INTO bg_rounds (job_id, mark, failure, text, created) VALUES (?1, 'esito', 0, 'GIRO DI PRIMA', ?2)", (job, jarvis_channels::store::now_ms())).unwrap();
    let cmd = format!("cat >> '{}'; printf NO_REPLY", seen.display());
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let q = TurnQueue::new(db.clone(), outbox, TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), cmd], max_seconds: 20 }, Default::default());
    assert_eq!(q.resume_rounds(), 1);
    q.idle().await;
    let left: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM bg_rounds", [], |r| r.get(0)).unwrap();
    let got = std::fs::read_to_string(&seen).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(got, "GIRO DI PRIMA");
    assert_eq!(left, 0, "a giro finito la riga non resta");
}

/// Un canale che annota cosa gli si chiede di togliere.
struct Ends(Mutex<Vec<String>>);

#[async_trait::async_trait]
impl jarvis_channels::channel::Channel for Ends {
    fn name(&self) -> &str {
        "discord"
    }
    async fn start(&self, _: tokio::sync::mpsc::UnboundedSender<jarvis_channels::channel::Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> jarvis_channels::channel::SendResult {
        jarvis_channels::channel::SendResult::ok()
    }
    async fn progress(&self, _: &str, _: Option<&str>, _: Option<&str>, _: &str) -> Option<String> {
        Some("m-avanzamento".into())
    }
    async fn progress_end(&self, chat: &str, _: Option<&str>, handle: &str) {
        self.0.lock().unwrap().push(format!("{chat} {handle}"));
    }
    async fn stop(&self) {}
}

/// «⏳ Al lavoro…» aperto da un processo morto non lo chiudeva più nessuno: restava «in corso» nella chat (Discord, 08/11).
/// Il servizio nuovo lo toglie; uno chiuso a turno finito non lascia niente da togliere.
#[tokio::test]
async fn a_progress_message_left_by_a_dead_process_is_removed_at_startup() {
    use jarvis_channels::outbox::Outbox;
    let dir = std::env::temp_dir().join(format!("jc-riavvio-avanzamento-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = jarvis_channels::store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let ch = Arc::new(Ends(Mutex::default()));
    let chans: HashMap<String, Arc<dyn jarvis_channels::channel::Channel>> = HashMap::from([("discord".to_string(), ch.clone() as Arc<dyn jarvis_channels::channel::Channel>)]);
    // il processo di prima: un avanzamento chiuso e uno lasciato aperto dal riavvio
    let before = Outbox::new(db.clone(), chans.clone(), None);
    let closed = before.progress("discord", "c1", None, None, "⏳ uno").await.unwrap();
    before.progress_end("discord", "c1", None, &closed).await;
    let open = before.progress("discord", "c2", None, None, "⏳ due").await.unwrap();
    // la risposta in streaming di quel turno: la sua riga restava «streaming» per sempre (10/11)
    before.stream_open(jarvis_channels::outbox::Message { channel: "discord", chat: "c2", thread: None, text: "", origin: "turno:1", media: None }, &open);
    ch.0.lock().unwrap().clear();
    // il servizio nuovo
    let after = Outbox::new(db.clone(), chans, None);
    after.tick().await;
    let ends = ch.0.lock().unwrap().clone();
    let left: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM outbox WHERE status IN ('avanzamento', 'pending', 'streaming')", [], |r| r.get(0)).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(ends, ["c2 m-avanzamento"], "solo quello rimasto aperto, una volta");
    assert_eq!(left, 0);
}

/// Il tetto di spesa su una sessione ripresa fa un secondo giro a sessione nuova. Un riavvio durante quel giro lo
/// scambiava per il primo (stessa chiave), e il terzo giro partiva pagato: ora il secondo ha una chiave sua (09/11).
#[test]
fn a_restart_during_the_fresh_round_after_the_budget_does_not_pay_a_third_round() {
    let (port, _mock) = start_mock();
    let budget = r#"{\"subtype\":\"error_max_budget_usd\",\"is_error\":true,\"result\":\"\",\"session_id\":\"%s\"}"#;
    let mut b = Bench::with("tetto", port, json!([]), &claude_with("new", budget));
    std::fs::write(b.home.join("sessions.json"), r#"{"k-tetto": "sess-vecchia"}"#).unwrap();
    // la sessione murata sta nella configurazione isolata del gruppo (una in ~/.claude riparte nuova)
    let transcripts = jarvis_channels::engine::guest_claude_dir(&b.home, "finto", "g").join("projects/p");
    std::fs::create_dir_all(&transcripts).unwrap();
    std::fs::write(transcripts.join("sess-vecchia.jsonl"), "").unwrap();
    b.seed_turn("k-tetto", "-", json!({"agent": "main", "walled": true, "sender_id": "x", "sender_name": "Ospite"}));
    b.start();
    // il primo giro (ripresa) prende il tetto subito, il secondo (sessione nuova) lavora: lì cade il riavvio
    assert!(b.until(30, || b.calls().matches("start ").count() >= 2), "il giro a sessione nuova non è partito: {}\n{}", b.calls(), b.diag());
    std::thread::sleep(Duration::from_secs(2));
    b.stop("KILL");
    let ready = b.start();
    let done = b.until(40, || b.count("SELECT COUNT(*) FROM turns WHERE status = 'pending'") == 0);
    let calls = b.calls();
    assert!(done, "il turno non è finito: {calls}\n{}", b.diag());
    assert_eq!(calls.matches("start ").count(), 2, "due giri come senza riavvio, non tre: {calls}");
    assert_eq!(calls.matches("end ").count(), 2, "{calls}");
    // il turno risulta chiuso nel database un attimo prima che `turn_closed` tolga le cartelle dei giri: si aspetta
    // la pulizia invece di leggerla nello stesso istante (sotto carico la gara si perdeva)
    assert!(b.until(10, || b.runs_left().is_empty()), "le cartelle dei giri non restano: {:?}", b.runs_left());
    assert!(ready < Duration::from_secs(2), "pronto in {ready:?}");
}

/// Un turno chiuso ha ancora dei passi: qui il giro in più per l'ospite di un gruppo a invio esplicito rimasto senza
/// risposta. Un riavvio durante quel giro lo perdeva (viveva solo in memoria): ora il servizio nuovo lo riprende dal
/// passo dov'era, si riaggancia al giro staccato e scrive la nota una volta (09/11).
fn the_steps_after_closing_survive(sig: &str) {
    let (port, _mock) = start_mock();
    let ok = r#"{\"subtype\":\"success\",\"is_error\":false,\"result\":\"testo finale privato\",\"session_id\":\"%s\"}"#;
    let mut b = Bench::with(&format!("dopo-{sig}"), port, json!([]), &claude_with("resume", ok));
    b.seed_turn("k-ospite", "x", json!({"agent": "main", "walled": true, "explicit_send_only": true, "sender_id": "x", "sender_name": "Ospite"}));
    b.start();
    // il turno risponde subito (testo privato, nessun `jc s`): il giro in più riprende la sessione e lavora
    assert!(b.until(30, || b.calls().matches("start ").count() >= 2), "il giro in più non è partito: {}\n{}", b.calls(), b.diag());
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(b.count("SELECT COUNT(*) FROM turn_after"), 1, "il passo rimasto è scritto: {}", b.diag());
    let stopped = b.stop(sig);
    let ready = b.start();
    let notes = "SELECT COUNT(*) FROM log WHERE what IN ('ospite_senza_risposta', 'testo_finale_privato')";
    let done = b.until(40, || b.count(notes) >= 1 && b.count("SELECT COUNT(*) FROM turn_after") == 0);
    std::thread::sleep(Duration::from_secs(1));
    let calls = b.calls();
    assert!(done, "il giro in più non è stato ripreso: {calls}\n{}", b.diag());
    assert_eq!(calls.matches("start ").count(), 2, "il giro in più non si rifà: {calls}");
    assert_eq!(b.count(notes), 1, "la nota una volta: {}", b.diag());
    assert!(b.diag().contains("dopo_turno_ripreso"), "{}", b.diag());
    let inflight = std::fs::read_to_string(b.home.join("inflight.json")).unwrap_or_default();
    assert!(inflight.trim() == "{}" || inflight.is_empty(), "nessuna voce resta: {inflight}");
    assert!(b.runs_left().is_empty(), "le cartelle dei giri non restano: {:?}", b.runs_left());
    assert!(ready < Duration::from_secs(2), "pronto in {ready:?}");
    assert!(stopped < Duration::from_secs(5), "uscita in {stopped:?}");
}

#[test]
fn the_steps_after_closing_survive_sigterm() {
    the_steps_after_closing_survive("TERM");
}

#[test]
fn the_steps_after_closing_survive_sigkill() {
    the_steps_after_closing_survive("KILL");
}

/// Prima di rimettere un binario di prima (`cutover.sh indietro`): con il segnale `.ferma` un turno nuovo non lancia il
/// suo giro staccato e resta in coda; `staccati --aspetta` dice 1 finché un giro è vivo, 0 quando non ce n'è più.
#[test]
fn going_back_to_an_older_binary_waits_for_the_detached_rounds_and_starts_none() {
    let (port, mock) = start_mock();
    let mut b = Bench::new("indietro", port, json!([]));
    b.start();
    inject(&mock, "fammi la lista dei clienti", GROUP);
    assert!(b.until(30, || b.calls().contains("start ")), "il turno non è partito: {}", b.diag());
    let staccati = |args: &[&str]| Command::new(BIN).arg("staccati").args(args).envs(b.env.iter().map(|(k, v)| (k, v))).output().unwrap();
    // un giro vivo: dopo 1 s ancora in volo, esce 1 e il servizio torna normale
    let busy = staccati(&["--aspetta", "1"]);
    assert_eq!(busy.status.code(), Some(1), "{}", String::from_utf8_lossy(&busy.stdout));
    assert!(!b.home.join("runs/.ferma").exists(), "con un giro in volo il segnale si toglie");
    // finito il giro, esce 0 e il segnale resta: i turni nuovi aspettano in coda
    let quiet = staccati(&["--aspetta", "60"]);
    assert_eq!(quiet.status.code(), Some(0), "{}", String::from_utf8_lossy(&quiet.stdout));
    assert!(b.until(20, || b.count("SELECT COUNT(*) FROM turns WHERE status = 'pending'") == 0));
    inject(&mock, "e anche quella dei fornitori", GROUP);
    assert!(b.until(10, || b.count("SELECT COUNT(*) FROM turns WHERE status = 'pending'") == 1), "{}", b.diag());
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(b.calls().matches("start ").count(), 1, "nessun giro nuovo parte durante il ritorno: {}", b.calls());
    // il servizio che riparte (qui lo stesso binario) toglie il segnale e prende il turno rimasto in coda
    b.stop("TERM");
    b.start();
    assert!(b.until(40, || b.calls().matches("end ").count() == 2), "il turno in coda non è ripartito: {}\n{}", b.calls(), b.diag());
    assert!(!b.home.join("runs/.ferma").exists());
}

/// Vivo lo dice il lucchetto del sorvegliante, non il pid: dopo un riavvio del Mac lo stesso numero può essere il gruppo
/// di un altro, e lo si prendeva per proprio (aspettato fino alla scadenza, poi fermato con un SIGTERM al gruppo estraneo).
#[test]
fn a_pid_reused_by_another_process_group_is_not_taken_for_a_live_round() {
    use std::os::unix::process::CommandExt;
    let dir = std::env::temp_dir().join(format!("jc-riavvio-pid-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut other = Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
    std::fs::write(dir.join("pid"), other.id().to_string()).unwrap();
    std::fs::write(dir.join("lock"), "").unwrap();
    let foreign = jarvis_channels::detach_run::adoptable(&dir);
    // e il Drop di un giro adottato non manda niente al gruppo estraneo
    drop(jarvis_channels::detach_run::Run::adopt(&dir));
    std::thread::sleep(Duration::from_millis(300));
    let survived = other.try_wait().unwrap().is_none();
    unsafe { libc::kill(-(other.id() as i32), libc::SIGKILL) };
    let _ = other.wait();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(!foreign, "un gruppo che non tiene il lucchetto non è il nostro giro");
    assert!(survived, "il gruppo estraneo non va fermato");
}

/// Alla scadenza il giro si ferma tutto: SIGTERM e, a chi lo ignora, SIGKILL dopo 5 s. Prima restava un orfano per
/// sempre (la cartella si cancella e nessuno lo segue più) e il giro dopo ne lanciava un altro accanto.
#[tokio::test]
async fn a_round_given_up_at_its_deadline_leaves_no_orphan_even_if_it_ignores_sigterm() {
    let dir = std::env::temp_dir().join(format!("jc-riavvio-scadenza-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    unsafe { std::env::set_var("JARVIS_CHANNELS_SELF", BIN) };
    let spec = jarvis_channels::detach_run::Spec {
        main: jarvis_channels::detach_run::Proc { program: "/bin/sh".into(), args: vec!["-c".into(), "trap '' TERM; echo $$ > \"$D/figlio\"; sleep 300".into()], env: vec![("D".into(), dir.display().to_string())], cwd: None, secret_env: vec![], ..Default::default() },
        bridge: None,
        ..Default::default()
    };
    let mut run = jarvis_channels::detach_run::Run::start(&dir, &spec, None).unwrap();
    let waited = tokio::time::timeout(Duration::from_secs(2), run.wait()).await;
    assert!(waited.is_err(), "il giro lavora ancora");
    let child: i32 = loop {
        if let Some(p) = std::fs::read_to_string(dir.join("figlio")).ok().and_then(|p| p.trim().parse().ok()) {
            break p;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let alive = |p: i32| unsafe { libc::kill(p, 0) == 0 };
    drop(run);
    tokio::time::sleep(Duration::from_secs(1)).await;
    let after_term = alive(child);
    tokio::time::sleep(Duration::from_secs(6)).await;
    let after_kill = alive(child);
    let _ = std::fs::remove_dir_all(&dir);
    assert!(after_term, "chi ignora SIGTERM c'è ancora dopo un secondo (la prova prova il SIGKILL)");
    assert!(!after_kill, "dopo 5 s il SIGKILL lo toglie");
}

/// Il ritorno a un binario di prima con un passo dopo il turno in volo (il giro in più per l'ospite, nel muro): il giro
/// in più non resta fermo dal segnale, `staccati` aspetta che finisca e che la riga in `turn_after` se ne vada, e solo
/// allora esce 0 col segnale «tutto». Prima usciva 0 con il passo fermo a metà: il binario di prima non lo conosce e non
/// lo faceva più, e rimesso il nuovo partiva fuori tempo (09/11, revisione).
#[test]
fn going_back_waits_for_the_steps_after_closing_instead_of_freezing_them() {
    let (port, _mock) = start_mock();
    let ok = r#"{\"subtype\":\"success\",\"is_error\":false,\"result\":\"testo finale privato\",\"session_id\":\"%s\"}"#;
    let mut b = Bench::with("indietro-dopo", port, json!([]), &claude_with("resume", ok));
    b.seed_turn("k-ospite", "x", json!({"agent": "main", "walled": true, "explicit_send_only": true, "sender_id": "x", "sender_name": "Ospite"}));
    b.start();
    assert!(b.until(30, || b.calls().matches("start ").count() >= 2), "il giro in più non è partito: {}\n{}", b.calls(), b.diag());
    assert_eq!(b.count("SELECT COUNT(*) FROM turn_after"), 1, "{}", b.diag());
    let out = Command::new(BIN).args(["staccati", "--aspetta", "60"]).envs(b.env.iter().map(|(k, v)| (k, v))).output().unwrap();
    let said = String::from_utf8_lossy(&out.stdout).into_owned();
    // al momento dell'uscita 0 il passo è finito, non fermo
    let (ends, after) = (b.calls().matches("end ").count(), b.count("SELECT COUNT(*) FROM turn_after"));
    let notes = b.count("SELECT COUNT(*) FROM log WHERE what IN ('ospite_senza_risposta', 'testo_finale_privato')");
    let hold = std::fs::read_to_string(b.home.join("runs/.ferma")).unwrap_or_default();
    assert_eq!(out.status.code(), Some(0), "{said}\n{}", b.diag());
    assert_eq!(ends, 2, "il giro in più è finito prima del cambio: {}", b.calls());
    assert_eq!(after, 0, "nessun passo resta per il binario di prima: {}", b.diag());
    assert_eq!(notes, 1, "{}", b.diag());
    assert_eq!(hold.trim(), "tutto", "da qui nessun giro parte più");
    assert!(b.runs_left().is_empty(), "{:?}", b.runs_left());
}

/// Un giro che ha preso il suo posto (`claim`: la cartella prima del controllo) ma non è ancora partito si vede: `staccati`
/// non dice «niente in volo». Prima il controllo guardava solo i lucchetti tenuti, e un giro nei 6-23 ms fra il controllo
/// e il lucchetto sfuggiva: il binario di prima lo rifaceva accanto, due claude sulla stessa sessione (09/11, revisione).
#[tokio::test]
async fn a_round_that_has_claimed_its_place_is_seen_by_the_hold_and_one_that_has_not_waits() {
    let home = std::env::temp_dir().join(format!("jc-riavvio-posto-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    let runs = home.join("runs");
    std::fs::create_dir_all(&runs).unwrap();
    // passato il controllo prima del segnale: la cartella c'è già
    let first = runs.join("turno-1");
    jarvis_channels::detach_run::claim(&runs, &first, true).await;
    let staccati = |secs: &str| Command::new(BIN).args(["staccati", "--aspetta", secs]).env("JARVIS_CHANNELS_HOME", &home).output().unwrap();
    let busy = staccati("2");
    assert_eq!(busy.status.code(), Some(1), "il posto preso conta: {}", String::from_utf8_lossy(&busy.stdout));
    // a segnale scritto un turno nuovo non prende il posto e aspetta; un giro in più passa
    std::fs::write(runs.join(".ferma"), "").unwrap();
    let second = runs.join("turno-2");
    let (r2, s2) = (runs.clone(), second.clone());
    let waiting = tokio::spawn(async move { jarvis_channels::detach_run::claim(&r2, &s2, true).await });
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let held = !waiting.is_finished() && !second.exists();
    jarvis_channels::detach_run::claim(&runs, &runs.join("turno-3+aa"), false).await;
    let follow_passed = runs.join("turno-3+aa").exists();
    // il segnale «tutto» ferma anche i giri in più
    std::fs::write(runs.join(".ferma"), "tutto").unwrap();
    let (r4, s4) = (runs.clone(), runs.join("turno-4+bb"));
    let follow = tokio::spawn(async move { jarvis_channels::detach_run::claim(&r4, &s4, false).await });
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let follow_held = !follow.is_finished();
    std::fs::remove_file(runs.join(".ferma")).unwrap();
    let released = tokio::time::timeout(Duration::from_secs(3), waiting).await.is_ok() && tokio::time::timeout(Duration::from_secs(3), follow).await.is_ok();
    let _ = std::fs::remove_dir_all(&home);
    assert!(held, "a segnale scritto il turno aspetta senza cartella");
    assert!(follow_passed, "il giro in più non resta fermo dal segnale semplice");
    assert!(follow_held, "col segnale «tutto» resta fermo anche lui");
    assert!(released, "tolto il segnale ripartono");
}

/// La risposta di un turno e l'uscita di un cron si accodano una volta per chiave, nella stessa transazione delle righe:
/// un riavvio fra l'accodamento e la chiusura del lavoro la faceva ripartire (09/11, revisione).
#[test]
fn a_keyed_reply_is_queued_once_even_when_the_close_is_redone() {
    use jarvis_channels::outbox::{Message, Outbox};
    let dir = std::env::temp_dir().join(format!("jc-riavvio-chiave-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = jarvis_channels::store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let m = || Message { channel: "telegram", chat: "1", thread: None, text: "la risposta", origin: "turno:7", media: None };
    let first = Outbox::new(db.clone(), HashMap::new(), None).enqueue_keyed(m(), "turno:7:testo");
    // il processo nuovo rifà la chiusura dello stesso turno
    let again = Outbox::new(db.clone(), HashMap::new(), None).enqueue_keyed(m(), "turno:7:testo");
    let other = Outbox::new(db.clone(), HashMap::new(), None).enqueue_keyed(m(), "turno:8:testo");
    let rows: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM outbox WHERE origin = 'turno:7'", [], |r| r.get(0)).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(first.is_some() && again.is_none() && other.is_some());
    assert_eq!(rows, 2, "una riga per la chiave 7, una per la 8 (stessa origine, chiave diversa)");
}

/// Un passo dopo il turno, o un giro in più di un lavoro, fermo da ore (un binario di prima in servizio nel frattempo) non
/// riparte: partiva verso l'ospite giorni dopo (09/11, revisione). Uno recente sì.
#[tokio::test(flavor = "multi_thread")]
async fn steps_left_for_hours_are_dropped_with_a_note_instead_of_run_late() {
    use jarvis_channels::outbox::Outbox;
    use jarvis_channels::turn::{TurnConfig, TurnQueue};
    let dir = std::env::temp_dir().join(format!("jc-riavvio-vecchi-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = jarvis_channels::store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let old = jarvis_channels::store::now_ms() - 7 * 3_600_000;
    {
        let c = db.lock().unwrap();
        c.execute("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, meta) VALUES (41, 'k', '-', 'g', 'group', 't', 'done', ?1, '{}')", [old]).unwrap();
        c.execute("INSERT INTO turn_after (turn_id, stage, stopped, failed, ask_again, text, row_text) VALUES (41, 1, 0, 0, 1, '', 't')", []).unwrap();
    }
    let job = jarvis_channels::bg::register(&db, &jarvis_channels::bg::NewJob {
        turn_id: 41, key: "k", channel: "-", chat: "g", thread: None, chat_type: "group", topic_id: "", kind: "command", reference: "p9",
        label: "copia", eta_min: None, meta: "{}", wakes: true, started: 1,
    })
    .unwrap();
    db.lock().unwrap().execute("INSERT INTO bg_rounds (job_id, mark, failure, text, created) VALUES (?1, 'esito', 0, 'VECCHIO', ?2)", (job, old)).unwrap();
    let seen = dir.join("visto");
    let cmd = format!("cat >> '{}'; printf NO_REPLY", seen.display());
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let q = TurnQueue::new(db.clone(), outbox, TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), cmd], max_seconds: 20 }, Default::default());
    let (after, rounds) = (q.resume_after(), q.resume_rounds());
    q.idle().await;
    let count = |sql: &str| db.lock().unwrap().query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    let left = count("SELECT COUNT(*) FROM turn_after") + count("SELECT COUNT(*) FROM bg_rounds");
    let notes = count("SELECT COUNT(*) FROM log WHERE what IN ('dopo_turno_scaduto', 'bg_giro_scaduto')");
    let ran = std::fs::read_to_string(&seen).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!((after, rounds), (0, 0));
    assert_eq!(left, 0);
    assert_eq!(notes, 2);
    assert!(ran.is_empty(), "nessun giro partito: {ran}");
}

/// Finito il comando di un giro, ciò che ha lasciato in background con un `&` nudo se ne va (SIGHUP al gruppo, come un
/// terminale che si chiude); ciò che ha staccato apposta con `nohup` resta. Prima restava tutto, fuori dal job di
/// launchd, per sempre, e scriveva ancora nel file `out` già cancellato (09/11, revisione).
#[tokio::test]
async fn a_finished_command_leaves_no_plain_background_child_but_keeps_a_nohup_one() {
    let dir = std::env::temp_dir().join(format!("jc-riavvio-orfani-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    unsafe { std::env::set_var("JARVIS_CHANNELS_SELF", BIN) };
    // «lento»: a nohup started late, as under a loaded Mac (16/12: the SIGHUP after a fixed second reached it before nohup
    // ignored it, and it died with the group). The subshell runs no program for 2 s, then becomes `nohup sleep 303`
    let script = "sleep 301 & echo $! > \"$D/nudo\"; nohup sleep 302 >/dev/null 2>&1 & echo $! > \"$D/nohup\"; \
        ( sleep 2; exec nohup sleep 303 >/dev/null 2>&1 ) & echo $! > \"$D/lento\"; echo fatto";
    let spec = jarvis_channels::detach_run::Spec {
        main: jarvis_channels::detach_run::Proc { program: "/bin/sh".into(), args: vec!["-c".into(), script.into()], env: vec![("D".into(), dir.display().to_string())], cwd: None, secret_env: vec![], ..Default::default() },
        bridge: None,
        ..Default::default()
    };
    let mut run = jarvis_channels::detach_run::Run::start(&dir, &spec, None).unwrap();
    // events, not times: the run's end (`rc`), then the supervisor's exit, which comes only after its SIGHUP to the
    // group. The caps only keep a broken run from hanging the suite
    let out = tokio::time::timeout(Duration::from_secs(120), run.wait()).await.unwrap();
    let pid = |n: &str| std::fs::read_to_string(dir.join(n)).ok().and_then(|p| p.trim().parse::<i32>().ok()).unwrap();
    let (plain, kept, late) = (pid("nudo"), pid("nohup"), pid("lento"));
    let alive = |p: i32| unsafe { libc::kill(p, 0) == 0 };
    // the supervisor holds the run's lock until it exits (a zombie of ours would still answer kill(pid, 0))
    for _ in 0..1200 {
        if !jarvis_channels::detach_run::alive(&dir) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // the SIGHUP has been sent: the plain child dies of it (a zombie until launchd or init reaps it)
    let mut gone = false;
    for _ in 0..1200 {
        if !alive(plain) {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let (kept_alive, late_alive) = (alive(kept), alive(late));
    unsafe {
        libc::kill(plain, libc::SIGKILL);
        libc::kill(kept, libc::SIGKILL);
        libc::kill(late, libc::SIGKILL);
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(out.code, Some(0));
    assert!(gone, "il figlio in background nudo se ne va col giro");
    assert!(kept_alive, "quello staccato con nohup resta");
    assert!(late_alive, "anche il nohup partito tardi resta: il SIGHUP aspetta che abbia fatto in tempo a ignorarlo");
}

/// Prima di mettere in servizio questo binario al posto di uno che non stacca i giri: `quieto` aspetta un momento senza
/// cron aperti e senza figli nel gruppo del servizio (quello di prima li ucciderebbe al riavvio, e il nuovo li rifarebbe
/// da capo: mailwatch ogni 3 minuti, un cron in volo il 10% del tempo). Prima `install` riavviava e basta (09/11).
#[test]
fn quiet_waits_for_open_cron_runs_and_for_children_of_the_old_service() {
    use std::os::unix::process::CommandExt;
    let home = std::env::temp_dir().join(format!("jc-riavvio-quieto-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    let db = jarvis_channels::store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    db.lock().unwrap().execute("INSERT INTO cron_runs (job, start, status) VALUES ('mailwatch', 1, 'running')", []).unwrap();
    let quieto = |args: &[&str]| Command::new(BIN).arg("quieto").args(args).env("JARVIS_CHANNELS_HOME", &home).output().unwrap().status.code();
    let with_cron = quieto(&["--aspetta", "1"]);
    db.lock().unwrap().execute("UPDATE cron_runs SET end = 2", []).unwrap();
    let quiet = quieto(&["--aspetta", "1"]);
    // un servizio di prima con un figlio nel suo gruppo (un cron a comando, un claude nel muro)
    let mut old = Command::new("/bin/sh").args(["-c", "sleep 30 & wait"]).process_group(0).spawn().unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let g = old.id().to_string();
    let with_child = quieto(&["--aspetta", "1", "--gruppo", &g]);
    unsafe { libc::kill(-(old.id() as i32), libc::SIGKILL) };
    let _ = old.wait();
    let _ = std::fs::remove_dir_all(&home);
    assert_eq!(with_cron, Some(1), "un cron aperto non è un momento quieto");
    assert_eq!(quiet, Some(0));
    assert_eq!(with_child, Some(1), "un figlio nel gruppo del servizio non è un momento quieto");
}

/// Ciò che un binario di prima non conosce, scritto nel database, tiene fermo il ritorno indietro: un passo dopo un turno
/// chiuso, un giro in più di un lavoro, un turno con la risposta già in coda e la riga ancora aperta. Ognuno da solo.
#[test]
fn the_hold_waits_for_each_kind_of_step_an_older_binary_does_not_know() {
    let home = std::env::temp_dir().join(format!("jc-riavvio-righe-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    let db = jarvis_channels::store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    let staccati = || Command::new(BIN).args(["staccati", "--aspetta", "2"]).env("JARVIS_CHANNELS_HOME", &home).output().unwrap().status.code();
    let exec = |sql: &str| {
        db.lock().unwrap().execute(sql, []).unwrap();
    };
    let mut got = vec![];
    exec("INSERT INTO turn_after (turn_id, stage, stopped, failed, ask_again, text, row_text) VALUES (1, 1, 0, 0, 1, '', 't')");
    got.push(staccati());
    exec("DELETE FROM turn_after");
    exec("INSERT INTO bg_rounds (job_id, mark, failure, text, created) VALUES (1, 'esito', 0, 'x', 1)");
    got.push(staccati());
    exec("DELETE FROM bg_rounds");
    exec("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created) VALUES (9, 'k', 'f', '1', 'dm', 't', 'pending', 1)");
    exec("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('f', '1', 'risposta', 'turno:9', 'pending', 1, 1)");
    got.push(staccati());
    exec("UPDATE turns SET status = 'done'");
    got.push(staccati());
    let _ = std::fs::remove_dir_all(&home);
    assert_eq!(got, [Some(1), Some(1), Some(1), Some(0)]);
}

/// `quieto` aspetta anche ciò che un binario che non stacca i giri perderebbe o rifarebbe al riavvio, e che i cron aperti
/// e i figli del gruppo non mostrano: un turno in corso, la risposta di un turno ancora in coda, un invio a metà, un
/// avviso di avanzamento aperto. Prima il primo `install` dal binario in servizio riavviava a metà consegna (09/11, revisione).
#[test]
fn quiet_waits_for_turns_and_for_messages_half_delivered() {
    let home = std::env::temp_dir().join(format!("jc-riavvio-quieto-righe-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    let db = jarvis_channels::store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    let quieto = || Command::new(BIN).args(["quieto", "--aspetta", "1"]).env("JARVIS_CHANNELS_HOME", &home).output().unwrap().status.code();
    let exec = |sql: &str| {
        db.lock().unwrap().execute(sql, []).unwrap();
    };
    let turn = |status: &str| format!("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created) VALUES (7, 'k', 'f', '1', 'dm', 't', '{status}', 1)");
    let row = |origin: &str, status: &str| format!("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created, remote_id) VALUES ('f', '1', 'risposta', '{origin}', '{status}', 1, 1, 'h1')");
    let mut got = vec![];
    // la riproduzione di partenza: un turno pending, una riga turno:7 in coda e una in sending
    exec(&turn("pending"));
    exec(&row("turno:7", "pending"));
    exec(&row("invio:3", "sending"));
    got.push(quieto());
    // ognuna da sola
    exec("DELETE FROM turns");
    exec("DELETE FROM outbox");
    exec(&turn("pending"));
    got.push(quieto());
    exec("DELETE FROM turns");
    exec(&row("turno:7", "pending"));
    got.push(quieto());
    exec("DELETE FROM outbox");
    exec(&row("invio:3", "sending"));
    got.push(quieto());
    exec("DELETE FROM outbox");
    exec(&row("avanzamento", "avanzamento"));
    got.push(quieto());
    // tutto chiuso: turno finito, righe partite
    exec("DELETE FROM outbox");
    exec(&turn("done"));
    exec(&row("turno:7", "sent"));
    got.push(quieto());
    let _ = std::fs::remove_dir_all(&home);
    assert_eq!(got, [Some(1), Some(1), Some(1), Some(1), Some(1), Some(0)], "insieme, turno, risposta in coda, invio a metà, avanzamento aperto, tutto chiuso");
}

/// Il sorvegliante di un giro si lancia con il nome vero del binario: dietro il collegamento `openclaw` (che `install`
/// lascia accanto al binario) `main` lo scambierebbe per il vecchio comando e finirebbe in `compat::main`.
#[test]
fn the_supervisor_is_launched_by_the_real_binary_never_by_a_link_name() {
    let dir = std::env::temp_dir().join(format!("jc-riavvio-nome-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let link = dir.join("openclaw");
    std::os::unix::fs::symlink(BIN, &link).unwrap();
    let got = jarvis_channels::detach_run::self_exe_of(link);
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(got, std::fs::canonicalize(BIN).unwrap());
    assert_ne!(got.file_name().and_then(|n| n.to_str()), Some("openclaw"));
}

/// Il giro adottato di un job tolto mentre girava ha un tetto: senza, un comando appeso restava per sempre (e con lui la
/// riga aperta in `cron_runs` e la cartella). Alla scadenza il gruppo riceve SIGTERM, il giro si chiude con una nota.
#[tokio::test]
async fn the_round_of_a_removed_job_is_stopped_at_its_limit() {
    let dir = std::env::temp_dir().join(format!("jc-riavvio-tolto-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_SELF", BIN) };
    let db = jarvis_channels::store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let round = dir.join("giro");
    db.lock().unwrap().execute("INSERT INTO cron_runs (job, start, status, dir) VALUES ('tolto', 1, 'running', ?1)", [round.display().to_string()]).unwrap();
    let spec = jarvis_channels::detach_run::Spec {
        main: jarvis_channels::detach_run::Proc { program: "/bin/sh".into(), args: vec!["-c".into(), "echo $$ > \"$D/figlio\"; sleep 300".into()], env: vec![("D".into(), round.display().to_string())], cwd: None, secret_env: vec![], ..Default::default() },
        bridge: None,
        ..Default::default()
    };
    // il servizio di prima è morto: nessuno tiene il giro (niente Drop che lo fermi)
    std::mem::forget(jarvis_channels::detach_run::Run::start(&round, &spec, None).unwrap());
    let child: i32 = loop {
        if let Some(p) = std::fs::read_to_string(round.join("figlio")).ok().and_then(|p| p.trim().parse().ok()) {
            break p;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let closed = tokio::time::timeout(Duration::from_secs(8), jarvis_channels::cron::close_removed_job_run(&db, "tolto", &round, Duration::from_millis(500))).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let gone = unsafe { libc::kill(child, 0) } != 0;
    let (end, error): (Option<i64>, Option<String>) = db.lock().unwrap().query_row("SELECT end, error FROM cron_runs WHERE job = 'tolto'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    let noted: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = 'cron_scaduto'", [], |r| r.get(0)).unwrap();
    if !gone {
        unsafe { libc::kill(-child, libc::SIGKILL) };
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(closed.is_ok(), "il giro di un job tolto non può restare in attesa per sempre");
    assert!(gone, "alla scadenza il gruppo riceve SIGTERM");
    assert!(end.is_some() && error.as_deref().is_some_and(|e| e.contains("scadenza")), "il giro si chiude con la nota: {error:?}");
    assert_eq!(noted, 1, "e lascia la nota cron_scaduto");
}

/// Ctrl-C su `staccati --aspetta` toglie il segnale `.ferma`: lasciato lì fermava turni e cron nuovi fino a mezz'ora.
#[test]
fn an_interrupted_hold_lifts_its_signal() {
    let home = std::env::temp_dir().join(format!("jc-riavvio-ctrlc-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    let db = jarvis_channels::store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    // un passo dopo il turno ancora aperto: `staccati` aspetta
    db.lock().unwrap().execute("INSERT INTO turn_after (turn_id, stage, stopped, failed, ask_again, text, row_text) VALUES (1, 1, 0, 0, 1, '', 't')", []).unwrap();
    let mut child = Command::new(BIN).args(["staccati", "--aspetta", "60"]).env("JARVIS_CHANNELS_HOME", &home).spawn().unwrap();
    let signal = home.join("runs/.ferma");
    let end = Instant::now() + Duration::from_secs(10);
    while !signal.exists() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    let raised = signal.exists();
    unsafe { libc::kill(child.id() as i32, libc::SIGINT) };
    let end = Instant::now() + Duration::from_secs(5);
    let mut status = None;
    while status.is_none() && Instant::now() < end {
        status = child.try_wait().unwrap();
        std::thread::sleep(Duration::from_millis(50));
    }
    if status.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let lifted = !signal.exists();
    let _ = std::fs::remove_dir_all(&home);
    assert!(raised, "mentre aspetta il segnale c'è");
    assert!(status.is_some(), "Ctrl-C ferma `staccati`");
    assert!(lifted, "e il segnale si toglie");
}

/// Il taglio (`cutover.sh`) provato in una cartella sua: HOME temporanea, `launchctl` finto davanti nel PATH, collegamenti
/// per gli script in una cartella loro (`JC_BREW_BIN`). Mai il servizio vero né /opt/homebrew.
struct Cutover {
    root: PathBuf,
    /// Command standing in for `$BIN health` (the real one needs a live service).
    health: String,
}

impl Cutover {
    fn new(tag: &str) -> Cutover {
        let root = std::env::temp_dir().join(format!("jc-riavvio-taglio-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let script = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tools/cutover.sh")).unwrap();
        // senza questo il test scriverebbe in /opt/homebrew/bin: meglio non partire
        assert!(script.contains("JC_BREW_BIN"), "cutover.sh deve poter puntare i collegamenti altrove");
        for d in ["repo/tools", "repo/target/release", "fakebin", "brew", "home/Library/Application Support/jarvis-channels", "home/Library/LaunchAgents"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        std::fs::write(root.join("repo/tools/cutover.sh"), script).unwrap();
        for f in ["wall.mjs", "bridge.mjs", "quadra.mjs", "egress.mjs", "guest-policy.mjs", "broker.mjs", "run-client.mjs", "guest-paths.py"] {
            std::fs::copy(format!("{}/tools/{f}", env!("CARGO_MANIFEST_DIR")), root.join("repo/tools").join(f)).unwrap();
        }
        // the wall's test that `install` runs on the Mac before changing anything: a green stand-in here (the real one
        // needs sandbox-exec and minutes), `install_refuses_when_the_wall_test_is_red` writes a red one. node from the
        // PATH of whoever runs the tests, linked where the bare PATH of `run` finds it
        std::fs::write(root.join("repo/tools/wall.test.mjs"), "process.exit(0);\n").unwrap();
        let node = String::from_utf8(Command::new("/bin/sh").args(["-c", "command -v node"]).output().unwrap().stdout).unwrap();
        assert!(!node.trim().is_empty(), "the install tests need node on the PATH");
        std::os::unix::fs::symlink(node.trim(), root.join("fakebin/node")).unwrap();
        // un collegamento rigido (il binario dei test pesa 100 MB): `install` ne fa la sua copia, questo non si modifica
        let new = root.join("repo/target/release/jarvis-channels");
        std::fs::hard_link(BIN, &new).or_else(|_| std::fs::copy(BIN, &new).map(|_| ())).unwrap();
        std::fs::write(root.join("fakebin/launchctl"), "#!/bin/sh\necho \"$@\" >> \"$FAKE_LOG\"\n[ \"$1\" = list ] && printf '4242\\t0\\tcom.jarvis.channels\\n'\nexit 0\n").unwrap();
        std::fs::set_permissions(root.join("fakebin/launchctl"), std::fs::Permissions::from_mode(0o755)).unwrap();
        Cutover { root, health: "true".into() }
    }

    fn bin(&self) -> PathBuf {
        self.root.join("home/Library/Application Support/jarvis-channels/jarvis-channels")
    }

    fn run(&self, args: &[&str]) -> std::process::Output {
        Command::new("/bin/sh")
            .arg(self.root.join("repo/tools/cutover.sh"))
            .args(args)
            .env_clear()
            .env("HOME", self.root.join("home"))
            .env("PATH", format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", self.root.join("fakebin").display()))
            .env("JC_BREW_BIN", self.root.join("brew"))
            // these tests are about launchd: they pass on Linux too because the system is forced, not detected
            .env("JC_OS", "Darwin")
            // la firma vera (cutover.sh `sign`) userebbe il portachiavi di chi lancia i test: qui niente firma
            .env("JC_SIGN_ID", "none")
            .env("JC_NEW", self.root.join("repo/target/release/jarvis-channels"))
            .env("JC_HEALTH_CMD", self.health.as_str())
            .env("FAKE_LOG", self.root.join("launchctl.log"))
            .output()
            .unwrap()
    }

    fn launchctl(&self) -> String {
        std::fs::read_to_string(self.root.join("launchctl.log")).unwrap_or_default()
    }

    /// Un file eseguibile al posto del binario in servizio.
    fn put_bin(&self, body: &str) {
        self.put(&self.bin(), body);
    }

    /// Un file eseguibile accanto al binario (le copie del binario di prima lo sono).
    fn put(&self, path: &Path, body: &str) {
        std::fs::write(path, body).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// Le copie datate del binario di prima, ordinate dalla più vecchia.
    fn prima(&self) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(self.bin().parent().unwrap())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("jarvis-channels.prima-"))
            .collect();
        v.sort();
        v
    }
}

impl Drop for Cutover {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// Senza un binario in servizio (macchina nuova, `unpack`) non c'è niente da aspettare: `install` salta `quieto`. Con uno
/// di prima che non stacca i giri lo fa.
#[test]
fn install_on_a_machine_without_a_binary_skips_the_wait_for_a_quiet_moment() {
    let c = Cutover::new("senza-binario");
    let out = c.run(&["install"]);
    let said = String::from_utf8_lossy(&out.stdout).to_string();
    assert!(out.status.success(), "{said}{}", String::from_utf8_lossy(&out.stderr));
    assert!(!said.contains("momento quieto"), "senza binario in servizio non si aspetta niente: {said}");
    assert!(c.launchctl().contains("kickstart"), "il servizio riparte");
    // un binario di prima che non conosce `detach-run`: qui sì
    c.put_bin("#!/bin/sh\nexit 0\n");
    let out = c.run(&["install"]);
    let said = String::from_utf8_lossy(&out.stdout).to_string();
    assert!(out.status.success(), "{said}{}", String::from_utf8_lossy(&out.stderr));
    assert!(said.contains("momento quieto"), "un binario che non stacca i giri si aspetta: {said}");
}

/// 15/12: the wall's tools sat next to the binary, in the state folder, and claude behind the wall read that folder
/// (whatsapp.db, config.json, service.env). `install` puts them in `<state>/tools`, a folder with only the tools, and
/// leaves the copies an older install put next to the binary as they are (a return to an older binary uses them).
#[test]
fn install_puts_the_wall_tools_in_their_own_folder_and_leaves_the_old_copies() {
    let c = Cutover::new("strumenti");
    let svc = c.bin().parent().unwrap().to_path_buf();
    std::fs::write(svc.join("wall.mjs"), "// del binario di prima\n").unwrap();
    let out = c.run(&["install"]);
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let mut names: Vec<String> = std::fs::read_dir(svc.join("tools")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    assert_eq!(names, ["bridge.mjs", "broker.mjs", "egress.mjs", "guest-policy.mjs", "quadra.mjs", "run-client.mjs", "wall.mjs"], "only the tools");
    let repo_wall = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tools/wall.mjs")).unwrap();
    assert_eq!(std::fs::read_to_string(svc.join("tools/wall.mjs")).unwrap(), repo_wall);
    assert_eq!(std::fs::read_to_string(svc.join("wall.mjs")).unwrap(), "// del binario di prima\n", "the older binary's copy stays");
    assert!(!svc.join("bridge.mjs").exists(), "nothing new next to the binary");
}

/// 16/12: the config with the guests' folders was prepared two days before the install, and lacked four rules added in
/// between. `install` writes the `paths` of `guest-paths.json` into the config in service at that moment (a dated copy
/// of it stays), and a rule of the list that is not there stops it with nothing changed.
#[test]
fn install_writes_the_guest_paths_into_the_config_in_service_or_changes_nothing() {
    let c = Cutover::new("paths");
    let state = c.bin().parent().unwrap().to_path_buf();
    // the config in service, with a rule added after the list was written ("nuova") and its own format (no final newline)
    let config = "{\n  \"channels\": {\n    \"discord\": {}\n  },\n  \"rules\": {\n    \"groups\": [\n      {\n        \"channel\": \"discord\",\n        \"chat\": \"1\",\n        \"system\": \"gruppo uno\"\n      },\n      {\n        \"channel\": \"discord\",\n        \"chat\": \"nuova\"\n      },\n      {\n        \"channel\": \"discord\",\n        \"chat\": \"crm\",\n        \"mcp\": {\n          \"crm\": {\n            \"type\": \"http\",\n            \"url\": \"https://crm.example/mcp\",\n            \"oauth\": \"crm-collaudo\"\n          }\n        }\n      }\n    ]\n  }\n}";
    std::fs::write(state.join("config.json"), config).unwrap();
    std::fs::write(state.join("guest-paths.json"), r#"{"rules": [{"channel": "discord", "chat": "1", "paths": ["~/Projects/uno"]}, {"channel": "discord", "chat": "crm", "paths": ["~/Projects/crm"]}]}"#).unwrap();
    let out = c.run(&["install"]);
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let now: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(state.join("config.json")).unwrap()).unwrap();
    let groups = now["rules"]["groups"].as_array().unwrap();
    assert_eq!(groups[0]["paths"], serde_json::json!(["~/Projects/uno"]));
    assert_eq!(groups[0]["system"], "gruppo uno");
    assert_eq!(groups[1]["chat"], "nuova", "the rule added after the list stays");
    assert_eq!(now["channels"], serde_json::json!({"discord": {}}));
    // the CRM connector of its channel survives the install that writes the paths (16/12)
    assert_eq!(groups[2]["mcp"], serde_json::json!({"crm": {"type": "http", "url": "https://crm.example/mcp", "oauth": "crm-collaudo"}}), "the install dropped the group's MCP server");
    assert_eq!(groups[2]["paths"], serde_json::json!(["~/Projects/crm"]));
    let copies: Vec<_> = std::fs::read_dir(&state).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with("config.json.prima-paths-")).collect();
    assert_eq!(copies.len(), 1, "the config in service stays as a dated copy");
    assert_eq!(std::fs::read_to_string(copies[0].path()).unwrap(), config);
    // a second install changes nothing more and makes no new copy
    let out = c.run(&["install"]);
    assert!(out.status.success());
    assert_eq!(std::fs::read_dir(&state).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with("config.json.prima-paths-")).count(), 1);
    // a rule of the list missing from the config in service: nothing changes, neither the config nor the binary
    std::fs::write(state.join("guest-paths.json"), r#"{"rules": [{"channel": "discord", "chat": "sparita", "paths": ["~/Projects/x"]}]}"#).unwrap();
    let before = std::fs::read_to_string(state.join("config.json")).unwrap();
    c.put_bin("#!/bin/sh\necho detach-run\nexit 0\n");
    let bin_before = std::fs::read(c.bin()).unwrap();
    let out = c.run(&["install"]);
    let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert!(!out.status.success(), "{said}");
    assert!(said.contains("regola mancante") && said.contains("niente cambiato"), "{said}");
    assert_eq!(std::fs::read_to_string(state.join("config.json")).unwrap(), before);
    assert_eq!(std::fs::read(c.bin()).unwrap(), bin_before, "the binary in service stays");
    assert!(!state.join("config.json.paths").exists());
}

/// The wall's test is the gate of the install (16/12): CI runs on Linux and cannot run it, the install always runs on the
/// Mac. A red `tools/wall.test.mjs` stops `install` before anything changes: the binary in service, the config, the
/// tools of the wall and the dated copies stay as they were, and the service is not restarted.
#[test]
fn install_refuses_when_the_wall_test_is_red() {
    let c = Cutover::new("muro");
    let state = c.bin().parent().unwrap().to_path_buf();
    std::fs::write(state.join("config.json"), "{\"rules\": {\"groups\": []}}").unwrap();
    std::fs::write(state.join("guest-paths.json"), r#"{"rules": []}"#).unwrap();
    c.put_bin("#!/bin/sh\necho detach-run\nexit 0\n");
    std::fs::write(c.root.join("repo/tools/wall.test.mjs"), "console.log('una cura del muro tolta');\nprocess.exit(1);\n").unwrap();
    let listing = || {
        let mut v: Vec<String> = std::fs::read_dir(&state).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        v.sort();
        v
    };
    let (files_before, bin_before, config_before) = (listing(), std::fs::read(c.bin()).unwrap(), std::fs::read(state.join("config.json")).unwrap());
    let out = c.run(&["install"]);
    let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert!(!out.status.success(), "a red wall test let the install through: {said}");
    assert!(said.contains("test del muro rosso") && said.contains("niente cambiato") && said.contains("una cura del muro tolta"), "{said}");
    assert_eq!(std::fs::read(c.bin()).unwrap(), bin_before, "the binary in service stays");
    assert_eq!(std::fs::read(state.join("config.json")).unwrap(), config_before, "the config stays");
    assert_eq!(listing(), files_before, "no dated copy, no tools folder, nothing new in the state");
    assert!(!c.launchctl().contains("kickstart"), "no restart: {}", c.launchctl());
    // the same install with the test green goes through
    std::fs::write(c.root.join("repo/tools/wall.test.mjs"), "process.exit(0);\n").unwrap();
    let out = c.run(&["install"]);
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert_ne!(std::fs::read(c.bin()).unwrap(), bin_before, "the new binary is in service");
}

/// The «only paths» check of guest-paths.py: a result that changes a rule beyond `paths` (here an `apply` that also
/// rewrites a `system`, as a bug in it would) is refused, exit 1, and nothing is written. Without the check the file
/// would go into service with a group's instructions changed.
#[test]
fn guest_paths_refuses_a_result_that_changes_more_than_the_paths() {
    let dir = std::env::temp_dir().join(format!("jc-guest-paths-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let config = dir.join("config.json");
    std::fs::write(&config, r#"{"rules": {"groups": [{"channel": "discord", "chat": "1", "system": "gruppo uno"}, {"channel": "discord", "chat": "2"}]}}"#).unwrap();
    let spec = dir.join("guest-paths.json");
    std::fs::write(&spec, r#"{"rules": [{"channel": "discord", "chat": "1", "paths": ["~/Projects/uno"]}]}"#).unwrap();
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tools/guest-paths.py");
    let driver = "import importlib.util, sys\n\
        spec = importlib.util.spec_from_file_location('guest_paths', sys.argv[1])\n\
        m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n\
        honest, case = m.apply, sys.argv[2]\n\
        def tampered(config, spec):\n\
        \x20   out = honest(config, spec)\n\
        \x20   if case == 'system': out['rules']['groups'][1]['system'] = 'istruzioni cambiate'\n\
        \x20   if case == 'drop': out['rules']['groups'].pop()\n\
        \x20   if case == 'channels': out['channels'] = {}\n\
        \x20   return out\n\
        m.apply = tampered\n\
        sys.argv = ['guest-paths.py'] + sys.argv[3:]\n\
        m.main()\n";
    for (case, said) in [("system", "cambiata oltre alle paths"), ("drop", "è sparita"), ("channels", "cambia altro oltre alle paths"), ("none", "")] {
        let out_file = dir.join(format!("out-{case}.json"));
        let out = Command::new("python3").args(["-c", driver, script, case, config.to_str().unwrap(), spec.to_str().unwrap(), out_file.to_str().unwrap()]).output().unwrap();
        let err = String::from_utf8_lossy(&out.stderr);
        if case == "none" {
            assert!(out.status.success() && out_file.exists(), "the honest apply passes: {err}");
            continue;
        }
        assert_eq!(out.status.code(), Some(1), "{case}: {err}");
        assert!(err.contains(said), "{case}: {err}");
        assert!(!out_file.exists() && !dir.join(format!("out-{case}.json.tmp")).exists(), "{case}: nothing written");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// `install` esce 1 se dopo il riavvio il servizio non risulta in salute.
#[test]
fn install_refuses_a_service_that_is_not_healthy_after_the_restart() {
    let mut c = Cutover::new("unhealthy");
    c.health = "false".into();
    let out = c.run(&["install"]);
    let _ = std::fs::remove_dir_all(&c.root);
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("non risulta in salute"));
}

/// Le copie `.prima-<data>` del binario in servizio sono al più tre, e non se ne fa una uguale all'ultima: `install`
/// lasciava una copia da 12 MB a ogni giro.
#[test]
fn the_dated_copies_of_the_previous_binary_stay_three_and_never_repeat() {
    let old = |n: u32| format!("#!/bin/sh\n# detach-run {n}\nexit 0\n");
    let c = Cutover::new("copie");
    for n in 1..=5 {
        c.put(&c.bin().with_file_name(format!("jarvis-channels.prima-20200101-00000{n}")), &old(n));
    }
    // un nome fatto a mano non è una copia del taglio: non si tocca
    c.put(&c.bin().with_file_name("jarvis-channels.prima-voce"), &old(99));
    c.put_bin(&old(6));
    let out = c.run(&["install"]);
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let dated: Vec<String> = c.prima().into_iter().filter(|n| n != "jarvis-channels.prima-voce").collect();
    assert_eq!(dated.len(), 3, "{dated:?}");
    assert!(dated[0].ends_with("20200101-000005") || dated[0].ends_with("20200101-000004"), "restano le più recenti: {dated:?}");
    assert!(c.prima().contains(&"jarvis-channels.prima-voce".to_string()), "la copia fatta a mano resta");

    // il binario in servizio uguale all'ultima copia: nessuna copia nuova
    let c = Cutover::new("copie-uguali");
    for n in 1..=3 {
        c.put(&c.bin().with_file_name(format!("jarvis-channels.prima-20200101-00000{n}")), &old(n));
    }
    c.put_bin(&old(3));
    let before = c.prima();
    let out = c.run(&["install"]);
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert_eq!(c.prima(), before, "uguale all'ultima copia: niente di nuovo");

    // `indietro` passa dalla stessa regola
    let c = Cutover::new("copie-indietro");
    for n in 1..=3 {
        c.put(&c.bin().with_file_name(format!("jarvis-channels.prima-20200101-00000{n}")), &old(n));
    }
    c.put_bin("#!/bin/sh\n# detach-run corrente\nexit 0\n");
    let back = c.bin().with_file_name("jarvis-channels.prima-20200101-000001");
    let out = c.run(&["indietro", back.to_str().unwrap()]);
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert_eq!(c.prima().len(), 3, "{:?}", c.prima());
}

/// Il ritorno a OpenClaw con qualcosa ancora in volo non cambia niente: niente `bootout`, il plist resta, e lo dice.
#[test]
fn the_rollback_stops_with_a_message_when_something_is_still_in_flight() {
    let c = Cutover::new("rollback");
    c.put_bin("#!/bin/sh\n[ \"$1\" = staccati ] && { echo 'in volo: giro x'; exit 1; }\nexit 0\n");
    let plist = c.root.join("home/Library/LaunchAgents/com.jarvis.channels.plist");
    std::fs::write(&plist, "<plist/>").unwrap();
    let out = c.run(&["rollback"]);
    let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert_eq!(out.status.code(), Some(1), "{said}");
    assert!(!c.launchctl().contains("bootout"), "il servizio non si ferma: {}", c.launchctl());
    assert!(plist.exists(), "il plist resta");
    assert!(said.contains("ancora in volo"), "e dice perché: {said}");
}
