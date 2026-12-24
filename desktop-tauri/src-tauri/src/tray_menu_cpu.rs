//! CPU of every process on the computer (100 = one core), by pid, for the menu's process table.
//!
//! The service reads it (`/api/mac/cpu`): started from here, `ps` runs with this app's background
//! priority and can stay half started for seconds on a loaded Mac, stalling every program that lists
//! processes. Reading it in this process is no way out: libproc refuses other users' processes
//! (WindowServer, root's), which `ps`, setuid root, answers for.

use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;

type Cpu = HashMap<u32, f64>;

/// The last answer of the service: a slow or failed read must not blank the CPU column.
static LAST: Mutex<Option<Cpu>> = Mutex::new(None);

pub(crate) fn cpu_by_pid(base: &str) -> Cpu {
    from_service(base, &LAST)
}

fn from_service(base: &str, last: &Mutex<Option<Cpu>>) -> Cpu {
    let fresh = match crate::tray_quota::http_reply(base, "/api/mac/cpu") {
        // A service older than this app: the old read keeps the numbers in the table.
        Some((404, _)) => return local_ps(),
        reply => reply.filter(|r| r.0 == 200).and_then(|r| parse_reply(&r.1)),
    };
    let mut slot = last.lock().unwrap_or_else(|e| e.into_inner());
    if fresh.is_some() {
        *slot = fresh;
    }
    slot.clone().unwrap_or_default()
}

fn parse_reply(body: &[u8]) -> Option<Cpu> {
    let v: Value = serde_json::from_slice(body).ok()?;
    Some(v.get("cpu")?.as_object()?.iter().filter_map(|(pid, c)| Some((pid.parse().ok()?, c.as_f64()?))).collect())
}

fn local_ps() -> Cpu {
    let Ok(out) = std::process::Command::new("ps").args(["-A", "-o", "pid=,pcpu="]).output() else { return Default::default() };
    parse_ps(&String::from_utf8_lossy(&out.stdout))
}

pub(crate) fn parse_ps(text: &str) -> Cpu {
    text.lines().filter_map(|l| {
        let mut f = l.split_whitespace();
        Some((f.next()?.parse().ok()?, f.next()?.replace(',', ".").parse().ok()?))
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    const ANSWER: &str = r#"{"cpu":{"4000000000":12.5}}"#;

    /// A fake service: the census, `/api/mac/cpu` answering `status`, nothing else.
    fn service(status: &'static str) -> String {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for c in l.incoming() {
                let Ok(mut c) = c else { continue };
                // Up to the blank line: `http_reply` writes the request in pieces, and one
                // `read` may see only `GET `.
                let (mut got, mut buf) = (Vec::new(), [0u8; 512]);
                while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                    match c.read(&mut buf) {
                        Ok(k) if k > 0 => got.extend_from_slice(&buf[..k]),
                        _ => break,
                    }
                }
                let request = String::from_utf8_lossy(&got);
                let (status, body) = match request.split_whitespace().nth(1) {
                    Some("/api/mac/cpu") => (status, ANSWER),
                    Some("/api/mac/procs") => ("200 OK", r#"{"units":[]}"#),
                    _ => ("404 Not Found", "{}"),
                };
                let _ = c.write_all(format!("HTTP/1.0 {status}\r\n\r\n{body}").as_bytes());
            }
        });
        base
    }

    /// Goes red when the menu starts its own `ps` again: a local read cannot know this pid.
    #[test]
    fn the_menu_snapshot_takes_the_cpu_from_the_service() {
        let snap = crate::tray_menu::Snapshot::fetch(&service("200 OK"), None);
        assert_eq!(snap.cpu, HashMap::from([(4_000_000_000, 12.5)]));
    }

    /// Unix only: there is no `ps` on Windows, and the tray menu that asks is macOS only.
    #[cfg(unix)]
    #[test]
    fn a_service_without_the_route_keeps_the_old_read() {
        let cpu = from_service(&service("404 Not Found"), &Mutex::new(None));
        assert!(cpu.contains_key(&std::process::id()));
    }

    #[test]
    fn a_failed_read_keeps_the_last_numbers() {
        let last = Mutex::new(None);
        let good = from_service(&service("200 OK"), &last);
        // Not just equal to each other below: two empty reads are equal too.
        assert_eq!(good, HashMap::from([(4_000_000_000, 12.5)]));
        assert_eq!(from_service(&service("500 Internal Server Error"), &last), good);
        assert_eq!(from_service("http://127.0.0.1:1", &last), good);
    }
}
