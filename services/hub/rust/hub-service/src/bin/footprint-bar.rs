//! footprint-bar [--bin PATH] [--limit-mb 20] [--port 43336] [--load-minutes M]
//! Without --load-minutes: starts the service empty on a high port, waits for /health, reads its memory, stops it.
//! With --load-minutes M (R4): the service runs M minutes against fake-anthropic under a recorded load (a message
//! every 250 ms, one in two streamed, and the tray's poll of the account API every 60 s), and the physical footprint
//! (`footprint -p`, not `ps rss`) is sampled every 10 s. Exit 0 if the peak stays under the limit, 1 otherwise.
use hub_service::{arg, http, rss_mb};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Physical footprint in MB from footprint(1); falls back to rss where the tool is missing.
fn footprint_mb(pid: u32) -> Option<f64> {
    let out = Command::new("footprint").args(["-p", &pid.to_string()]).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().find(|l| l.contains("Footprint:"))?;
    let rest = line.split("Footprint:").nth(1)?.trim();
    let mut it = rest.split_whitespace();
    let n: f64 = it.next()?.parse().ok()?;
    Some(match it.next()? {
        "KB" => n / 1024.0,
        "MB" => n,
        "GB" => n * 1024.0,
        "B" => n / 1048576.0,
        _ => return None,
    })
    .or_else(|| rss_mb(pid))
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port()).unwrap_or(47998)
}

fn post(port: u16, body: &str) -> bool {
    use std::io::{Read, Write};
    let Ok(mut s) = std::net::TcpStream::connect(("127.0.0.1", port)) else { return false };
    s.set_read_timeout(Some(Duration::from_secs(30))).ok();
    let _ = write!(s, "POST /v1/messages HTTP/1.0\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len());
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).is_ok() && (raw.starts_with(b"HTTP/1.1 200") || raw.starts_with(b"HTTP/1.0 200"))
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let limit: f64 = arg(&args, "--limit-mb").and_then(|v| v.parse().ok()).unwrap_or(20.0);
    let port: u16 = arg(&args, "--port").and_then(|v| v.parse().ok()).unwrap_or(43336);
    let minutes: f64 = arg(&args, "--load-minutes").and_then(|v| v.parse().ok()).unwrap_or(0.0);
    let me = std::env::current_exe().expect("exe");
    let bin = arg(&args, "--bin").unwrap_or_else(|| me.with_file_name("hub-service").to_string_lossy().into_owned());
    let state = std::env::temp_dir().join(format!("hub-footprint-{}", std::process::id()));
    let _ = std::fs::create_dir_all(state.join("accounts"));
    let api = free_port();
    let mut fake = None;
    let mut cmd = Command::new(&bin);
    // as under launchd (plist template): freed large blocks go back to the system, the bar measures what runs live
    cmd.env("MallocLargeCache", "0");
    cmd.args(["--port", &port.to_string(), "--state"]).arg(&state).stderr(Stdio::null());
    if minutes > 0.0 {
        let fp = free_port();
        fake = Command::new(me.with_file_name("fake-anthropic")).args(["--port", &fp.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).spawn().ok();
        let far = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0) + 86_400_000) as u64;
        for (n, t) in [("auto-1", "tok-a"), ("auto-2", "tok-b")] {
            let c = format!(r#"{{"claudeAiOauth":{{"accessToken":"{t}","refreshToken":"rt-ok","expiresAt":{far}}}}}"#);
            let _ = std::fs::write(state.join("accounts").join(format!("{n}.json")), &c);
            let _ = std::fs::write(state.join("accounts").join(format!("{n}.label")), format!("{n}@example.test"));
            if n == "auto-1" {
                let _ = std::fs::write(state.join("active-credentials.json"), &c);
            }
        }
        cmd.args(["--api-alias", &api.to_string(), "--upstream", &format!("http://127.0.0.1:{fp}"), "--oauth-url", &format!("http://127.0.0.1:{fp}/v1/oauth/token")]);
    }
    let mut child = cmd.spawn().unwrap_or_else(|e| {
        eprintln!("{bin}: {e}");
        std::process::exit(1);
    });
    let up = (0..50).any(|_| {
        std::thread::sleep(Duration::from_millis(100));
        http(port, "GET", "/health", None, 2).is_ok_and(|r| r.status == 200)
    });
    let (mut peak, mut sent, mut okn, mut last) = (0.0f64, 0u64, 0u64, None);
    if up && minutes > 0.0 {
        let start = Instant::now();
        let (mut next_poll, mut next_sample) = (start, start);
        while start.elapsed() < Duration::from_secs_f64(minutes * 60.0) {
            let stream = sent % 2 == 0;
            let body = format!(r#"{{"model":"claude-sonnet-4-5","stream":{stream},"messages":[{{"role":"user","content":"load {sent}"}}],"max_tokens":8}}"#);
            sent += 1;
            if post(port, &body) {
                okn += 1;
            }
            if Instant::now() >= next_poll {
                for p in ["/api/profiles", "/api/proxy-status", "/api/settings", "/api/token-usage?limit=50", "/api/activity"] {
                    let _ = http(api, "GET", p, None, 10);
                }
                next_poll += Duration::from_secs(60);
            }
            if Instant::now() >= next_sample {
                if let Some(mb) = footprint_mb(child.id()) {
                    peak = peak.max(mb);
                    last = Some(mb);
                }
                next_sample += Duration::from_secs(10);
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    } else if up {
        std::thread::sleep(Duration::from_millis(300));
        last = footprint_mb(child.id());
        peak = last.unwrap_or(0.0);
    }
    let alive = child.try_wait().ok().flatten().is_none();
    let _ = child.kill();
    let _ = child.wait();
    if let Some(mut f) = fake {
        let _ = f.kill();
        let _ = f.wait();
    }
    let _ = std::fs::remove_dir_all(&state);
    match (up, last) {
        (true, Some(mb)) if peak < limit && alive => {
            if minutes > 0.0 {
                println!("{minutes} min sotto carico: {okn}/{sent} messaggi a buon fine, footprint massimo {peak:.1} MB, finale {mb:.1} MB (limite {limit} MB)");
            } else {
                println!("a vuoto {mb:.1} MB (limite {limit} MB)");
            }
            if minutes > 0.0 && okn != sent {
                std::process::exit(1);
            }
        }
        (true, Some(_)) => {
            println!("footprint massimo {peak:.1} MB, sopra il limite di {limit} MB (vivo: {alive})");
            std::process::exit(1);
        }
        _ => {
            println!("il servizio non è partito");
            std::process::exit(1);
        }
    }
}
