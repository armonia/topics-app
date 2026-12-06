//! `health` and the role of the machine: a closed machine, a live service whose channels do not match the role read
//! now, a `mac` service without relay, and a service without channels whose WhatsApp flags mean nothing. Each test has
//! its own folder; no real data.
use jarvis_channels::health;
use jarvis_channels::host_role::{write_service_role, ServiceRole};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
/// A pid no system hands out (above every `pid_max`): a service that is gone.
const DEAD_PID: u32 = i32::MAX as u32;

fn home(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("jc-health-role-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    jarvis_channels::store::open(d.join("channels.sqlite").to_str().unwrap()).unwrap();
    d
}

fn overridden() -> bool {
    let set = std::env::var("JARVIS_HOST_ROLE").is_ok_and(|v| !v.trim().is_empty());
    if set {
        eprintln!("JARVIS_HOST_ROLE set: it overrides the files these tests drive");
    }
    set
}

fn problems(h: &Path) -> Vec<String> {
    health::problems(h, jarvis_channels::store::now_ms()).unwrap()
}

/// A service alive right now: this test process.
fn live_service(h: &Path, role: &str, channels: bool, relay: bool) {
    write_service_role(h, &ServiceRole { pid: std::process::id(), role: role.into(), channels, relay }).unwrap();
}

/// WhatsApp down for an hour, as the service writes it.
fn whatsapp_fell_long_ago(h: &Path) {
    std::fs::write(h.join("whatsapp.db"), "").unwrap();
    let _ = std::fs::remove_file(h.join("whatsapp-connected"));
    std::fs::write(h.join("whatsapp-disconnected"), (jarvis_channels::store::now_ms() - 3_600_000).to_string()).unwrap();
}

fn health_cli(h: &Path) -> std::process::Output {
    Command::new(BIN).arg("health").env("JARVIS_CHANNELS_HOME", h).env_remove("JARVIS_HOST_ROLE").env_remove("JARVIS_CRON_JOB").output().unwrap()
}

/// A closed machine is red, with the reason, and `jc health` exits 1; the legacy folder next to it is green.
#[test]
fn a_closed_machine_is_red_with_its_reason() {
    if overridden() {
        return;
    }
    let h = home("closed");
    std::fs::write(h.join("host-role"), "boh").unwrap();
    let p = problems(&h);
    assert!(p.iter().any(|l| l.contains("macchina chiusa") && l.contains("ruolo sconosciuto")), "{p:?}");
    let o = health_cli(&h);
    assert_eq!(o.status.code(), Some(1), "{}", String::from_utf8_lossy(&o.stdout));
    assert!(String::from_utf8_lossy(&o.stdout).contains("macchina chiusa"));

    let legacy = home("legacy");
    assert!(problems(&legacy).is_empty(), "{:?}", problems(&legacy));
    assert_eq!(health_cli(&legacy).status.code(), Some(0));
}

/// The role now opens the channels, the live service started without: red, restart. A stale `whatsapp-connected`
/// left by an older binary does not make it green.
#[test]
fn a_live_service_without_channels_under_a_role_that_opens_them_is_red() {
    if overridden() {
        return;
    }
    let h = home("restart");
    std::fs::write(h.join("host-role"), "principale").unwrap();
    std::fs::write(h.join("whatsapp.db"), "").unwrap();
    std::fs::write(h.join("whatsapp-connected"), "").unwrap();
    live_service(&h, "chiuso", false, false);
    let p = problems(&h);
    assert!(p.iter().any(|l| l.contains("senza canali") && l.contains("riavviare")), "{p:?}");
    assert_eq!(health_cli(&h).status.code(), Some(1));
    // the other way round: demoted to mac while its channels are still open
    std::fs::write(h.join("host-role"), "mac").unwrap();
    live_service(&h, "principale", true, false);
    assert!(problems(&h).iter().any(|l| l.contains("canali aperti") && l.contains("riavviare")), "{:?}", problems(&h));
}

/// A `mac` service with no relay keeps its jobs' messages queued forever: red. With the relay: green.
#[test]
fn a_mac_service_without_relay_is_red() {
    if overridden() {
        return;
    }
    let h = home("relay");
    std::fs::write(h.join("host-role"), "{\"role\":\"mac\",\"epoch\":2}").unwrap();
    live_service(&h, "mac", false, false);
    let p = problems(&h);
    assert!(p.iter().any(|l| l.contains("JARVIS_RELAY_CMD")), "{p:?}");
    live_service(&h, "mac", false, true);
    assert!(problems(&h).is_empty(), "{:?}", problems(&h));
}

/// A live service without channels has no WhatsApp session: WhatsApp down is not reported there (by design). The
/// same folder with a service that has the channels reports it: the line is real, only muted where it means nothing.
#[test]
fn whatsapp_is_not_reported_down_on_a_service_without_channels() {
    if overridden() {
        return;
    }
    let h = home("wa");
    std::fs::write(h.join("host-role"), "mac").unwrap();
    whatsapp_fell_long_ago(&h);
    live_service(&h, "mac", false, true);
    assert!(problems(&h).is_empty(), "{:?}", problems(&h));
    std::fs::write(h.join("host-role"), "principale").unwrap();
    live_service(&h, "principale", true, false);
    assert!(problems(&h).iter().any(|l| l == "WhatsApp scollegato"), "{:?}", problems(&h));
}

/// A live service (pid in `instance.lock`) that wrote no `service-role`: an older binary, channels unknown, red. A
/// `service-role` of a dead pid with no live service is not a service at all: nothing to compare.
#[test]
fn a_live_service_without_service_role_is_red_and_a_dead_one_is_ignored() {
    if overridden() {
        return;
    }
    let h = home("old-binary");
    std::fs::write(h.join("instance.lock"), std::process::id().to_string()).unwrap();
    let p = problems(&h);
    assert!(p.iter().any(|l| l.contains("senza service-role") && l.contains("riavviare")), "{p:?}");
    // a stale file of a service that is gone does not hide the live one
    write_service_role(&h, &ServiceRole { pid: DEAD_PID, role: "tutti".into(), channels: true, relay: false }).unwrap();
    assert!(problems(&h).iter().any(|l| l.contains("senza service-role")), "{:?}", problems(&h));

    let gone = home("gone");
    write_service_role(&gone, &ServiceRole { pid: DEAD_PID, role: "chiuso".into(), channels: false, relay: false }).unwrap();
    assert!(problems(&gone).is_empty(), "{:?}", problems(&gone));
}

fn write_config(h: &Path) {
    // the fake channel points at a closed port: a `mac` service never opens it, a `tutti` one fails to and goes on
    let cfg = serde_json::json!({"channels": {"finto": {"base": "http://127.0.0.1:9/botfinto"}}, "turno": {"cmd": ["true"], "maxSeconds": 5}, "regole": {"dm": {"finto": []}}});
    std::fs::write(h.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
}

/// The real service writes `service-role` at startup and, without channels, removes a `whatsapp-connected` left
/// behind; with channels it leaves the flag to the WhatsApp session.
#[test]
fn the_service_writes_its_role_at_startup_and_drops_a_stale_whatsapp_flag() {
    for (tag, role, channels) in [("svc-mac", "mac", false), ("svc-all", "tutti", true)] {
        let h = home(tag);
        write_config(&h);
        std::fs::write(h.join("host-role"), role).unwrap();
        std::fs::write(h.join("whatsapp-connected"), "").unwrap();
        let mut child = Command::new(BIN)
            .arg("run")
            .env("JARVIS_CHANNELS_HOME", &h)
            .env_remove("JARVIS_HOST_ROLE")
            .env_remove("JARVIS_RELAY_CMD")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let end = Instant::now() + Duration::from_secs(20);
        let mut got = None;
        while Instant::now() < end && got.is_none() {
            got = jarvis_channels::host_role::read_service_role(&h);
            std::thread::sleep(Duration::from_millis(100));
        }
        let flag = h.join("whatsapp-connected").exists();
        let _ = child.kill();
        let _ = child.wait();
        let got = got.unwrap_or_else(|| panic!("{tag}: no service-role written"));
        assert_eq!(got, ServiceRole { pid: child.id(), role: role.into(), channels, relay: false }, "{tag}");
        assert_eq!(flag, channels, "{tag}: the stale flag is removed only without channels");
    }
}

/// The main node hears the Mac through its heartbeat (relay.rs): `send-to _mac` records it and sends nothing. Three
/// hours without one is a line for il proprietario (the hub's diary lives on the Mac), said once, then closed with its own
/// words when the Mac is back. Before any heartbeat, and on any role but `principale`, there is nothing to say.
#[test]
fn the_main_node_says_when_the_mac_has_gone_quiet_and_when_it_is_back() {
    if overridden() {
        return;
    }
    let h = home("mac-quiet");
    std::fs::write(h.join("host-role"), "principale").unwrap();
    let now = jarvis_channels::store::now_ms();
    let quiet = |p: &[String]| p.iter().any(|l| l == health::MAC_SILENT);
    // no heartbeat yet: the Mac has not taken its role, nothing to miss
    assert!(!quiet(&health::problems(&h, now).unwrap()));

    // a heartbeat through the real binary: recorded, nothing queued
    let o = Command::new(BIN).args(["send-to", "_mac", "battito"]).env("JARVIS_CHANNELS_HOME", &h).env_remove("JARVIS_HOST_ROLE").stdin(std::process::Stdio::null()).output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let seen = jarvis_channels::relay::last_heartbeat(&h).expect("heartbeat recorded");
    assert!((seen - now).abs() < 60_000);
    let queued: i64 = rusqlite::Connection::open(h.join("channels.sqlite")).unwrap().query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get(0)).unwrap();
    assert_eq!(queued, 0, "a heartbeat is never a message");
    assert!(!quiet(&health::problems(&h, now).unwrap()));

    // three hours and a bit later: red on the main node, not on a `mac` machine
    let later = seen + health::MAC_SILENT_MS + 60_000;
    assert!(quiet(&health::problems(&h, later).unwrap()));
    std::fs::write(h.join("host-role"), "mac").unwrap();
    assert!(!quiet(&health::problems(&h, later).unwrap()));
    std::fs::write(h.join("host-role"), "principale").unwrap();

    // the job's rounds: said once to il proprietario, not again, then closed with the Mac's own words (not WhatsApp's)
    let mut said = Vec::new();
    let mut diary = |_: &str, _: bool| true;
    assert!(health::round(&h, later, &mut |t| said.push(t.to_string()), &mut diary));
    assert_eq!(said, vec![format!("⚠️ Canali: {}", health::MAC_SILENT)]);
    said.clear();
    assert!(health::round(&h, later + 300_000, &mut |t| said.push(t.to_string()), &mut diary));
    assert!(said.is_empty(), "said again: {said:?}");
    jarvis_channels::relay::record_heartbeat(&h, later + 600_000).unwrap();
    assert!(health::round(&h, later + 600_000, &mut |t| said.push(t.to_string()), &mut diary));
    assert_eq!(said, vec![health::MAC_BACK.to_string()]);
}
