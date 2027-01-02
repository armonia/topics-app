//! What the parity test cannot drive from outside: deadlines of the lock and of
//! the renewal, a cancelled caller, and timing inside one MCP connection.

#[path = "support/access_fakes.rs"]
mod fakes;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use topics_server_native_agent::access::auth::{Auth, Timing};
use topics_server_native_agent::access::cli_user_agent::CliUserAgent;
use topics_server_native_agent::access::Env;
use topics_server_native_agent::mcp::connect_mcp_server;
use topics_server_native_agent::ports::{SecurityCli, SecurityOutput};

fn temp_home(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("topics-access-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join(".claude")).unwrap();
    dir
}

fn creds(home: &Path) -> PathBuf {
    home.join(".claude").join(".credentials.json")
}

fn expired(home: &Path) {
    let doc = json!({ "claudeAiOauth": { "accessToken": "old", "refreshToken": "r0", "expiresAt": 1 } });
    std::fs::write(creds(home), doc.to_string()).unwrap();
}

fn auth(home: &Path, token_url: &str, timing: Timing) -> Auth {
    let vars = HashMap::from([
        ("HOME".to_string(), home.to_string_lossy().into_owned()),
        ("NODE_ENV".to_string(), "test".to_string()),
        ("OAUTH_TOKEN_URL_OVERRIDE".to_string(), token_url.to_string()),
    ]);
    let env = Env::new(move |name| vars.get(name).cloned(), false);
    let agent = Arc::new(CliUserAgent::under(home.to_path_buf()));
    Auth::with_timing(env, agent, Arc::new(fakes::Files), Arc::new(fakes::Security(None)), timing)
}

type Answer = (Duration, u16, Vec<String>);

/// A tiny HTTP server on the loopback: `handler(request body, request number)`
/// says how long to wait, the status and the body chunks.
async fn serve(handler: impl Fn(Value, usize) -> Answer + Send + Sync + 'static) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let count = Arc::new(AtomicUsize::new(0));
    let (counter, handler) = (count.clone(), Arc::new(handler));
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(one(stream, counter.clone(), handler.clone()));
        }
    });
    (url, count)
}

async fn one(mut stream: TcpStream, count: Arc<AtomicUsize>, handler: Arc<impl Fn(Value, usize) -> Answer>) {
    let mut data = Vec::new();
    let mut chunk = [0u8; 4096];
    let body = loop {
        let n = stream.read(&mut chunk).await.unwrap_or(0);
        if n == 0 {
            return;
        }
        data.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&data);
        let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
        let lower = head.to_ascii_lowercase();
        let length = lower.lines().find_map(|l| l.strip_prefix("content-length:")?.trim().parse::<usize>().ok());
        if body.len() >= length.unwrap_or(0) {
            break serde_json::from_str(body).unwrap_or(Value::Null);
        }
    };
    let number = count.fetch_add(1, Ordering::SeqCst) + 1;
    let (delay, status, chunks) = handler(body, number);
    tokio::time::sleep(delay).await;
    let kind = if chunks.len() > 1 { "text/event-stream" } else { "application/json" };
    let head = format!("HTTP/1.1 {status} X\r\ncontent-type: {kind}\r\nmcp-session-id: s{number}\r\nconnection: close\r\n\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    for part in chunks {
        let _ = stream.write_all(part.as_bytes()).await;
        let _ = stream.flush().await;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn token_answer(delay: Duration) -> Answer {
    (delay, 200, vec![json!({ "access_token": "new", "refresh_token": "r1", "expires_in": 28800 }).to_string()])
}

fn short() -> Timing {
    Timing { lock_timeout: Duration::from_millis(150), lock_retry: Duration::from_millis(10), ..Timing::default() }
}

#[tokio::test]
async fn a_lock_timeout_neither_renews_nor_releases_the_owners_lock() {
    let home = temp_home("lock-timeout");
    expired(&home);
    let (url, asked) = serve(|_, _| token_answer(Duration::ZERO)).await;
    let lock = format!("{}.lock", creds(&home).display());
    let owner = json!({ "pid": 1, "at": topics_server_core::js::now_ms() }).to_string();
    std::fs::write(&lock, &owner).unwrap();
    let error = auth(&home, &url, short()).access_token().await.unwrap_err();
    assert!(error.to_string().starts_with("OAUTH_REFRESH_LOCK_TIMEOUT"));
    assert_eq!(asked.load(Ordering::SeqCst), 0);
    assert_eq!(std::fs::read_to_string(&lock).unwrap(), owner);
}

#[tokio::test]
async fn a_renewal_finished_while_waiting_is_reused_even_after_the_timeout() {
    let home = temp_home("lock-reuse");
    expired(&home);
    let (url, asked) = serve(|_, _| token_answer(Duration::ZERO)).await;
    std::fs::write(format!("{}.lock", creds(&home).display()), json!({ "pid": 1, "at": topics_server_core::js::now_ms() }).to_string()).unwrap();
    let file = creds(&home);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let doc = json!({ "claudeAiOauth": { "accessToken": "theirs", "refreshToken": "r9", "expiresAt": 9_000_000_000_000u64 } });
        std::fs::write(file, doc.to_string()).unwrap();
    });
    assert_eq!(auth(&home, &url, short()).access_token().await.unwrap().as_deref(), Some("theirs"));
    assert_eq!(asked.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_stalled_token_endpoint_is_abandoned_and_the_lock_released() {
    let home = temp_home("stalled");
    expired(&home);
    let (url, _) = serve(|_, _| token_answer(Duration::from_secs(5))).await;
    let timing = Timing { refresh_timeout: Duration::from_millis(200), ..Timing::default() };
    assert!(auth(&home, &url, timing).access_token().await.is_err());
    assert!(!Path::new(&format!("{}.lock", creds(&home).display())).exists());
}

#[tokio::test]
async fn a_cancelled_turn_does_not_lose_the_rotated_pair() {
    let home = temp_home("cancelled");
    expired(&home);
    let (url, _) = serve(|_, _| token_answer(Duration::from_millis(300))).await;
    let auth = auth(&home, &url, Timing::default());
    assert!(tokio::time::timeout(Duration::from_millis(100), auth.access_token()).await.is_err());
    tokio::time::sleep(Duration::from_millis(600)).await;
    let saved = std::fs::read_to_string(creds(&home)).unwrap();
    assert!(saved.contains("\"r1\""), "the new pair must be on disk");
    assert!(!Path::new(&format!("{}.lock", creds(&home).display())).exists());
}

fn result(body: &Value, value: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": body["id"], "result": value }).to_string()
}

/// @covers MCPSRV-06, MCPSRV-07
#[tokio::test]
async fn calls_that_find_the_session_dead_share_one_handshake_and_sse_survives_split_crlf() {
    let handshakes = Arc::new(AtomicUsize::new(0));
    let counter = handshakes.clone();
    let (url, _) = serve(move |body, _| match body["method"].as_str() {
        Some("initialize") => {
            counter.fetch_add(1, Ordering::SeqCst);
            (Duration::from_millis(50), 200, vec![result(&body, json!({ "capabilities": {} }))])
        }
        Some("tools/call") if counter.load(Ordering::SeqCst) == 1 => (Duration::ZERO, 404, vec!["Session not found".into()]),
        // The CRLF pairs are cut between two writes.
        Some("tools/call") => (
            Duration::ZERO,
            200,
            vec!["data: ".into(), result(&body, json!({ "content": "ok" })) + "\r", "\n\r".into(), "\n".into()],
        ),
        _ => (Duration::ZERO, 202, vec![String::new()]),
    })
    .await;
    let conn = connect_mcp_server("h", &json!({ "url": url }), None, &fakes::ChildEnv).await.unwrap();
    let args = serde_json::Map::new();
    let calls = (0..5).map(|_| conn.call_tool("t", &args, None));
    for answer in futures_util::future::join_all(calls).await {
        assert_eq!(answer.unwrap().content, "ok");
    }
    assert_eq!(handshakes.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_credentials_file_is_never_wider_than_owner_only() {
    let home = temp_home("mode");
    expired(&home);
    let (url, _) = serve(|_, _| token_answer(Duration::ZERO)).await;
    auth(&home, &url, Timing::default()).access_token().await.unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(creds(&home)).unwrap().permissions().mode() & 0o777, 0o600);
    }
}

/// MP-AUTH-02: twenty turns ask `security` once per lookup, and again after a 401
/// or once the Keychain database moved.
#[tokio::test]
async fn the_keychain_is_asked_again_only_when_it_changes_or_after_a_401() {
    struct Keychain {
        asked: AtomicUsize,
        token: std::sync::Mutex<String>,
    }
    #[async_trait::async_trait]
    impl SecurityCli for Keychain {
        fn run_sync(&self, _: &[String]) -> SecurityOutput {
            self.asked.fetch_add(1, Ordering::SeqCst);
            let token = self.token.lock().unwrap().clone();
            let doc = json!({ "claudeAiOauth": { "accessToken": token, "refreshToken": "r", "expiresAt": 9_000_000_000_000u64 } });
            SecurityOutput { status: Some(0), stdout: doc.to_string(), stderr: String::new() }
        }
        fn run_sync_with_input(&self, _: &[String], _: &str) -> SecurityOutput {
            SecurityOutput::default()
        }
        async fn run(&self, args: &[String]) -> SecurityOutput {
            self.run_sync(args)
        }
    }

    let home = temp_home("keychain-cache");
    let db = home.join("Library").join("Keychains").join("login.keychain-db");
    std::fs::create_dir_all(db.parent().unwrap()).unwrap();
    let settle = |content: &str, at: u64| {
        std::fs::write(&db, content).unwrap();
        let file = std::fs::OpenOptions::new().write(true).open(&db).unwrap();
        file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(at)).unwrap();
    };
    settle("v1", 1_000);
    let vars = HashMap::from([("HOME".to_string(), home.to_string_lossy().into_owned()), ("USER".to_string(), "me".to_string())]);
    let env = Env::new(move |name| vars.get(name).cloned(), true);
    let keychain = Arc::new(Keychain { asked: AtomicUsize::new(0), token: std::sync::Mutex::new("one".into()) });
    let auth = Auth::new(env, Arc::new(CliUserAgent::under(home.clone())), Arc::new(fakes::Files), keychain.clone());
    auth.set_keychain_probe(|| Some(true));

    for _ in 0..20 {
        assert_eq!(auth.access_token().await.unwrap().as_deref(), Some("one"));
    }
    // Two lookups: the login user's item and the service alone.
    assert_eq!(keychain.asked.load(Ordering::SeqCst), 2);

    *keychain.token.lock().unwrap() = "two".into();
    assert_eq!(auth.recover_after_401("one").await.unwrap().as_deref(), Some("two"));
    assert_eq!(keychain.asked.load(Ordering::SeqCst), 4);

    *keychain.token.lock().unwrap() = "three".into();
    settle("v2+", 2_000);
    assert_eq!(auth.access_token().await.unwrap().as_deref(), Some("three"));
    assert_eq!(keychain.asked.load(Ordering::SeqCst), 6);
}

/// MP-AUTH-02: a warm copy, then the Keychain locks, then the pair runs out.
/// Nothing is renewed from there and `security` is never started.
#[tokio::test]
async fn a_locked_keychain_is_neither_asked_nor_renewed_from() {
    static OPEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);
    struct Keychain {
        asked: AtomicUsize,
        expires_at: i64,
    }
    impl Keychain {
        fn answer(&self) -> SecurityOutput {
            self.asked.fetch_add(1, Ordering::SeqCst);
            let doc = json!({ "claudeAiOauth": { "accessToken": "held", "refreshToken": "r0", "expiresAt": self.expires_at } });
            SecurityOutput { status: Some(0), stdout: doc.to_string(), stderr: String::new() }
        }
    }
    #[async_trait::async_trait]
    impl SecurityCli for Keychain {
        fn run_sync(&self, _: &[String]) -> SecurityOutput {
            self.answer()
        }
        fn run_sync_with_input(&self, _: &[String], _: &str) -> SecurityOutput {
            self.answer()
        }
        async fn run(&self, _: &[String]) -> SecurityOutput {
            self.answer()
        }
    }

    // Inside the renewal margin, then past expiry.
    for (name, left_ms, expected) in [("locked-expiring", 60_000, Some("held")), ("locked-expired", -60_000, None)] {
        OPEN.store(true, Ordering::SeqCst);
        let home = temp_home(name);
        let db = home.join("Library").join("Keychains").join("login.keychain-db");
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        std::fs::write(&db, "v1").unwrap();
        let file = std::fs::OpenOptions::new().write(true).open(&db).unwrap();
        file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_000)).unwrap();
        let (url, renewals) = serve(|_, _| token_answer(Duration::ZERO)).await;
        let vars = HashMap::from([
            ("HOME".to_string(), home.to_string_lossy().into_owned()),
            ("USER".to_string(), "me".to_string()),
            ("OAUTH_TOKEN_URL_OVERRIDE".to_string(), url),
        ]);
        let env = Env::new(move |name| vars.get(name).cloned(), true);
        let keychain = Arc::new(Keychain { asked: AtomicUsize::new(0), expires_at: topics_server_core::js::now_ms() + left_ms });
        let auth = Auth::new(env, Arc::new(CliUserAgent::under(home.clone())), Arc::new(fakes::Files), keychain.clone());
        auth.set_keychain_probe(|| Some(OPEN.load(Ordering::SeqCst)));
        // Warm the copy in memory while unlocked, without renewing.
        assert!(auth.read_credentials_off_loop().await.is_some());
        let warm = keychain.asked.load(Ordering::SeqCst);

        OPEN.store(false, Ordering::SeqCst);
        match expected {
            Some(token) => assert_eq!(auth.access_token().await.unwrap().as_deref(), Some(token)),
            None => assert!(auth.access_token().await.unwrap_err().to_string().starts_with("OAUTH_KEYCHAIN_LOCKED")),
        }
        assert_eq!(auth.recover_after_401("held").await.unwrap(), None);
        assert!(auth.write_credentials(topics_server_native_agent::access::auth::KEYCHAIN_SOURCE, &Default::default()).is_err());
        assert_eq!(keychain.asked.load(Ordering::SeqCst), warm);
        assert_eq!(renewals.load(Ordering::SeqCst), 0);
    }
}

/// MP-AUTH-02: a server just started holds no copy of the locked Keychain and
/// finds the same pair mirrored in `~/.jcode/auth.json`.
#[tokio::test]
async fn a_fresh_server_never_renews_the_mirrored_pair_while_the_keychain_is_locked() {
    static LOCKED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);
    let (url, renewals) = serve(|_, _| token_answer(Duration::ZERO)).await;
    let start = |home: &Path, left_ms: i64, darwin: bool| {
        let mirror = home.join(".jcode").join("auth.json");
        std::fs::create_dir_all(mirror.parent().unwrap()).unwrap();
        let expires = topics_server_core::js::now_ms() + left_ms;
        std::fs::write(&mirror, json!({ "anthropic_accounts": [{ "access": "held", "refresh": "r0", "expires": expires }] }).to_string()).unwrap();
        let vars = HashMap::from([
            ("HOME".to_string(), home.to_string_lossy().into_owned()),
            ("USER".to_string(), "me".to_string()),
            ("OAUTH_TOKEN_URL_OVERRIDE".to_string(), url.clone()),
        ]);
        let env = Env::new(move |name| vars.get(name).cloned(), darwin);
        let auth = Auth::new(env, Arc::new(CliUserAgent::under(home.to_path_buf())), Arc::new(fakes::Files), Arc::new(fakes::Security(None)));
        auth.set_keychain_probe(|| Some(!LOCKED.load(Ordering::SeqCst)));
        (auth, mirror)
    };
    let holds = |mirror: &Path, refresh: &str| std::fs::read_to_string(mirror).unwrap().contains(&format!("\"{refresh}\""));

    for (name, left_ms, expected) in [("mirror-expiring", 60_000, Some("held")), ("mirror-expired", -60_000, None)] {
        let (auth, mirror) = start(&temp_home(name), left_ms, true);
        let token = auth.access_token().await;
        assert_eq!(renewals.load(Ordering::SeqCst), 0);
        match expected {
            Some(token_held) => assert_eq!(token.unwrap().as_deref(), Some(token_held)),
            None => assert!(token.unwrap_err().to_string().starts_with("OAUTH_KEYCHAIN_LOCKED")),
        }
        assert_eq!(auth.recover_after_401("held").await.unwrap(), None);
        assert_eq!(renewals.load(Ordering::SeqCst), 0);
        assert!(holds(&mirror, "r0"));
    }

    // It locks while the renewal waits for the file lock.
    LOCKED.store(false, Ordering::SeqCst);
    let (auth, mirror) = start(&temp_home("mirror-waiting"), -60_000, true);
    let lock = format!("{}.lock", mirror.display());
    std::fs::write(&lock, json!({ "pid": 1, "at": topics_server_core::js::now_ms() }).to_string()).unwrap();
    let release = async {
        tokio::time::sleep(Duration::from_millis(150)).await;
        LOCKED.store(true, Ordering::SeqCst);
        std::fs::remove_file(&lock).unwrap();
    };
    let (token, ()) = tokio::join!(auth.access_token(), release);
    assert!(token.unwrap_err().to_string().starts_with("OAUTH_KEYCHAIN_LOCKED"));
    assert_eq!(renewals.load(Ordering::SeqCst), 0);

    // Where there is no Keychain (Linux, cloud, a node) the file is renewed as before.
    let (auth, mirror) = start(&temp_home("mirror-no-keychain"), -60_000, false);
    assert_eq!(auth.access_token().await.unwrap().as_deref(), Some("new"));
    assert_eq!(renewals.load(Ordering::SeqCst), 1);
    assert!(holds(&mirror, "r1"));
}
