//! A command left running while the computer changed time zone, or the clock its season. In a
//! file of its own: it moves the time zone of the whole process.
#![cfg(unix)]

use std::process::{Child, Command};
use std::sync::Arc;

use topics_server_core::js;
use topics_server_fleet::api::commands::*;
use topics_server_fleet::ports::commands::fake::FakeHost;

/// What a server in `zone` wrote of a process: the date `ps` told it there.
fn date_in(zone: &str, pid: u32) -> String {
    let out = Command::new("ps").args(["-o", "lstart=", "-p", &pid.to_string()]).env("LC_ALL", "C").env("TZ", zone).output().expect("ps");
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// Whether the server that starts now takes back the command an earlier one left in its registry.
fn taken_back(name: &str, child: &Child, date: &str, started_at: &str) -> bool {
    let dir = std::env::temp_dir().join(format!("fleet-zone-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let host = Arc::new(FakeHost::default());
    let earlier = Commands::new(host.clone(), dir.clone());
    earlier.insert_running(ScriptProcess {
        process_id: "left".into(),
        pid: Some(i64::from(child.id())),
        pid_lstart: Some(date.into()),
        started_at: started_at.into(),
        ..Default::default()
    });
    earlier.save_state();
    earlier.flush_state();
    let next = Commands::new(host, dir.clone());
    next.load_registry();
    let rows = next.running_rows();
    let _ = std::fs::remove_dir_all(&dir);
    // It is known by what no zone moves from here on.
    assert!(rows.iter().all(|row| row.pid_lstart.as_deref().is_some_and(|mark| !mark.contains(' '))), "{name}: {rows:?}");
    !rows.is_empty()
}

/// @covers PROC-CLOCK-02
#[test]
fn a_command_is_still_ours_in_another_time_zone() {
    std::env::set_var("TZ", "America/New_York");
    std::env::set_var("LC_ALL", "C");
    let started_at = js::iso_time(js::now_ms());
    let mut child = Command::new("sleep").arg("60").spawn().expect("sleep");
    let pid = child.id();
    let take = |name: &str, date: &str, at: &str| taken_back(name, &child, date, at);
    let found = [
        ("same", take("same", &date_in("America/New_York", pid), &started_at), true),
        ("rome", take("rome", &date_in("Europe/Rome", pid), &started_at), true),
        // New York an hour later: the same place in the other season.
        ("summer", take("summer", &date_in("EDT4", pid), &started_at), true),
        ("half-hour", take("half-hour", &date_in("Asia/Kolkata", pid), &started_at), true),
        // Another process: it did not start when the command did, or not at that second.
        ("another-time", take("another-time", &date_in("Europe/Rome", pid), "2026-01-01T00:00:00.000Z"), false),
        ("another-second", take("another-second", "Fri Jan  2 10:07:13 2026", &started_at), false),
    ];
    child.kill().expect("killed");
    child.wait().expect("reaped");
    let wrong: Vec<_> = found.iter().filter(|(_, got, wanted)| got != wanted).map(|(name, ..)| *name).collect();
    assert!(wrong.is_empty(), "wrong: {wrong:?}");
}
