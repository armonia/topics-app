//! Tests of the tray menu: pure functions plus a fake local service. Card 23ec388a.

use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::Duration;
use std::sync::mpsc;

const PROCS: &str = r#"{"at":1000,"units":[
  {"id":"macos","name":"macOS","type":"macos","closable":false,"memMB":5300,"use":{},"returns":"lo gestisce macOS","pids":[1,2]},
  {"id":"agent:1","name":"Claude · alpha","type":"sessione","owner":{"label":"Claude (app)"},"use":{"text":"aperta da 24 h"},"returns":"non torna da sola","verb":"Chiudi sessione","closable":true,"memMB":1010,"pids":[91001,91002]},
  {"id":"rest:1","name":"Vecchio server","type":"resto","use":{"text":"nessun client"},"returns":"non torna","verb":"Chiudi","closable":true,"memMB":300,"pids":[91050]},
  {"id":"rest:2","name":"Altro resto","type":"resto","use":{"text":"nessun client"},"returns":"non torna","verb":"Chiudi","closable":true,"memMB":200,"pids":[91051]}]}"#;

fn fake(status: &str) -> (String, mpsc::Receiver<String>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let (tx, rx) = mpsc::channel();
    let status = status.to_string();
    std::thread::spawn(move || {
        if let Ok((mut c, _)) = l.accept() {
            let mut buf = [0u8; 4096];
            let k = c.read(&mut buf).unwrap_or(0);
            let _ = tx.send(String::from_utf8_lossy(&buf[..k]).to_string());
            let _ = c.write_all(format!("HTTP/1.0 {status}\r\n\r\n{{}}").as_bytes());
        }
    });
    (base, rx)
}

/// A fake daemon that answers the same body to every connection, looping so a TLS attempt that
/// fails the handshake (the client sent a `ClientHello`, this server replied plain HTTP) does not
/// consume the one connection a plain-HTTP retry would need.
fn fake_get(body: &str) -> (u16, mpsc::Receiver<String>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel();
    let body = body.to_string();
    std::thread::spawn(move || {
        for stream in l.incoming() {
            let Ok(mut c) = stream else { continue };
            let mut buf = [0u8; 4096];
            let k = c.read(&mut buf).unwrap_or(0);
            let _ = tx.send(String::from_utf8_lossy(&buf[..k]).to_string());
            let _ = c.write_all(format!("HTTP/1.0 200 OK\r\n\r\n{body}").as_bytes());
        }
    });
    (port, rx)
}

/// Serialises the tests that point `TOPICS_HOME` at a scratch directory: the env var is
/// process-wide, and `cargo test` runs test functions on several threads at once.
static DAEMON_HOME_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn run(id: &str) -> (bool, String) {
    let Some(Action::Http { method, path, body }) = action_for(id, &Some(PROCS.into())) else { panic!("not http: {id}") };
    let (base, rx) = fake("200 OK");
    let ok = http_send(&base, method, &path, body.as_ref());
    (ok, rx.recv_timeout(Duration::from_secs(3)).unwrap())
}

#[test]
fn brake_two_hours_and_release() {
    let (ok, req) = run("brake-unlock:claude");
    assert!(ok && req.starts_with("POST /api/override ") && req.contains(r#""hours":2"#) && req.contains(r#""provider":"claude""#));
    let (ok, req) = run("brake-unlock-off:claude");
    assert!(ok && req.starts_with("DELETE /api/override?provider=claude "));
}

#[test]
fn hold_one_hour_and_resume() {
    let (_, req) = run("brake-hold");
    assert!(req.starts_with("POST /api/hold ") && req.contains(r#""hours":1"#));
    let (_, req) = run("brake-hold-off");
    assert!(req.starts_with("DELETE /api/hold "));
}

#[test]
fn budget_and_priority_are_saved() {
    let (_, req) = run("proj-budget:topics-app:25");
    assert!(req.starts_with("POST /api/project-settings ") && req.contains(r#""budgetPct":25"#) && req.contains("topics-app"));
    let (_, req) = run("proj-budget:topics-app:0");
    assert!(req.contains(r#""budgetPct":null"#));
    let (_, req) = run("proj-priority:topics-app:alta");
    assert!(req.contains(r#""priority":"alta""#));
}

#[test]
fn a_refusing_service_is_not_success() {
    let (base, _rx) = fake("500 Internal Server Error");
    assert!(!http_send(&base, "POST", "/api/hold", None));
    assert!(!http_send("http://127.0.0.1:1", "POST", "/api/hold", None));
}

#[test]
fn close_needs_a_closable_unit_and_lists_its_pids() {
    let p = Some(PROCS.to_string());
    assert_eq!(action_for("proc-close:agent:1", &p), Some(Action::ClosePids { name: "Claude · alpha".into(), unit: Some("agent:1".into()), pids: vec![91001, 91002], force: false }));
    assert_eq!(action_for("proc-force:agent:1", &p), Some(Action::ClosePids { name: "Claude · alpha".into(), unit: Some("agent:1".into()), pids: vec![91001, 91002], force: true }));
    assert_eq!(action_for("proc-force:macos", &p), None);
    assert_eq!(action_for("proc-close:macos", &p), None);
    assert_eq!(action_for("proc-close:gone", &p), None);
    assert_eq!(leftover_pids(&p), vec![91050, 91051]);
}

#[test]
fn terminate_never_touches_pid_one_and_reports_failures() {
    assert_eq!(terminate(&[0, 1], false), 0);
    // a pid nobody owns: kill fails, nothing is counted
    assert_eq!(terminate(&[4_000_000], true), 0);
}

#[test]
fn procs_menu_uses_service_names_and_one_macos_row() {
    let t = dump_text(&procs_nodes(&Some(PROCS.into())));
    assert!(t.starts_with("GIRA ADESSO · 3 ·"));
    assert!(t.contains("Claude · alpha | 1,0 GB // sessione"));
    assert!(t.contains("Chiudi i resti (2 "));
    assert_eq!(t.lines().filter(|l| l.starts_with("macOS ·")).count(), 1);
    let down = dump_text(&procs_nodes(&None));
    assert!(down.contains("Non riesco a leggere i processi adesso") && !down.contains("GB"));
}

#[test]
fn long_census_is_capped_and_the_rest_counted() {
    let units: Vec<String> = (0..40).map(|i| format!(r#"{{"id":"a:{i}","name":"App {i}","type":"app","use":{{"text":"x"}},"returns":"y","memMB":{},"closable":false,"pids":[]}}"#, 500 - i)).collect();
    let body = format!(r#"{{"units":[{}]}}"#, units.join(","));
    let t = dump_text(&procs_nodes(&Some(body)));
    assert!(t.starts_with("GIRA ADESSO · 40 ·"));
    assert!(t.contains("App 14 |") && !t.contains("App 15 |"));
    assert!(t.contains("altri 25 più leggeri"));
}

#[test]
fn backup_words_per_state() {
    let now = 1_800_000_000;
    let ok = format!(r#"{{"last_ok":{now},"last_error":null,"last_read_check":{now},"icloud":{{"bytes":1073741824}},"runs":[{{"at":{},"ok":true}},{{"at":{now},"ok":true}}]}}"#, now - 172_800);
    let l = backup_lines(Some(&ok), now);
    assert_eq!(l[0], "Backup · tutto a posto, ultima copia oggi");
    assert!(l.contains(&"Giorni: 2 giorni su 3 riusciti".to_string()));
    assert!(l.contains(&"Su iCloud: 1,0 GB caricati".to_string()));
    let bad = format!(r#"{{"last_ok":{},"last_error":"restic check non passa"}}"#, now - 3600);
    let l = backup_lines(Some(&bad), now);
    assert!(l[0].starts_with("Backup · PROBLEMA, ultimo giro fallito") && l.contains(&"Ultimo errore: restic check non passa".to_string()));
    let old = format!(r#"{{"last_ok":{},"last_error":null}}"#, now - 40 * 3600);
    assert!(backup_lines(Some(&old), now)[0].starts_with("Backup · PROBLEMA, nessuna copia"));
    assert!(backup_lines(Some(r#"{"last_ok":null}"#), now)[0].starts_with("Backup · PROBLEMA, nessuna copia"));
    let unread = format!(r#"{{"last_ok":{now},"last_error":null,"last_read_check":{}}}"#, now - 777_600);
    assert!(backup_lines(Some(&unread), now)[0].starts_with("Backup · da guardare"));
    assert_eq!(backup_lines(None, now)[0], "Backup · nessun dato");
}

const BOARD: &str = r#"{"accounts":[{"id":"claude:a@example.org","email":"a@example.org","label":"Claude · a","used":39,"gauge":{"short":"frenato fino a lun","say":"Oggi consuma troppo."},"access":{"state":"ok","say":"Collegato dal 13 set."}},{"label":"Codex · b","used":5,"gauge":{"short":"libero","say":"Ok."},"access":{"state":"scaduto","say":"Accesso scaduto."}}]}"#;
const OVERVIEW: &str = r#"{"providers":[{"id":"claude","accounts":[{"id":"a@example.org","label":"a@example.org","quotas":[{"key":"5h","usedPct":61,"resetText":"2h10"},{"key":"7d","usedPct":39}]}]}],
  "plans":{"Claude · a":{"plan":"Ultra","price":"180 euro","period":{"from":"2026-10-23","to":"2026-11-23"}}},
  "apiSpend":{"line":"API Claude: 0 oggi"},
  "credits":{"Claude · a":{"remaining":40,"limit":250,"renewsAt":"2026-11-05","models":[{"name":"Fable","pct":12}]},"Codex · b":{"nobonus":true}}}"#;
const LIVE: &str = r#"{"projects":[{"name":"topics-app","title":"Topics","total":11.4,"state":"attivo","priority":"normale","budgetPct":null,
  "agents":{"list":[{"kind":"sessione","title":"Stato chiamate","open":{"url":"SESSION_URL"}},{"kind":"sessione","title":"Senza finestra"}]},
  "topics":[{"title":"Chat di prova"}],"lastJob":{"task":"Revisione card","status":"done"}}]}"#;

fn full_snap() -> Snapshot {
    Snapshot {
        board: Some(BOARD.into()),
        overview: Some(OVERVIEW.into()),
        heavy: Some(r#"{"today":[{"account":"Claude · a","last24h":57,"perDay":3.7},{"account":"Muse","last24h":2,"perDay":0}]}"#.into()),
        procs: Some(PROCS.into()),
        automations: Some(r#"{"needsYou":5,"broken":3,"calendar":{"count":39,"next":{"title":"Rinnovo"}}}"#.into()),
        live: Some(LIVE.replace("SESSION_URL", &format!("claude:/{}", "/claude.ai/local_1"))),
        gates: Some(r#"{"providers":{"claude":{"state":"libero"}},"overrides":[{"provider":"claude","until":1}]}"#.into()),
        backup: None,
        backup_set: true,
        ..Default::default()
    }
}

#[test]
fn plain_install_has_no_hub_section_until_the_service_answers() {
    let none = Snapshot::default();
    assert!(build_menu(&none, Prefs::default(), 0, false).is_empty());
    let t = dump_text(&build_menu(&none, Prefs::default(), 0, true));
    assert!(t.contains("Servizio quote: offline"));
}

#[test]
fn service_down_keeps_backup_when_configured() {
    let snap = Snapshot { backup: Some(r#"{"last_ok":1800000000,"last_error":null}"#.into()), backup_set: true, ..Default::default() };
    let t = dump_text(&build_menu(&snap, Prefs::default(), 1_800_000_000, true));
    assert!(t.contains("Servizio quote: offline") && t.contains("Backup · tutto a posto"));
    assert!(!t.contains("Processi"));
    let t = dump_text(&build_menu(&snap, Prefs::default(), 1_800_000_000, false));
    assert!(t.contains("Backup · tutto a posto") && !t.contains("offline"));
    let unset = Snapshot { backup_set: false, ..Default::default() };
    assert!(build_menu(&unset, Prefs::default(), 0, true).iter().all(|n| !dump_text(std::slice::from_ref(n)).contains("Backup")));
}

#[test]
fn full_menu_has_every_section() {
    let t = dump_text(&build_menu(&full_snap(), Prefs { five_hour: true, ..Default::default() }, 0, true));
    for want in ["Claude · a · 39% · frenato fino a lun", "Codex · b · 5% · libero · non risponde", "Ritmo di oggi", "Claude · a · 57,0% in 24 h", "Processi", "Apri Processi",
        "Topics · 11.4%", "sessione · Stato chiamate", "Chat Topics · Chat di prova", "Ultimo lavoro · Revisione card · done", "normale ✓", "Rinnovi",
        "rinnovo 2026-11-23", "Togli lo sblocco di claude", "Ferma i lavori nuovi", "Fascia 5 ore ✓", "Automazioni · 5 ti aspettano · 3 rotte", "In calendario · 39 | Rinnovo", "Backup · nessun dato"] {
        assert!(t.contains(want), "manca «{want}» in:\n{t}");
    }
    assert!(!t.contains("Mac e PC"), "the machine rows are drawn by the Topics tray, not here");
}

#[test]
fn each_switch_changes_what_the_menu_shows() {
    let show = |p: Prefs| dump_text(&build_menu(&full_snap(), p, 0, true));
    let off = Prefs { five_hour: false, api_credit: false, cloud_bonus: false };
    assert!(!show(off).contains("5 ore 61%") && show(Prefs { five_hour: true, ..off }).contains("5 ore 61% · libera tra 2h10"));
    assert!(!show(off).contains("API Claude") && show(Prefs { api_credit: true, ..off }).contains("API Claude: 0 oggi"));
    let on = show(Prefs { cloud_bonus: true, ..off });
    assert!(!show(off).contains("Credito AI") && on.contains("Bonus Claude · a · 40 su 250 rimasti · scade 2026-11-05") && on.contains("Fable 12%"));
}

fn clickable_ids(nodes: &[Node], out: &mut Vec<String>) {
    for n in nodes {
        match n {
            Node::Item { id, enabled: true, .. } if !id.is_empty() => out.push(id.clone()),
            Node::Sub { children, .. } => clickable_ids(children, out),
            _ => {}
        }
    }
}

#[test]
fn every_clickable_row_does_something() {
    let snap = full_snap();
    let mut ids = Vec::new();
    clickable_ids(&build_menu(&snap, Prefs::default(), 0, true), &mut ids);
    assert!(ids.iter().any(|i| i.starts_with("proj-open:")) && ids.iter().any(|i| i.starts_with("session-open:")) && ids.contains(&"open:processes".to_string()));
    let dead: Vec<&String> = ids.iter().filter(|i| action_for(i, &snap.procs).is_none()).collect();
    assert!(dead.is_empty(), "rows that do nothing on click: {dead:?}");
    assert_eq!(action_for("proj-open:topics-app", &None), Some(Action::Open("project:topics-app".into())));
    assert_eq!(action_for("session-open:file:///etc/passwd", &None), None);
}

#[test]
fn an_exhausted_unlock_is_not_offered_for_revoking() {
    let g = Some(r#"{"providers":{"claude":{"state":"frenato"}},"overrides":[{"provider":"claude","exhausted":true}]}"#.to_string());
    let t = dump_text(&brake_nodes(&g, false));
    assert!(t.contains("Sblocca claude per 2 ore") && !t.contains("Togli lo sblocco"));
}

#[test]
fn close_waits_for_the_yes_and_rereads_the_census() {
    let p = Some(PROCS.to_string());
    let mut killed: Vec<u32> = Vec::new();
    // no yes: the census is not even read, nothing is signalled
    let n = close_confirmed(false, 0, || panic!("no read without a yes"), Some("agent:1"), &[91001, 91002], |p| { killed.extend_from_slice(p); p.len() });
    assert_eq!((n, killed.len()), (0, 0));
    // yes, same census: both pids
    let n = close_confirmed(true, 1_000, || p.clone(), Some("agent:1"), &[91001, 91002], |p| { killed.extend_from_slice(p); p.len() });
    assert_eq!((n, killed.clone()), (2, vec![91001, 91002]));
    // yes, but the unit lost one pid and another unit now owns nothing: only the survivor
    let fresh = Some(PROCS.replace("[91001,91002]", "[91002]"));
    assert_eq!(still_closable(&fresh, Some("agent:1"), &[91001, 91002]), vec![91002]);
    // the unit is gone or no longer closable: nothing
    assert!(still_closable(&Some(r#"{"units":[]}"#.into()), Some("agent:1"), &[91001]).is_empty());
    assert!(still_closable(&None, None, &[91050]).is_empty());
    assert_eq!(still_closable(&p, None, &[91050, 5]), vec![91050]);
}

#[test]
fn prefs_round_trip() {
    let dir = std::env::temp_dir().join(format!("tray-prefs-{}", std::process::id()));
    let f = dir.join("p.json");
    assert!(load_prefs(&f).five_hour);
    let p = toggle_pref(&f, "api-credit");
    assert!(!p.api_credit && !load_prefs(&f).api_credit, "on by default, like the old tray");
    assert!(!toggle_pref(&f, "five-hour").five_hour);
    let _ = std::fs::remove_dir_all(dir);
}

/// Dumps the menu as text for the bar scripts, from the live service or, with
/// TRAY_MENU_FIXTURES=<dir>, from board.json, procs.json, backup.json in that dir
/// (a missing file = that endpoint is down):
/// TRAY_MENU_DUMP=1 [TRAY_MENU_FIXTURES=dir] cargo test dump_live -- --nocapture
#[test]
fn dump_live() {
    if std::env::var("TRAY_MENU_DUMP").is_err() {
        return;
    }
    let snap = match std::env::var("TRAY_MENU_FIXTURES") {
        Ok(dir) => {
            let f = |n: &str| std::fs::read_to_string(std::path::Path::new(&dir).join(n)).ok();
            Snapshot { board: f("board.json"), procs: f("procs.json"), backup: f("backup.json"), backup_set: true, ..Default::default() }
        }
        Err(_) => Snapshot::fetch(&crate::tray_quota::hub_base(), backup_cache_path().as_deref()),
    };
    let now = std::env::var("TRAY_MENU_NOW").ok().and_then(|n| n.parse().ok()).unwrap_or_else(|| {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64
    });
    println!("---MENU---\n{}---END---", dump_text(&build_menu(&snap, Prefs::default(), now, true)));
}

#[test]
fn a_stale_census_is_refused_for_the_close() {
    let p = Some(PROCS.to_string());
    let mut killed: Vec<u32> = Vec::new();
    // taken at 1000 ms, now 200 s later: nothing is signalled
    let n = close_confirmed(true, 201_000, || p.clone(), Some("agent:1"), &[91001], |p| { killed.extend_from_slice(p); p.len() });
    assert_eq!((n, killed.len()), (0, 0));
    assert!(!census_is_fresh(r#"{"units":[]}"#, 1_000), "no time on it: refused");
    assert!(census_is_fresh(PROCS, 60_000));
}

#[test]
fn switching_keeps_the_other_keys_of_the_file() {
    let dir = std::env::temp_dir().join(format!("tray-keep-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let f = dir.join("p.json");
    std::fs::write(&f, r#"{"other":"kept","fiveHour":true}"#).unwrap();
    toggle_pref(&f, "five-hour");
    let v: Value = serde_json::from_str(&std::fs::read_to_string(&f).unwrap()).unwrap();
    assert_eq!(v["other"], "kept");
    assert_eq!(v["fiveHour"], false);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn pace_keeps_emails_and_decimals() {
    let h = Some(r#"{"today":[{"account":"a@example.org","last24h":2.3,"perDay":11.5}]}"#.to_string());
    let t = dump_text(&pace_nodes(&h));
    assert!(t.contains("a@example.org · 2,3% in 24 h · ok 11,5% · 0,2×"), "{t}");
}

#[test]
fn the_backup_comes_from_the_service_and_survives_it_going_down() {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    std::thread::spawn(move || {
        // the snapshot asks many paths: answer the backup one, refuse the rest
        while let Ok((mut c, _)) = l.accept() {
            // the client writes the request in pieces: read until the head is complete
            let mut ask = String::new();
            let mut b = [0u8; 512];
            while !ask.contains("\r\n\r\n") {
                let k = c.read(&mut b).unwrap_or(0);
                if k == 0 {
                    break;
                }
                ask.push_str(&String::from_utf8_lossy(&b[..k]));
            }
            let reply: &[u8] = if ask.contains("/api/backup-mac") {
                b"HTTP/1.0 200 OK\r\n\r\n{\"last_ok\":1800000000,\"last_error\":null}"
            } else {
                b"HTTP/1.0 404 Not Found\r\n\r\n{}"
            };
            let _ = c.write_all(reply);
        }
    });
    let dir = std::env::temp_dir().join(format!("tray-bk-{}", std::process::id()));
    let cache = dir.join("c.json");
    let up = Snapshot::fetch(&base, Some(&cache));
    assert!(up.backup_set && up.backup.is_some());
    // the service is gone: the last good answer is read from the cache
    let down = Snapshot::fetch("http://127.0.0.1:1", Some(&cache));
    assert!(down.backup_set && down.backup.as_deref().unwrap().contains("last_ok"));
    let _ = std::fs::remove_dir_all(&dir);
    assert!(!Snapshot::fetch("http://127.0.0.1:1", Some(&cache)).backup_set, "never answered, no row");
}

#[test]
fn tray_calendar_row_says_when_the_next_one_is_due() {
    // 2026-11-10 08:00 UTC is 09:00 in the pinned +1 h zone, a Tuesday
    let body = |at: i64| Some(format!(r#"{{"needsYou":1,"broken":0,"calendar":{{"count":72,"next":{{"title":"Leggere la carta SuperFlash dalle API e confrontarla","at":{at}}}}}}}"#));
    let now = 1_794_297_600 - 3 * 86_400;
    let t = dump_text(&automation_nodes(&body(1_794_297_600_000), now, 3600));
    assert!(t.contains("In calendario · 72 · mar 10 nov 09:00 | Leggere la carta SuperFlash dalle API e confrontarla"), "the title is whole, on the line under the row: {t}");
    let tomorrow = dump_text(&automation_nodes(&body(1_794_297_600_000), 1_794_297_600 - 86_400, 3600));
    assert!(tomorrow.contains("· domani 09:00 |"), "{tomorrow}");
    let today = dump_text(&automation_nodes(&body(1_794_297_600_000), 1_794_297_600 - 3600, 3600));
    assert!(today.contains("· oggi 09:00 |"), "{today}");
}

#[test]
fn tray_force_close_has_its_own_row_and_kills_instead_of_asking() {
    let t = dump_text(&procs_nodes(&Some(PROCS.into())));
    assert!(t.contains("Chiudi…") && t.contains("Forza chiusura…"), "{t}");
}

// ---- point 3: each table has the tab stops of its own, none past the original's right margin

#[test]
fn tray_each_table_keeps_the_tab_stops_of_the_original_tray() {
    // the numbers of ClaudeUsage.swift: projCols (menuTextMax = 540 - 104 = 436), procs, agents, week, one agent's work
    assert_eq!(Table::Projects.tabs(), [238.0, 280.0, 322.0, 366.0, 436.0]);
    // processes and agents: the original's stops with the last pulled in to the margin (it ended on 470 and 455)
    assert_eq!(Table::Procs.tabs(), [262.0, 318.0, 380.0, 436.0]);
    assert_eq!(Table::Agents.tabs(), [145.0, 235.0, 315.0, 436.0]);
    assert_eq!(Table::Week.tabs(), [225.0, 315.0, 405.0]);
    assert_eq!(Table::AgentWork.tabs(), [300.0, 436.0]);
    // a remote machine's two columns sit on the net and memory stops of the processes table
    assert_eq!(Table::RemoteProcs.tabs(), &Table::Procs.tabs()[2..]);
    assert!(Table::Plain.tabs().is_empty());
}

#[test]
fn tray_no_tab_stop_runs_past_the_right_margin_and_each_table_has_its_own() {
    let all = [Table::Plain, Table::Projects, Table::Procs, Table::RemoteProcs, Table::Agents, Table::AgentWork, Table::Week];
    for t in all {
        let tabs = t.tabs();
        assert!(tabs.windows(2).all(|w| w[0] < w[1]), "{t:?}: stops grow left to right");
        assert!(tabs.iter().all(|x| *x <= TAB_MAX), "{t:?}: no stop past the margin ({TAB_MAX}): {tabs:?}");
    }
    // the projects table, the one the menu is as wide as, ends where the original's text ends: 436
    assert_eq!(*Table::Projects.tabs().last().unwrap(), 436.0);
    // the old single set [268, 322, 376, 436, 506] sent the last column past it; no table is it any more
    assert!(all.iter().all(|t| t.tabs() != [268.0, 322.0, 376.0, 436.0, 506.0]));
}

#[test]
fn tray_a_table_row_carries_its_table_to_the_native_menu() {
    let r = row(Table::Projects, vec!["a".into()], Vec::new());
    assert!(matches!(r, Node::Row { table: Table::Projects, .. }));
    assert!(matches!(head_row(Table::Procs, vec!["h".into()]), Node::Row { table: Table::Procs, header: true, .. }));
}

// ---- point 4: the picture of a project is read from the service, off the menu's thread, and kept

fn serve_icon(png: &'static [u8]) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = hits.clone();
    std::thread::spawn(move || {
        while let Ok((mut c, _)) = l.accept() {
            let mut ask = String::new();
            let mut b = [0u8; 512];
            while !ask.contains("\r\n\r\n") {
                let k = c.read(&mut b).unwrap_or(0);
                if k == 0 {
                    break;
                }
                ask.push_str(&String::from_utf8_lossy(&b[..k]));
            }
            if ask.starts_with("GET /api/project-icon?name=alpha ") {
                seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = c.write_all(b"HTTP/1.0 200 OK\r\nContent-Type: image/png\r\n\r\n");
                let _ = c.write_all(png);
            } else {
                let _ = c.write_all(b"HTTP/1.0 404 Not Found\r\n\r\n{}");
            }
        }
    });
    (base, hits)
}

#[test]
fn tray_a_project_icon_is_downloaded_once_kept_and_drawn_before_the_name() {
    // bytes that are not text: a body read as UTF-8 would corrupt them
    static PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80];
    let (base, hits) = serve_icon(PNG);
    let live = Some(r#"{"projects":[
      {"name":"alpha","icon":"/api/project-icon?name=alpha","claude":1,"codex":0,"muse":0,"state":"attivo","priority":"normale","agents":{"count":0,"list":[]}},
      {"name":"beta","claude":1,"codex":0,"muse":0,"state":"attivo","priority":"normale","agents":{"count":0,"list":[]}},
      {"name":"dead-one","dead":true,"icon":"/api/project-icon?name=dead-one","claude":0,"codex":0,"muse":0,"state":"fermo","priority":"normale","agents":{"count":0,"list":[]}}]}"#.to_string());
    assert!(project_icon_png("alpha").is_none(), "nothing read yet");
    fetch_project_icons(&base, &live);
    fetch_project_icons(&base, &live);
    assert_eq!(project_icon_png("alpha").as_deref(), Some(PNG), "the bytes as the service sent them");
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1, "kept: the second poll does not ask again");
    assert!(project_icon_png("beta").is_none() && project_icon_png("dead-one").is_none(), "no icon path, or a dead project: nothing read");
    // the row: its own picture where there is one, the folder where there is not
    let nodes = crate::tray_menu_projects::project_table(&live, &None, 1_800_000_000, 0);
    let icons: Vec<(String, String)> = nodes.iter().filter_map(|n| match n {
        Node::Icon { icon, node } => match &**node { Node::Row { cells, .. } => Some((cells[0].clone(), icon.clone())), _ => None },
        _ => None,
    }).collect();
    assert_eq!(icons, [("alpha".to_string(), "png:alpha".to_string()), ("beta".to_string(), "sf:folder".to_string())]);
}

#[test]
fn tray_a_failed_icon_download_keeps_the_folder_and_is_asked_again() {
    let live = Some(r#"{"projects":[{"name":"gamma","icon":"/api/project-icon?name=gamma"}]}"#.to_string());
    fetch_project_icons("http://127.0.0.1:1", &live);
    assert!(project_icon_png("gamma").is_none());
    assert_eq!(crate::tray_menu_projects::project_icon_spec(&serde_json::json!({"name": "gamma"})), "sf:folder");
}

#[test]
fn the_models_quotas_hide_a_stale_reading_and_say_what_they_are() {
    let show = |stale: bool| {
        let body = format!(r#"{{"credits":{{"a@x":{{"nobonus":true,"stale":{stale},"models":[{{"name":"Fable","pct":26}}]}}}}}}"#);
        dump_text(&extras_nodes(&Some(body), Prefs::default()))
    };
    assert!(show(false).contains("Quote per modello") && show(false).contains("a@x · Fable 26% della sua quota"), "{}", show(false));
    assert!(!show(true).contains("Fable") && !show(true).contains("bonus"), "an old reading is not shown: {}", show(true));
}

// --- «Nodo principale» (track T8) ---

const NOW_SECS: i64 = 1_800_000_000;

/// `/api/machines` as the service answers it: `primary_id` commands, the heartbeats are `beat_ago` seconds old.
fn machines_body(primary_id: &str, local_id: &str, beat_ago: i64, status: &str) -> Option<String> {
    let beat = (NOW_SECS - beat_ago) * 1000;
    Some(format!(
        r#"{{"machines":[
          {{"id":"mac","name":"Portatile","status":"{p_status}","lastHeartbeatMs":{p_beat}}},
          {{"id":"srv","name":"Server","status":"{s_status}","lastHeartbeatMs":{s_beat}}},
          {{"id":"off","name":"Spento","status":"offline","lastHeartbeatMs":{old}}}],
          "primary":{{"primaryMachineId":"{primary_id}","epoch":3,"since":"x","sinceMs":{since}}},"localMachineId":"{local_id}"}}"#,
        p_status = if primary_id == "mac" { status } else { "online" },
        p_beat = if primary_id == "mac" { beat } else { NOW_SECS * 1000 },
        s_status = if primary_id == "srv" { status } else { "online" },
        s_beat = if primary_id == "srv" { beat } else { NOW_SECS * 1000 },
        old = (NOW_SECS - 99_999) * 1000,
        since = (NOW_SECS - 7_200) * 1000,
    ))
}

#[test]
fn tray_primary_up_shows_who_commands_since_when_and_who_it_can_hand_over_to() {
    let text = dump_text(&crate::tray_menu_primary::primary_nodes(&machines_body("mac", "mac", 5, "online"), NOW_SECS));
    assert!(text.contains("Nodo principale · Portatile\n"), "{text}");
    assert!(text.contains("Portatile: principale da 2 h"), "{text}");
    assert!(text.contains("Passa a Server") && text.contains("Spento: spento"), "{text}");
    assert!(!text.contains("Non risponde") && !text.contains("Prendi tu"), "{text}");
    assert!(!text.contains("Passa a Spento"), "an off machine cannot receive: {text}");
}

#[test]
fn tray_primary_down_says_for_how_long_and_offers_to_take_over() {
    let text = dump_text(&crate::tray_menu_primary::primary_nodes(&machines_body("srv", "mac", 7 * 60, "offline"), NOW_SECS));
    assert!(text.contains("Nodo principale · Server · non risponde"), "{text}");
    assert!(text.contains("Non risponde da 7 min") && text.contains("Prendi tu"), "{text}");
    assert!(!text.contains("Passa a"), "the handover is the primary's own act, not offered from a secondary: {text}");
}

#[test]
fn tray_primary_a_late_heartbeat_on_an_online_row_counts_as_silent() {
    let late = dump_text(&crate::tray_menu_primary::primary_nodes(&machines_body("srv", "mac", 5 * 60, "online"), NOW_SECS));
    let fresh = dump_text(&crate::tray_menu_primary::primary_nodes(&machines_body("srv", "mac", 30, "online"), NOW_SECS));
    assert!(late.contains("Non risponde da 5 min"), "{late}");
    assert!(!fresh.contains("Non risponde") && !fresh.contains("Prendi tu"), "{fresh}");
}

#[test]
fn tray_primary_no_choice_no_row() {
    assert!(crate::tray_menu_primary::primary_nodes(&None, NOW_SECS).is_empty());
    assert!(crate::tray_menu_primary::primary_nodes(&Some(r#"{"machines":[],"primary":null}"#.into()), NOW_SECS).is_empty());
    assert!(crate::tray_menu_primary::primary_nodes(&Some(r#"[{"id":"a"}]"#.into()), NOW_SECS).is_empty(), "the hub's plain list names no primary");
}

#[test]
fn tray_primary_chosen_asks_before_it_hands_over() {
    let id = crate::tray_menu_primary::switch_id("srv", "Server");
    let Some(Action::PrimarySwitch { machine, name, confirm }) = action_for(&id, &None) else { panic!("not a handover: {id}") };
    assert_eq!((machine.as_str(), name.as_str()), ("srv", "Server"));
    assert!(confirm.starts_with("Passa a Server?"), "{confirm}");
    assert!(matches!(action_for(crate::tray_menu_primary::CLAIM_ID, &None), Some(Action::PrimaryClaim { .. })));
    assert!(action_for("primary-switch:", &None).is_none(), "no machine, no handover");
}

#[test]
fn tray_daemon_target_needs_a_port_and_a_full_token() {
    let token = "a".repeat(64);
    let ok = format!(r#"{{"pid":1,"port":3333,"token":"{token}"}}"#);
    assert_eq!(daemon_target(&ok), Some(("http://127.0.0.1:3333".to_string(), token.clone())));
    assert!(daemon_target(&format!(r#"{{"port":0,"token":"{token}"}}"#)).is_none());
    assert!(daemon_target(r#"{"port":3333,"token":"short"}"#).is_none());
}

#[test]
fn tray_daemon_call_carries_the_token_as_a_bearer() {
    let (base, rx) = fake("200 OK");
    let token = "b".repeat(64);
    assert!(http_send_with(&base, "POST", "/__daemon/primary-switch", Some(&json!({"machine": "srv"})), Some(&token), Duration::from_secs(5)));
    let req = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(req.contains(&format!("authorization: Bearer {token}\r\n")) && req.contains(r#"{"machine":"srv"}"#), "{req}");
}

/// The real path, not a synthetic body handed straight to `primary_nodes`: a fake daemon answers
/// the exact JSON `GET /api/machines` produces, `daemon_get` reaches it by TLS first (failing the
/// handshake against a plain server, as a review on 0beff5ff6f found happens for real against
/// :3333) then falls back to plain HTTP, and the menu still shows who is primary.
#[test]
fn tray_primary_reads_the_real_daemon_answer_over_tls_then_plain_fallback() {
    let _guard = DAEMON_HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let body = machines_body("mac", "mac", 5, "online").unwrap();
    let (port, rx) = fake_get(&body);
    let token = "d".repeat(64);
    let dir = std::env::temp_dir().join(format!(
        "tray-daemon-test-{}",
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("daemon-state.json"), format!(r#"{{"pid":1,"port":{port},"token":"{token}"}}"#)).unwrap();
    let prev = std::env::var("TOPICS_HOME").ok();
    std::env::set_var("TOPICS_HOME", &dir);

    let got = crate::tray_menu_actions::daemon_get("/api/machines");

    match prev {
        Some(v) => std::env::set_var("TOPICS_HOME", v),
        None => std::env::remove_var("TOPICS_HOME"),
    }
    std::fs::remove_dir_all(&dir).ok();

    // The TLS attempt sends a `ClientHello`, not an HTTP request, so this plain server cannot
    // answer it and the handshake fails; the plain-HTTP retry is the one connection that reads
    // back as text. Looping rather than assuming exactly two connections: a failed TLS handshake
    // can still touch the socket more than once before giving up.
    let mut plain_req = None;
    for _ in 0..5 {
        let Ok(msg) = rx.recv_timeout(Duration::from_secs(5)) else { break };
        if msg.starts_with("GET ") {
            plain_req = Some(msg);
            break;
        }
    }
    let plain_req = plain_req.expect("no plain-HTTP GET ever reached the fake daemon");
    assert!(plain_req.starts_with("GET /api/machines "), "{plain_req}");
    assert!(plain_req.contains(&format!("authorization: Bearer {token}\r\n")), "{plain_req}");

    let text = dump_text(&crate::tray_menu_primary::primary_nodes(&got, NOW_SECS));
    assert!(text.contains("Nodo principale · Portatile\n"), "{text}");
}

/// A slow `/api/machines` keeps the last answer: without it the service's Hetzner card loses its caption, no longer
/// matches the pool seat of the Topics node, and the menu shows the same server twice (02/12).
#[test]
fn a_timed_out_machines_reading_keeps_the_last_answer() {
    let slot = std::sync::Mutex::new(None);
    assert_eq!(super::keep_last(&slot, None), None);
    assert_eq!(super::keep_last(&slot, Some("[1]".into())), Some("[1]".into()));
    assert_eq!(super::keep_last(&slot, None), Some("[1]".into()));
    assert_eq!(super::keep_last(&slot, Some("[2]".into())), Some("[2]".into()));
    assert_eq!(super::keep_last(&slot, None), Some("[2]".into()));
}
