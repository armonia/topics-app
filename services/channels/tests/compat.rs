//! Port di tools/test_compat.py per il sostituto Rust (src/compat.rs): i comandi che script, cron e hub
//! usano davvero finiscono nella coda e nei job giusti. Si provano message send --media, il giro
//! cron add/edit/rm su jobs.json, la forma di channels status e l'uscita 1 dei comandi senza equivalente.
//! agent/gateway si provano contro un Topics finto: nessun turno parte davvero.

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU64, Ordering};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

static N: AtomicU64 = AtomicU64::new(0);

fn home(tag: &str) -> PathBuf {
    let h = std::env::temp_dir().join(format!("compat-{tag}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&h).unwrap();
    // one machine runs everything: the tests below are about the command line, not about hosts
    std::fs::write(h.join("host-role"), "tutti").unwrap();
    std::fs::write(h.join("config.json"), json!({"turno": {"cmd": ["true"], "maxSeconds": 5},
        "channels": {"discord": {"default": {"token": "-"}, "visione": {"token": "-"}}, "whatsapp": {"store": "-"}},
        "regole": {"proprietari": ["whatsapp:+39333"]}})
        .to_string())
        .unwrap();
    std::fs::write(h.join("jobs.json"), json!([{"id": "aaaa-1", "name": "Brief", "paused": false,
        "schedule": {"kind": "every", "minutes": 30}, "run": {"kind": "command", "argv": [BIN, "echo", "ciao"]}, "deliver": Value::Null}]).to_string())
        .unwrap();
    h
}

fn run(home: &Path, args: &[&str]) -> Output {
    Command::new(BIN).args(args).env("JARVIS_CHANNELS_HOME", home).env("JC_ALLOW_UNCONFINED_GUESTS", "1").env("TZ", "Europe/Rome").output().unwrap() // tz-fixed: test, le date dei test sono a Roma
}

fn out(o: &Output) -> String {
    assert!(o.status.success(), "uscito {}: {}", o.status, String::from_utf8_lossy(&o.stderr));
    String::from_utf8_lossy(&o.stdout).to_string()
}

fn jobs(home: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(home.join("jobs.json")).unwrap()).unwrap()
}

#[test]
fn message_send_media_queues_the_file_with_its_caption() {
    let h = home("media");
    let photo_msg = h.join("foto.png");
    std::fs::write(&photo_msg, b"png").unwrap();
    let o = run(&h, &["message", "send", "--channel", "discord", "--target", "channel:42", "--media", photo_msg.to_str().unwrap(), "-m", "ecco"]);
    assert!(o.status.success(), "message send: {}", String::from_utf8_lossy(&o.stderr));
    let c = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap();
    let (text, media): (String, String) = c.query_row("SELECT text, media FROM outbox ORDER BY id DESC LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    // manda rende il percorso assoluto: il confronto usa la stessa canonicalizzazione
    assert_eq!((text.as_str(), media.as_str()), ("ecco", std::fs::canonicalize(&photo_msg).unwrap().to_str().unwrap()));
}

#[test]
fn message_send_file_is_an_alias_of_media() {
    let h = home("file");
    let f = h.join("foto.png");
    std::fs::write(&f, b"png").unwrap();
    let o = run(&h, &["message", "send", "--channel", "discord", "--target", "channel:42", "--file", f.to_str().unwrap(), "-m", "Proposta A"]);
    assert!(o.status.success(), "message send: {}", String::from_utf8_lossy(&o.stderr));
    let c = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap();
    let media: String = c.query_row("SELECT media FROM outbox ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap();
    assert_eq!(media, std::fs::canonicalize(&f).unwrap().to_str().unwrap());
}

#[test]
fn message_send_refuses_unknown_options_and_bad_files() {
    let h = home("unknown");
    let base = ["message", "send", "--channel", "discord", "--target", "channel:42", "-m", "x"];
    let with = |extra: &[&str]| run(&h, &[&base[..], extra].concat());
    assert_eq!(with(&["--allegato", "/tmp/a.png"]).status.code(), Some(2));
    assert_eq!(with(&["--file", "/non/esiste.png"]).status.code(), Some(2));
    assert_eq!(with(&["--file", "relativo.png"]).status.code(), Some(2));
    // niente è stato accodato
    if let Ok(c) = rusqlite::Connection::open(h.join("channels.sqlite")) {
        let n: i64 = c.query_row("SELECT count(*) FROM outbox", [], |r| r.get(0)).unwrap_or(0);
        assert_eq!(n, 0);
    }
}

#[test]
fn cron_add_edit_rm_on_jobs_json() {
    let h = home("cron");
    let r = out(&run(&h, &["cron", "add", "Promemoria dentista", "--at", "2026-12-01T09:00", "--message", "ricorda il dentista", "--announce", "--channel", "whatsapp", "--to", "+39333"]));
    let new_id = serde_json::from_str::<Value>(&r).unwrap()["id"].as_str().unwrap().to_string();
    assert_eq!(jobs(&h).as_array().unwrap().len(), 2, "add scrive in jobs.json");

    let o = run(&h, &["cron", "edit", &new_id[..8], "--at", "2026-12-02T10:00"]);
    assert!(o.status.success(), "cron edit: {}", String::from_utf8_lossy(&o.stderr));
    let list_json = serde_json::from_str::<Value>(&out(&run(&h, &["cron", "list", "--json"]))).unwrap()["jobs"].clone();
    let j = list_json.as_array().unwrap().iter().find(|j| j["id"] == new_id).unwrap();
    // dicembre a Roma è +01:00; il giro è un turno d'agente che annuncia su WhatsApp
    assert_eq!(j["schedule"], json!({"kind": "at", "at": "2026-12-02T10:00:00+01:00"}), "edit sposta la data");
    assert_eq!(j["payload"]["kind"], json!("agentTurn"));
    assert_eq!(j["delivery"]["to"], json!("+39333"));
    assert!(j["state"].get("nextRunAtMs").is_some(), "prossimo giro calcolato");
    assert_eq!(list_json.as_array().unwrap().len(), 2);
    let g = serde_json::from_str::<Value>(&out(&run(&h, &["cron", "get", &new_id]))).unwrap();
    assert_eq!(g["id"], json!(new_id), "get ritrova il job");

    let o = run(&h, &["cron", "rm", &new_id]);
    assert!(o.status.success(), "cron rm: {}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(jobs(&h).as_array().unwrap().iter().map(|j| j["id"].as_str().unwrap().to_string()).collect::<Vec<_>>(), ["aaaa-1"], "rm toglie da jobs.json");
    let list_json = serde_json::from_str::<Value>(&out(&run(&h, &["cron", "list", "--all", "--json"]))).unwrap()["jobs"].clone();
    assert_eq!(list_json.as_array().unwrap().iter().map(|j| j["id"].as_str().unwrap().to_string()).collect::<Vec<_>>(), ["aaaa-1"]);
}

#[test]
fn cron_add_writes_command_env_and_refuses_ignored_options() {
    let h = home("opzioni");
    let base = ["cron", "add", "--name", "e", "--at", "2026-12-01T09:00", "--command-argv", "[\"/bin/true\"]"];
    let mut a: Vec<&str> = base.to_vec();
    a.extend(["--command-env", "{\"FOO\":\"bar\"}"]);
    let id = serde_json::from_str::<Value>(&out(&run(&h, &a))).unwrap()["id"].as_str().unwrap().to_string();
    let env = jobs(&h).as_array().unwrap().iter().find(|j| j["id"] == id.as_str()).unwrap()["run"]["env"].clone();
    assert_eq!(env, json!({"FOO": "bar"}), "add scrive l'ambiente");
    out(&run(&h, &["cron", "edit", &id, "--command-env", "{\"BAR\":\"baz\"}"]));
    let env = jobs(&h).as_array().unwrap().iter().find(|j| j["id"] == id.as_str()).unwrap()["run"]["env"].clone();
    assert_eq!(env, json!({"BAR": "baz"}), "edit scrive l'ambiente");
    assert_eq!(run(&h, &["cron", "edit", &id, "--command-env", "non json"]).status.code(), Some(1), "edit rifiuta un ambiente illeggibile");
    let env = jobs(&h).as_array().unwrap().iter().find(|j| j["id"] == id.as_str()).unwrap()["run"]["env"].clone();
    assert_eq!(env, json!({"BAR": "baz"}), "il rifiuto non tocca l'ambiente");
    for (k, v) in [("--session", "x"), ("--sort", "name"), ("--command-env", "non json")] {
        let mut a: Vec<&str> = base.to_vec();
        a.extend([k, v]);
        assert_eq!(run(&h, &a).status.code(), Some(2), "{k} va scritto o rifiutato");
    }
    assert_eq!(jobs(&h).as_array().unwrap().len(), 2, "solo il job iniziale e il valido: i rifiutati non nascono");
}

/// Every option `cron add` accepts either lands in the job or is refused with exit 2 (card ca2b762b).
#[test]
fn cron_add_every_accepted_option_arrives_or_is_refused() {
    let cmd = ["--command-argv", "[\"/bin/true\"]"];
    let agent = ["--message", "ciao"];
    // (extra args, base args, where the value must show up in the job; None = must be refused with exit 2)
    let cases: Vec<(Vec<&str>, Vec<&str>, Option<(&str, Value)>)> = vec![
        (vec!["--tz", "UTC", "--cron", "0 9 * * *"], vec![], Some(("/schedule/tz", json!("UTC")))),
        (vec!["--agent", "zeno"], agent.to_vec(), Some(("/run/agent", json!("zeno")))),
        (vec!["--model", "sonnet"], agent.to_vec(), Some(("/run/model", json!("sonnet")))),
        (vec!["--command-cwd", "/tmp"], cmd.to_vec(), Some(("/run/cwd", json!("/tmp")))),
        (vec!["--command-env", "{\"A\":\"b\"}"], cmd.to_vec(), Some(("/run/env/A", json!("b")))),
        (vec!["--timeout-seconds", "99"], cmd.to_vec(), Some(("/run/timeoutSeconds", json!(99)))),
        (vec!["--host", "mac", "--host-reason", "repo locale"], cmd.to_vec(), Some(("/host_reason", json!("repo locale")))),
        (vec!["--command", "echo x"], vec![], Some(("/run/argv/2", json!("echo x")))),
        (vec!["--remind", "ciao"], vec![], Some(("/run/kind", json!("command")))),
        (vec!["--channel", "whatsapp", "--to", "+39333"], agent.to_vec(), Some(("/deliver/channel", json!("whatsapp")))),
        (vec!["--session", "x"], cmd.to_vec(), None),
        (vec!["--sort", "name"], cmd.to_vec(), None),
        (vec!["--limit", "5"], cmd.to_vec(), None),
        (vec!["--id", "zzz"], cmd.to_vec(), None),
    ];
    for (extra, base, want) in cases {
        let h = home("tabella");
        let mut a = vec!["cron", "add", "--name", "t"];
        if !extra.contains(&"--cron") { a.extend(["--at", "2026-12-01T09:00"]); }
        a.extend(base.iter().copied());
        a.extend(extra.iter().copied());
        let o = run(&h, &a);
        match want {
            Some((ptr, v)) => {
                let o = out(&o);
                let j = serde_json::from_str::<Value>(&o).unwrap();
                let id = j["id"].as_str().unwrap().to_string();
                let all = jobs(&h);
                let job = all.as_array().unwrap().iter().find(|j| j["id"] == id.as_str()).unwrap();
                assert_eq!(job.pointer(ptr), Some(&v), "{extra:?} deve arrivare nel job a {ptr}");
            }
            None => {
                assert_eq!(o.status.code(), Some(2), "{extra:?} va scritto o rifiutato");
                assert_eq!(jobs(&h).as_array().unwrap().len(), 1, "{extra:?}: un rifiutato non nasce");
            }
        }
    }
}

#[test]
fn cron_add_and_edit_keep_the_timeout_of_a_command_job() {
    let h = home("tetto");
    let r = out(&run(&h, &["cron", "add", "--name", "Prova lunga", "--at", "2026-12-01T09:00", "--command-argv", "[\"/bin/true\"]", "--timeout-seconds", "12000"]));
    let id = serde_json::from_str::<Value>(&r).unwrap()["id"].as_str().unwrap().to_string();
    let limit = |h: &Path| jobs(h).as_array().unwrap().iter().find(|j| j["id"] == id.as_str()).unwrap()["run"]["timeoutSeconds"].clone();
    assert_eq!(limit(&h), json!(12000), "add scrive il tetto");
    out(&run(&h, &["cron", "edit", &id, "--timeout-seconds", "7200"]));
    assert_eq!(limit(&h), json!(7200), "edit lo cambia");
    let bad = run(&h, &["cron", "add", "--name", "x", "--at", "2026-12-01T09:00", "--command-argv", "[\"/bin/true\"]", "--timeout-seconds", "un'ora"]);
    assert_eq!(bad.status.code(), Some(2), "un tetto illeggibile non diventa un'ora in silenzio");
    let agent = run(&h, &["cron", "add", "--name", "x", "--at", "2026-12-01T09:00", "--message", "y", "--timeout-seconds", "60"]);
    assert_eq!(agent.status.code(), Some(2), "un turno d'agente non ha un tetto suo");
    assert_eq!(jobs(&h).as_array().unwrap().len(), 2, "i due rifiutati non nascono");
}

/// On 1 January `cron edit <id> --command '<text>'` exited 0 twice and `run.argv` stayed what it was.
/// @covers CRONCLI-01
#[test]
fn cron_edit_writes_the_command_or_refuses() {
    let h = home("edit-command");
    let add = |args: &[&str]| {
        let a = [&["cron", "add", "--name", "t", "--cron", "0 9 * * *"][..], args].concat();
        serde_json::from_str::<Value>(&out(&run(&h, &a))).unwrap()["id"].as_str().unwrap().to_string()
    };
    let (cmd, agent) = (add(&["--command", "echo prima"]), add(&["--message", "ciao"]));
    let job = |id: &str| jobs(&h).as_array().unwrap().iter().find(|j| j["id"] == id).unwrap().clone();

    out(&run(&h, &["cron", "edit", &cmd, "--command", "echo dopo"]));
    assert_eq!(job(&cmd)["run"]["argv"], json!(["/bin/sh", "-lc", "echo dopo"]));
    out(&run(&h, &["cron", "edit", &cmd, "--command-argv", "[\"/bin/echo\",\"x\"]", "--command-cwd", "/tmp"]));
    assert_eq!(job(&cmd)["run"]["argv"], json!(["/bin/echo", "x"]));
    assert_eq!(job(&cmd)["run"]["cwd"], "/tmp");

    let before = jobs(&h);
    let refused: [(&str, &[&str]); 12] = [
        (&cmd, &["--command", " "]),
        (&cmd, &["--command-argv", "non json"]),
        (&cmd, &["--command-argv", "[]"]),
        (&cmd, &["--message", "x"]),
        (&cmd, &["--model", "sonnet"]),
        (&cmd, &["--name", "nuovo", "--command-input", "x"]),
        (&cmd, &["--channel", "whatsapp", "--to", "+39333"]),
        (&cmd, &["--host", "mac"]),
        (&agent, &["--command", "echo x"]),
        (&agent, &["--command-argv", "[\"/bin/echo\"]"]),
        (&agent, &["--command-cwd", "/tmp"]),
        (&agent, &["--agent", "zeno"]),
    ];
    for (id, extra) in refused {
        let o = run(&h, &[&["cron", "edit", id][..], extra].concat());
        assert!(!o.status.success() && !o.stderr.is_empty(), "{extra:?} must be written or refused out loud");
        assert_eq!(jobs(&h), before, "{extra:?}: a refused edit changes nothing");
    }
    let o = run(&h, &["cron", "add", "--name", "t", "--at", "2026-12-01T09:00", "--command-argv", "non json"]);
    assert_eq!(o.status.code(), Some(2), "add makes the same check");
    assert_eq!(jobs(&h), before);
}

#[test]
fn channels_status_per_account() {
    let h = home("channels");
    let st = serde_json::from_str::<Value>(&out(&run(&h, &["channels", "status", "--json"]))).unwrap()["channelAccounts"].clone();
    let mut ids: Vec<_> = st["discord"].as_array().unwrap().iter().map(|a| a["accountId"].as_str().unwrap().to_string()).collect();
    ids.sort();
    assert_eq!(ids, ["default", "visione"]);
    // senza dispositivo collegato WhatsApp non è mai connesso, su qualunque macchina
    assert_eq!(st["whatsapp"][0]["connected"], json!(false));
}

#[test]
fn a_command_without_equivalent_exits_1_and_says_so() {
    // col nome nostro un comando ignoto non arriva alla compat (uso, exit 2): qui si provano i sottocomandi ignoti
    let h = home("ignoto");
    for args in [&["channels", "elenca"][..], &["cron", "frob"]].iter() {
        let o = run(&h, args);
        assert_eq!(o.status.code(), Some(1), "{args:?}");
        assert!(String::from_utf8_lossy(&o.stderr).contains("spento"), "{args:?}");
    }
}

/// Chiamato col vecchio nome `openclaw` parla la sua lingua: solo unix, per il symlink.
#[cfg(unix)]
#[test]
fn openclaw_symlink() {
    let h = home("link");
    let link = h.join("openclaw");
    std::os::unix::fs::symlink(BIN, &link).unwrap();
    let o = Command::new(&link).args(["channels", "status"]).env("JARVIS_CHANNELS_HOME", &h).output().unwrap();
    assert!(o.status.success(), "openclaw channels status: {}", String::from_utf8_lossy(&o.stderr));
    assert!(String::from_utf8_lossy(&o.stdout).contains("channelAccounts"));
    let o = Command::new(&link).args(["plugins", "list"]).env("JARVIS_CHANNELS_HOME", &h).output().unwrap();
    assert_eq!(o.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&o.stderr).contains("spento"));
}

#[test]
fn cron_run_json_answers_like_openclaw() {
    let h = home("run");
    let v: Value = serde_json::from_str(&out(&run(&h, &["cron", "run", "aaaa-1", "--json"]))).unwrap();
    assert_eq!((v["ok"].as_bool(), v["enqueued"].as_bool()), (Some(true), Some(true)), "{v}");
    let missing = run(&h, &["cron", "run", "non-esiste", "--json"]);
    assert_eq!(missing.status.code(), Some(1), "un job che non c'è non risulta partito");
}

/// `cron list` shows the first 8 characters of the id, so `cron runs` must take them too. On 14/12 `runs 6bd671c6`
/// answered `{"entries":[]}` for a job that had run, and an empty list read as "never started".
#[test]
fn cron_runs_resolves_the_short_id_that_list_shows() {
    let h = home("runs-prefisso");
    let job = |id: &str, name: &str| json!({"id": id, "name": name, "paused": false, "schedule": {"kind": "every", "minutes": 30}, "run": {"kind": "command", "argv": ["/bin/true"]}, "deliver": Value::Null});
    let full = "6bd671c6-a7e9-498c-be37-a6315d591eb9";
    std::fs::write(h.join("jobs.json"), json!([job(full, "Riflessione"), job("abcd0001-x", "Uno"), job("abcd0002-y", "Due")]).to_string()).unwrap();
    drop(jarvis_channels::store::open(h.join("channels.sqlite").to_str().unwrap()).unwrap());
    let c = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap();
    // a removed job keeps its history in the registry: its short id must still reach it
    for job in [full, "dead0000-gone"] {
        c.execute("INSERT INTO cron_runs (job, start, end, status) VALUES (?1, 1000, 2000, 'ok')", [job]).unwrap();
    }
    drop(c);

    let short = &full[..8];
    let v: Value = serde_json::from_str(&out(&run(&h, &["cron", "runs", short]))).unwrap();
    let entries = v["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1, "il prefisso trova le corse del job: {v}");
    assert_eq!(entries[0]["jobId"], full, "la corsa porta l'id intero: {v}");
    let v: Value = serde_json::from_str(&out(&run(&h, &["cron", "runs", "dead0000"]))).unwrap();
    assert_eq!(v["entries"].as_array().map(Vec::len), Some(1), "un job tolto si legge ancora dal registro: {v}");

    let missing = run(&h, &["cron", "runs", "ffff0000"]);
    assert_eq!(missing.status.code(), Some(1), "un prefisso che non c'è è un errore, non una lista vuota");
    assert!(String::from_utf8_lossy(&missing.stderr).contains("id non trovato: ffff0000"), "{}", String::from_utf8_lossy(&missing.stderr));

    let twice = run(&h, &["cron", "runs", "abcd"]);
    let err = String::from_utf8_lossy(&twice.stderr);
    assert_eq!(twice.status.code(), Some(1), "un prefisso ambiguo non sceglie");
    assert!(err.contains("abcd0001-x") && err.contains("abcd0002-y"), "l'errore elenca i candidati: {err}");

    // `run` went with the first prefix match: an ambiguous one must start nothing
    let started = run(&h, &["cron", "run", "abcd", "--json"]);
    assert_eq!(started.status.code(), Some(1), "run su un prefisso ambiguo non parte: {}", String::from_utf8_lossy(&started.stdout));
}

/// Un jobs.json rovinato non ferma il servizio: vale l'ultima copia buona.
#[test]
fn a_broken_jobs_file_falls_back_to_the_last_good_one() {
    let h = home("rotto");
    assert!(out(&run(&h, &["cron-list"])).contains("aaaa-1"));
    std::fs::write(h.join("jobs.json"), "[{\"id\": \"mezzo").unwrap();
    assert!(out(&run(&h, &["cron-list"])).contains("aaaa-1"));
}

// ---------- `agent --session-key`: la nota da script è un turno della chat nominata (T1) ----------

use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

/// Un Topics finto: registra le richieste (riga, corpo) e risponde a /api/chat con uno stream che finisce subito.
fn fake_topics() -> (u16, Arc<Mutex<Vec<(String, String)>>>) {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let s = Arc::clone(&seen);
    std::thread::spawn(move || {
        for conn in l.incoming() {
            let Ok(mut c) = conn else { continue };
            let mut req = Vec::new();
            let mut buf = [0u8; 8192];
            loop {
                let n = c.read(&mut buf).unwrap_or(0);
                req.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&req).to_string();
                let want = text.to_lowercase().lines().find_map(|l| l.strip_prefix("content-length: ").and_then(|v| v.trim().parse::<usize>().ok())).unwrap_or(0);
                if n == 0 || text.split_once("\r\n\r\n").is_some_and(|(_, b)| b.len() >= want) {
                    break;
                }
            }
            let text = String::from_utf8_lossy(&req).to_string();
            let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
            let line = head.lines().next().unwrap_or("").to_string();
            s.lock().unwrap().push((line.clone(), body.to_string()));
            let reply = if line.starts_with("POST /api/chat") {
                let b = "data: {\"choices\":[{\"delta\":{\"content\":\"nota fatta\"}}]}\n\ndata: [DONE]\n\n";
                format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len())
            } else {
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}".to_string()
            };
            let _ = c.write_all(reply.as_bytes());
        }
    });
    (port, seen)
}

fn topics_home(tag: &str, port: u16, chats: &[(&str, &str)]) -> PathBuf {
    let h = home(tag);
    let ws = h.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::write(h.join("engine.json"), json!({"agents": {"main": {"workspace": ws.display().to_string()}}, "topics": format!("http://127.0.0.1:{port}")}).to_string()).unwrap();
    let state: serde_json::Map<String, Value> = chats.iter().map(|(k, sk)| (k.to_string(), json!({"id": format!("T-{sk}"), "sessionKey": sk, "prompt": "", "name": ""}))).collect();
    std::fs::write(h.join("topics.json"), Value::Object(state).to_string()).unwrap();
    // crea le tabelle: il servizio vero le ha già
    drop(jarvis_channels::store::open(h.join("channels.sqlite").to_str().unwrap()).unwrap());
    h
}

/// (chiave, canale, chat, thread, tipo, Meta come JSON): in ordine di arrivo.
fn seed_turns(h: &Path, rows: &[(&str, &str, &str, Option<&str>, &str, Value)]) {
    let c = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap();
    for (key, channel, chat, thread, chat_type, meta) in rows {
        c.execute("INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, ?2, ?3, ?4, ?5, 'x', 'done', 1, ?6)", (key, channel, chat, thread, chat_type, meta.to_string())).unwrap();
    }
}

fn guest() -> Value {
    json!({"agent": "main", "owner": false, "walled": false, "explicit_send_only": false, "sender_id": "u1", "sender_name": "Ospite"})
}

/// La chat di Topics a cui è andato il turno: la `sessionKey` della POST /api/chat.
fn posted_to(seen: &Arc<Mutex<Vec<(String, String)>>>) -> Vec<String> {
    seen.lock().unwrap().iter().filter(|(l, _)| l.starts_with("POST /api/chat")).map(|(_, b)| serde_json::from_str::<Value>(b).unwrap()["sessionKey"].as_str().unwrap().to_string()).collect()
}

fn outbox_rows(h: &Path) -> Vec<(String, String, Option<String>)> {
    let c = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap();
    let mut q = c.prepare("SELECT channel, chat, thread FROM outbox ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
}

/// Il DM di WhatsApp com'è nei dati veri: la chat è l'id anonimo, il numero sta solo nel mittente del Meta.
const OWNER_LID: &str = "111222@lid";
const OWNER_PN_JID: &str = "39333@s.whatsapp.net";

#[test]
fn a_script_note_for_a_group_runs_in_the_group_chat_not_the_private_one() {
    let (port, seen) = fake_topics();
    let h = topics_home("t1-gruppo", port, &[("proprietario:privato", "sk-owner"), ("discord:111:", "sk-gruppo"), ("jarvis:discord:111:", "sk-jarvis"), ("cron:j1", "sk-cron")]);
    seed_turns(&h, &[
        ("discord:111:", "discord", "111", None, "group", guest()),
        // dopo il turno vero arrivano un cron e un lavoro per il gruppo, sulla stessa chat: non sono la conversazione
        ("cron:j1", "discord", "111", None, "group", guest()),
        ("jarvis:discord:111:", "discord", "111", None, "group", json!({"agent": "main", "owner": true, "sender_id": "x"})),
    ]);
    let o = run(&h, &["agent", "--session-key", "agent:main:discord:channel:111", "-m", "ricorda"]);
    assert_eq!(out(&o).trim(), "nota fatta");
    assert_eq!(posted_to(&seen), ["sk-gruppo"], "la nota va nella chat del gruppo, non in quella del proprietario né in quelle dei lavori");
}

/// @covers CHANNELS-CLI-01
#[test]
fn an_empty_message_is_refused_before_any_turn_starts() {
    let (port, seen) = fake_topics();
    let h = topics_home("vuoto", port, &[("proprietario:privato", "sk-owner")]);
    let blank = h.join("blank.txt");
    std::fs::write(&blank, " \n\t\n").unwrap();
    let missing = h.join("missing.txt");
    for args in [
        &["agent"][..],
        &["agent", "-m", ""],
        &["agent", "--message", "  \n\t "],
        &["agent", "--message-file", blank.to_str().unwrap()],
        &["agent", "--message-file", missing.to_str().unwrap()],
        &["gateway", "call", "agent"],
        &["gateway", "call", "agent", "--params", "{\"message\": \"   \"}"],
    ] {
        let o = run(&h, args);
        assert_eq!(o.status.code(), Some(2), "{args:?}");
        assert!(String::from_utf8_lossy(&o.stderr).contains("testo vuoto"), "{args:?}");
    }
    assert!(posted_to(&seen).is_empty(), "nessun turno deve partire");
}

/// @covers CHANNELS-CLI-01
#[test]
fn agent_help_prints_usage_and_starts_no_turn() {
    let (port, seen) = fake_topics();
    let h = topics_home("aiuto", port, &[("proprietario:privato", "sk-owner")]);
    for args in [
        &["agent", "--help"][..],
        &["agent", "-h"],
        &["agent", "-m", "ciao", "--help"],
        &["gateway", "call", "agent", "--help"],
        &["gateway", "call", "agent", "-h"],
    ] {
        assert!(out(&run(&h, args)).starts_with("uso: "), "{args:?}");
    }
    assert!(posted_to(&seen).is_empty(), "nessun turno deve partire");
}

/// @covers CHANNELS-CLI-01
#[test]
fn a_real_message_still_starts_its_turn() {
    let (port, seen) = fake_topics();
    let h = topics_home("pieno", port, &[("cli:main", "sk-cli")]);
    assert_eq!(out(&run(&h, &["agent", "-m", "ricorda"])).trim(), "nota fatta");
    out(&run(&h, &["gateway", "call", "agent", "--params", "{\"message\": \"usa --help\"}"]));
    assert_eq!(posted_to(&seen), ["sk-cli", "sk-cli"]);
}

#[test]
fn an_owner_private_chat_still_goes_to_the_single_owner_conversation() {
    let (port, seen) = fake_topics();
    let wa = format!("whatsapp:{OWNER_LID}:");
    let h = topics_home("t1-proprietario", port, &[("proprietario:privato", "sk-owner"), (&wa, "sk-wa")]);
    seed_turns(&h, &[
        (&wa, "whatsapp", OWNER_LID, None, "dm", json!({"agent": "main", "owner": true, "sender_id": OWNER_PN_JID})),
        // un altro numero scrive in privato: non è il proprietario e non deve essere trovato dal suo numero
        ("whatsapp:999@lid:", "whatsapp", "999@lid", None, "dm", json!({"agent": "main", "owner": false, "sender_id": "39777@s.whatsapp.net"})),
    ]);
    // la chiave di sessione porta il numero, la chat salvata è @lid
    let o = run(&h, &["agent", "--session-key", "agent:main:whatsapp:direct:+39333", "-m", "ricorda"]);
    assert_eq!(out(&o).trim(), "nota fatta", "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(posted_to(&seen), ["sk-owner"]);
}

#[test]
fn an_old_style_owner_row_is_found_by_its_italian_sender_field_too() {
    let (port, seen) = fake_topics();
    let wa = format!("whatsapp:{OWNER_LID}:");
    let h = topics_home("t1-proprietario-vecchio", port, &[("proprietario:privato", "sk-owner")]);
    seed_turns(&h, &[(&wa, "whatsapp", OWNER_LID, None, "dm", json!({"agente": "main", "proprietario": true, "mittente": OWNER_PN_JID}))]);
    let o = run(&h, &["agent", "--session-key", "agent:main:whatsapp:direct:+39333", "-m", "ricorda"]);
    assert_eq!(out(&o).trim(), "nota fatta", "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(posted_to(&seen), ["sk-owner"]);
}

#[test]
fn a_hand_picked_recipient_is_found_by_number_and_without_turns_keeps_the_old_owner_run() {
    let (port, seen) = fake_topics();
    let wa = format!("whatsapp:{OWNER_LID}:");
    let h = topics_home("t1-override", port, &[("proprietario:privato", "sk-owner"), (&wa, "sk-wa")]);
    seed_turns(&h, &[(&wa, "whatsapp", OWNER_LID, None, "dm", json!({"agent": "main", "owner": true, "sender_id": OWNER_PN_JID}))]);
    let o = run(&h, &["agent", "--session-key", "agent:main:main", "--channel", "whatsapp", "--to", "+39333", "-m", "ricorda"]);
    assert_eq!(out(&o).trim(), "nota fatta", "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(posted_to(&seen), ["sk-owner"]);
    // un numero mai visto: come prima di T1, giro del proprietario, non un errore
    let o = run(&h, &["agent", "--session-key", "agent:main:main", "--channel", "whatsapp", "--to", "+39000", "-m", "ricorda"]);
    assert_eq!(out(&o).trim(), "nota fatta", "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(posted_to(&seen), ["sk-owner", "sk-owner"]);
}

#[test]
fn the_account_and_the_thread_of_the_real_turn_are_kept_and_delivery_follows_them() {
    let (port, seen) = fake_topics();
    let h = topics_home("t1-account", port, &[("discord:visione:222:", "sk-visione"), ("discord:visione:222:t9", "sk-thread")]);
    seed_turns(&h, &[
        ("discord:visione:222:t9", "discord:visione", "222", Some("t9"), "group", guest()),
        ("discord:visione:222:", "discord:visione", "222", None, "group", guest()),
    ]);
    // senza thread: la chat con l'account visione, non quella del thread
    out(&run(&h, &["agent", "--session-key", "agent:main:discord:channel:222", "--deliver", "-m", "ricorda"]));
    assert_eq!(posted_to(&seen), ["sk-visione"]);
    // dal 10/11 (62ea14d9) un invio d'iniziativa su Discord apre un thread suo: la riga porta il segnaposto `nuovo:`
    let rows = outbox_rows(&h);
    assert_eq!(rows.iter().map(|r| (r.0.as_str(), r.1.as_str())).collect::<Vec<_>>(), [("discord:visione", "222")], "la consegna va sull'account del turno vero");
    assert!(rows[0].2.as_deref().is_none_or(|t| t.starts_with("nuovo:")), "senza thread del turno: nessuno o uno nuovo, {:?}", rows[0].2);
    // col thread: la sua chat e il suo thread
    out(&run(&h, &["agent", "--session-key", "agent:main:discord:channel:222:thread:t9", "--deliver", "-m", "ricorda"]));
    assert_eq!(posted_to(&seen), ["sk-visione", "sk-thread"]);
    assert_eq!(outbox_rows(&h).last().unwrap(), &("discord:visione".to_string(), "222".to_string(), Some("t9".to_string())));
}

#[test]
fn an_unknown_session_exits_2_and_runs_nothing() {
    let (port, seen) = fake_topics();
    let h = topics_home("t1-ignota", port, &[("proprietario:privato", "sk-owner")]);
    seed_turns(&h, &[("cron:j1", "discord", "999", None, "group", guest())]);
    let o = run(&h, &["agent", "--session-key", "agent:main:discord:channel:999", "-m", "ricorda"]);
    assert_eq!(o.status.code(), Some(2), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(seen.lock().unwrap().is_empty(), "nessun turno su Topics per una chat mai vista");
    // senza nemmeno il file dei turni vale lo stesso
    let vuoto = home("t1-ignota-vuoto");
    let o = run(&vuoto, &["agent", "--session-key", "agent:main:discord:channel:999", "-m", "ricorda"]);
    assert_eq!(o.status.code(), Some(2));
}

#[test]
fn a_group_with_explicit_send_gets_no_automatic_delivery() {
    let (port, seen) = fake_topics();
    let h = topics_home("t1-esplicito", port, &[("discord:333:", "sk-esplicito")]);
    let mut meta = guest();
    meta["explicit_send_only"] = json!(true);
    seed_turns(&h, &[("discord:333:", "discord", "333", None, "group", meta)]);
    let o = run(&h, &["agent", "--session-key", "agent:main:discord:channel:333", "--deliver", "-m", "ricorda"]);
    assert_eq!(out(&o).trim(), "nota fatta", "la nota resta all'agente che la lancia");
    assert_eq!(posted_to(&seen), ["sk-esplicito"]);
    assert!(outbox_rows(&h).is_empty(), "il testo finale di una chat a invio esplicito non parte: nemmeno questo");
}

/// Il gruppo murato passa dal `claude` isolato: la sessione si registra sotto la chiave del gruppo e il ponte dice «group».
#[test]
fn a_walled_group_note_keeps_the_wall_and_the_group_key() {
    if !std::env::var("PATH").unwrap_or_default().split(':').any(|d| Path::new(d).join("node").is_file()) {
        eprintln!("muro: node assente, salto");
        return;
    }
    let h = home("t1-murato");
    let ws = h.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let policy = h.join("policy.js");
    std::fs::write(&policy, "export function seatbeltProfile(dirs) { return 'profilo:' + dirs.join(','); }\n").unwrap();
    let tools = h.join("strumenti");
    std::fs::create_dir_all(&tools).unwrap();
    std::fs::write(tools.join("wall.mjs"), "// finto\n").unwrap();
    // il ponte scrive il profilo di claude (qui tutto ammesso: il claude è finto) e stampa i suoi indirizzi
    std::fs::write(tools.join("bridge.mjs"), "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.REG + '.bridge', Object.entries(process.env).filter(([k]) => k.startsWith('JARVIS_TURN_')).map(([k, v]) => k + '=' + v).join('\\n'));\nwriteFileSync(process.env.JARVIS_CLAUDE_PROFILE, '(version 1)\\n(allow default)\\n');\nconsole.log('http://127.0.0.1:9/ http://127.0.0.1:8');\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n").unwrap();
    std::fs::write(h.join("engine.json"), json!({"agents": {"main": {"workspace": ws.display().to_string()}}, "policy": policy.display().to_string(), "model": "claude-opus-4-1"}).to_string()).unwrap();
    let fake = h.join("claude");
    std::fs::write(&fake, "#!/bin/sh\n[ \"$1\" = --version ] && { echo '2.1.339 (Claude Code)'; exit 0; }\ncat > /dev/null\nprintf '{\"session_id\":\"s1\",\"result\":\"nota murata\",\"is_error\":false}\\n'\n").unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    drop(jarvis_channels::store::open(h.join("channels.sqlite").to_str().unwrap()).unwrap());
    let mut meta = guest();
    meta["walled"] = json!(true);
    meta["explicit_send_only"] = json!(true);
    seed_turns(&h, &[("discord:555:", "discord", "555", None, "group", meta)]);
    let reg = h.join("reg");
    let o = Command::new(BIN)
        .args(["agent", "--session-key", "agent:main:discord:channel:555", "-m", "ricorda"])
        .env("JARVIS_CHANNELS_HOME", &h)
        .env("CLAUDE_BIN", &fake)
        .env("JC_ALLOW_UNCONFINED_GUESTS", "1")
        .env("REG", &reg)
        .env("JARVIS_CHANNELS_TOOLS", &tools)
        .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:9")
        .output()
        .unwrap();
    assert_eq!(out(&o).trim(), "nota murata");
    let sessions: Value = serde_json::from_str(&std::fs::read_to_string(h.join("sessions.json")).unwrap()).unwrap();
    assert_eq!(sessions["discord:555:"].as_str(), Some("s1"), "la sessione è quella del gruppo: {sessions}");
    let bridge = std::fs::read_to_string(reg.with_extension("bridge")).unwrap();
    assert!(bridge.contains("JARVIS_TURN_TYPE=group"), "il ponte sa che è un gruppo: {bridge}");
}

/// Un turno con stato, età (ore fa) e thread: la chiave serve solo a distinguerlo.
fn seed_turn_aged(h: &Path, id: i64, status: &str, hours_ago: i64, thread: Option<&str>) {
    let c = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap();
    let created = jarvis_channels::store::now_ms() - hours_ago * 3_600_000;
    c.execute("INSERT INTO turns (id, key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'k', 'discord:visione', '222', ?2, 'group', 'x', ?3, ?4, ?5)", (id, thread, status, created, guest().to_string())).unwrap();
}

fn outbox_origins(h: &Path) -> Vec<(String, String, Option<String>, String)> {
    let c = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap();
    let mut q = c.prepare("SELECT channel, chat, thread, origin FROM outbox ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect()
}

/// Un turno di cron senza chat (`channel = '-'`, job con `deliver: null`) che si riprogramma con `jc cron add --turn N` non è
/// un turno inesistente: il 23/11 il tentativo 6 di «Zeno: temi notaio e Archivolto» (turno 995629) si è sentito dire «il turno
/// non esiste o è chiuso» e ha chiuso la catena. Il job nasce come quello del turno: senza destinazione.
#[test]
fn cron_add_from_a_cron_turn_without_chat_creates_the_job_without_destination() {
    let h = home("cron-turn-no-chat");
    drop(jarvis_channels::store::open(h.join("channels.sqlite").to_str().unwrap()).unwrap());
    let c = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap();
    c.execute(
        "INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created) VALUES (61, 'cron:84f253ee', '-', '-', 'dm', 'x', 'pending', ?1)",
        [jarvis_channels::store::now_ms()],
    )
    .unwrap();
    let o = run(&h, &["cron", "add", "--turn", "61", "--name", "tentativo 7", "--at", "2026-12-01T07:30", "--message", "riprova"]);
    assert_eq!(o.status.code(), Some(0), "{}", String::from_utf8_lossy(&o.stderr));
    let id = serde_json::from_str::<Value>(&String::from_utf8_lossy(&o.stdout)).unwrap()["id"].as_str().unwrap().to_string();
    let j = jobs(&h).as_array().unwrap().iter().find(|j| j["id"] == id.as_str()).unwrap().clone();
    assert_eq!(j["deliver"], Value::Null);
    // un turno che non c'è resta un errore
    assert_eq!(run(&h, &["cron", "add", "--turn", "62", "--at", "2026-12-01T07:30", "--message", "x"]).status.code(), Some(2));
}

/// L'agente risvegliato da Topics scrive dopo la chiusura del turno (entro l'ora): `jc s -t N` arriva nello stesso thread.
#[test]
fn send_with_t_works_on_a_closed_turn_and_keeps_the_thread() {
    let h = home("t2-send");
    drop(jarvis_channels::store::open(h.join("channels.sqlite").to_str().unwrap()).unwrap());
    seed_turn_aged(&h, 41, "done", 0, Some("t9"));
    seed_turn_aged(&h, 42, "failed", 0, None);
    seed_turn_aged(&h, 43, "pending", 0, Some("t7"));
    seed_turn_aged(&h, 44, "done", 25, Some("t9"));
    // un turno ancora in corso non scade: una sessione lunga resta valida
    seed_turn_aged(&h, 45, "pending", 30, Some("t5"));
    out(&run(&h, &["s", "-t", "45", "ancora"]));
    out(&run(&h, &["s", "-t", "41", "esito"]));
    out(&run(&h, &["s", "-t", "42", "esito"]));
    out(&run(&h, &["s", "-t", "43", "esito"]));
    assert_eq!(
        outbox_origins(&h),
        [
            ("discord:visione".to_string(), "222".to_string(), Some("t5".to_string()), "invio:45".to_string()),
            ("discord:visione".to_string(), "222".to_string(), Some("t9".to_string()), "invio:41".to_string()),
            // il turno 42 era nel canale principale: il suo esito va nel thread della stessa conversazione, non nel canale
            ("discord:visione".to_string(), "222".to_string(), Some("t9".to_string()), "invio:42".to_string()),
            ("discord:visione".to_string(), "222".to_string(), Some("t7".to_string()), "invio:43".to_string()),
        ],
        "l'origine resta invio:<turno>, il thread del turno chiuso non si perde"
    );
    // oltre le 24 ore il turno chiuso vale come oltre l'ora (exit 3, destinazione esplicita); senza turno exit 2
    for (n, code) in [("44", 3), ("999", 2)] {
        let o = run(&h, &["s", "-t", n, "tardi"]);
        assert_eq!(o.status.code(), Some(code), "turno {n}: {}", String::from_utf8_lossy(&o.stderr));
    }
    assert_eq!(outbox_origins(&h).len(), 4);
}

/// 25/11: un invio che nomina un turno chiuso da 19 ore finì nel thread Branding. Oltre i 60 minuti il solo `--turn` non
/// basta: exit 3, stderr col thread del turno e come ripetere. Si esenta chi porta un lavoro di quel turno (`--job`) e chi
/// scrive l'esito di un lavoro ancora da consegnare (l'agente risvegliato da Topics).
#[test]
fn send_with_t_on_a_turn_closed_for_over_an_hour_is_refused_unless_a_job_of_that_turn_is_named_or_pending() {
    let h = home("t2-stale");
    drop(jarvis_channels::store::open(h.join("channels.sqlite").to_str().unwrap()).unwrap());
    seed_turn_aged(&h, 61, "done", 19, Some("t9")); // nessun lavoro: rifiutato
    seed_turn_aged(&h, 62, "done", 19, Some("t9")); // `--job` di un suo lavoro: esentato
    seed_turn_aged(&h, 63, "done", 19, Some("t9")); // un suo lavoro ancora da consegnare: esentato
    seed_turn_aged(&h, 64, "pending", 19, Some("t9")); // ancora in corso: mai rifiutato
    seed_turn_aged(&h, 65, "done", 19, Some("t9")); // `--job` di un lavoro di un altro turno: rifiutato
    {
        let c = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap();
        let ins = |id: i64, turn: i64, state: &str, ended: Option<i64>| {
            c.execute(
                "INSERT INTO bg_jobs (id, turn_id, key, channel, chat, chat_type, topic_id, kind, ref, label, meta, started, ended, state) VALUES (?1, ?2, 'k', 'discord:visione', '222', 'group', 'T', 'command', ?3, 'x', '{}', 1, ?4, ?5)",
                (id, turn, format!("r{id}"), ended, state),
            )
            .unwrap();
        };
        ins(1, 62, "closed", Some(2));
        ins(2, 63, "ended", Some(3));
        ins(3, 61, "closed", Some(2));
    }
    let o = run(&h, &["s", "-t", "61", "tardi"]);
    assert_eq!(o.status.code(), Some(3), "{}", String::from_utf8_lossy(&o.stderr));
    let why = String::from_utf8_lossy(&o.stderr).to_string();
    assert!(why.contains("turno 61") && why.contains("--thread t9") && why.contains("--job"), "{why}");
    out(&run(&h, &["s", "-t", "62", "--job", "1", "esito"]));
    out(&run(&h, &["s", "-t", "63", "esito"]));
    out(&run(&h, &["s", "-t", "64", "ancora"]));
    let o = run(&h, &["s", "-t", "65", "--job", "3", "tardi"]);
    assert_eq!(o.status.code(), Some(3), "il lavoro 3 è del turno 61, non del 65");
    let origins: Vec<String> = outbox_origins(&h).into_iter().map(|r| r.3).collect();
    assert_eq!(origins, ["invio:62", "invio:63", "invio:64"]);
}

/// Un promemoria chiesto da un agente risvegliato (turno chiuso) in un thread torna in quel thread.
#[test]
fn cron_add_with_t_keeps_the_thread_and_the_reminder_arrives_there() {
    let h = home("t2-cron");
    drop(jarvis_channels::store::open(h.join("channels.sqlite").to_str().unwrap()).unwrap());
    seed_turn_aged(&h, 51, "done", 2, Some("t9"));
    seed_turn_aged(&h, 52, "done", 26, Some("t9"));
    let r = out(&run(&h, &["cron", "add", "--turn", "51", "--at", "2026-12-01T09:00", "--remind", "controllare l'esito"]));
    let id = serde_json::from_str::<Value>(&r).unwrap()["id"].as_str().unwrap().to_string();
    let j = jobs(&h).as_array().unwrap().iter().find(|j| j["id"] == id.as_str()).unwrap().clone();
    assert_eq!(j["deliver"], json!({"channel": "discord:visione", "chat": "222", "thread": "t9"}));
    // dal job al messaggio: il giro vero consegna nel thread
    out(&run(&h, &["cron-run", &id]));
    let rows = outbox_origins(&h);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!((rows[0].0.as_str(), rows[0].1.as_str(), rows[0].2.as_deref()), ("discord:visione", "222", Some("t9")));
    // un turno chiuso da più di 24 ore non presta più la chat
    let o = run(&h, &["cron", "add", "--turn", "52", "--at", "2026-12-01T09:00", "--remind", "x"]);
    assert_eq!(o.status.code(), Some(2));
}
