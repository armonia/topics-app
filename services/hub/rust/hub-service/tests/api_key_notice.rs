//! Subscriptions exhausted -> the API key answers and exactly one "Ti aspetta" write goes out per 30-minute window.
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct Proc(Child);
impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port()).unwrap()
}

fn wait_up(port: u16) {
    for _ in 0..100 {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("port {port} did not come up");
}

fn post_messages(port: u16) -> String {
    let body = r#"{"model":"m","messages":[{"role":"user","content":"x"}],"max_tokens":8}"#;
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(s, "POST /v1/messages HTTP/1.0\r\nhost: x\r\ncontent-type: application/json\r\nuser-agent: probe-caller\r\ncontent-length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    out
}

fn write(p: &Path, v: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, v).unwrap();
}

/// A stand-in for the hub: records every POST body it receives.
fn fake_hub(seen: Arc<Mutex<Vec<String>>>, fail: Arc<std::sync::atomic::AtomicBool>) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for c in l.incoming().flatten() {
            let mut c = c;
            let mut buf = vec![0u8; 16384];
            let mut got = 0;
            loop {
                let n = c.read(&mut buf[got..]).unwrap_or(0);
                got += n;
                let t = String::from_utf8_lossy(&buf[..got]).into_owned();
                if let Some((h, b)) = t.split_once("\r\n\r\n") {
                    let want = h.to_lowercase().split("content-length:").nth(1).and_then(|x| x.lines().next()).and_then(|x| x.trim().parse::<usize>().ok()).unwrap_or(0);
                    if b.len() >= want {
                        seen.lock().unwrap().push(b.to_string());
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let st = if fail.load(std::sync::atomic::Ordering::SeqCst) { "500 Internal Server Error" } else { "200 OK" };
            let _ = c.write_all(format!("HTTP/1.1 {st}\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}").as_bytes());
        }
    });
    port
}

struct Rig {
    port: u16,
    seen: Arc<Mutex<Vec<String>>>,
    fail: Arc<std::sync::atomic::AtomicBool>,
    tmp: std::path::PathBuf,
    _procs: Vec<Proc>,
}

/// Spawns fake-anthropic, a fake hub and hub-service with the only OAuth account limited, so the key answers.
fn rig(name: &str, window_ms: Option<u64>) -> Rig {
    let tmp = std::env::temp_dir().join(format!("api-key-notice-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let fake = free_port();
    let f = Proc(Command::new(env!("CARGO_BIN_EXE_fake-anthropic")).args(["--port", &fake.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap());
    wait_up(fake);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hub = fake_hub(seen.clone(), fail.clone());
    let far = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + 86_400_000;
    let creds = format!(r#"{{"claudeAiOauth":{{"accessToken":"tok-limited-x","refreshToken":"rt-ok","expiresAt":{far},"scopes":["user:inference"],"subscriptionType":"max","rateLimitTier":"default_claude_max_20x"}}}}"#);
    write(&tmp.join("accounts/auto-1.json"), &creds);
    write(&tmp.join("active-credentials.json"), &creds);
    write(&tmp.join("config.json"), r#"{"usageCapHoldMin":0}"#);
    write(&tmp.join("account-state.json"), "{}");
    write(&tmp.join("api-accounts.json"), r#"[{"name":"spare-key","service":"s","account":"good","priority":1}]"#);
    write(&tmp.join("api-keys.json"), r#"{"s/good":"key-good-1"}"#);
    let port = free_port();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_hub-service"));
    cmd.args(["--port", &port.to_string(), "--state"])
        .arg(&tmp)
        .args(["--upstream", &format!("http://127.0.0.1:{fake}"), "--oauth-url", &format!("http://127.0.0.1:{fake}/v1/oauth/token")])
        .args(["--attesa-url", &format!("http://127.0.0.1:{hub}/api/attesa")])
        .stderr(Stdio::null());
    if let Some(w) = window_ms {
        cmd.env("HUB_SERVICE_NOTICE_WINDOW_MS", w.to_string());
    }
    let s = Proc(cmd.spawn().unwrap());
    wait_up(port);
    // The first request teaches the service that the account is limited; the key serves from then on.
    let _ = post_messages(port);
    std::thread::sleep(Duration::from_millis(400));
    seen.lock().unwrap().clear();
    Rig { port, seen, fail, tmp, _procs: vec![f, s] }
}

impl Rig {
    fn serve(&self) {
        // a 503 «upstream temporarily unreachable» (retry-after: 1) is the fake not answering on a loaded Mac:
        // the client retries it, as Claude Code does
        let mut r = post_messages(self.port);
        for _ in 0..3 {
            if !r.lines().next().unwrap_or("").contains(" 503") {
                break;
            }
            std::thread::sleep(Duration::from_secs(1));
            r = post_messages(self.port);
        }
        assert!(r.lines().next().unwrap_or("").contains(" 200"), "served by the key: {r}");
        std::thread::sleep(Duration::from_millis(500));
    }
    fn writes(&self) -> Vec<String> {
        self.seen.lock().unwrap().clone()
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.tmp);
    }
}

#[test]
fn api_key_spend_reaches_ti_aspetta_once_per_window() {
    let r = rig("once", None);
    r.serve();
    r.serve();
    let got = r.writes();
    assert_eq!(got.len(), 1, "one write for several requests in the window: {got:?}");
    let v: serde_json::Value = serde_json::from_str(&got[0]).unwrap();
    assert_eq!(v["tipo"], "spesa");
    assert_eq!(v["key"], "api-key-fallback");
    let why = v["why"].as_str().unwrap();
    assert!(why.contains("spare-key") && why.contains("probe-caller"), "{why}");
}

#[test]
fn failed_post_is_retried_by_the_next_request() {
    let r = rig("retry", None);
    r.fail.store(true, std::sync::atomic::Ordering::SeqCst);
    r.serve();
    assert_eq!(r.writes().len(), 1, "the failed attempt reached the hub");
    r.fail.store(false, std::sync::atomic::Ordering::SeqCst);
    r.serve();
    assert_eq!(r.writes().len(), 2, "the window did not start on a failure: the next request retried");
    r.serve();
    assert_eq!(r.writes().len(), 2, "after the accepted write the window holds");
}

#[test]
fn expired_window_writes_again() {
    let r = rig("expired", Some(1500));
    r.serve();
    assert_eq!(r.writes().len(), 1);
    r.serve();
    assert_eq!(r.writes().len(), 1, "still inside the window");
    std::thread::sleep(Duration::from_millis(1600));
    r.serve();
    assert_eq!(r.writes().len(), 2, "window expired: a new write");
}
