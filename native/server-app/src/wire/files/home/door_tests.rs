//! The door of the home files, asked through the server's own routes: what an
//! agent on this computer can copy (the loopback socket, the mark of the
//! interface) opens nothing, and only a request the app signed gives a grant.
//!
//! @covers HOME-FILE-05

use std::net::{IpAddr, Ipv4Addr};

use axum::http::Request;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use topics_server_core::{Caller, Role};
use topics_server_system_around::security::person_key::PersonKeys;
use tower::ServiceExt;

use super::*;

const UNLOCK: &str = "/api/home-files/unlock";
/// What each kind of agent credential looks like on the wire.
const CREDENTIALS: [&str; 5] = ["authorization", "x-daemon-token", "x-gateway-token", "x-agent-token", "x-topics-session-token"];

type Sent<'a> = Vec<(&'a str, String)>;

struct Bench {
    app: Arc<App>,
    router: Router,
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.app.ctx.home);
    }
}

fn bench(name: &str) -> Bench {
    let app = crate::wire::nodes::test_app(&format!("home-door-{name}"));
    // A key store of this test: no anchor, the key is the file of its own home.
    app.services.put(Arc::new(PersonKeys::new(app.ctx.home.clone(), None, None)));
    std::fs::write(app.ctx.home.join("notes.txt"), "hello").expect("a file of the person");
    let router = app.router().with_state(app.ctx.clone());
    Bench { app, router }
}

fn app_key() -> SigningKey {
    SigningKey::from_bytes(&[7; 32])
}

fn enroll(app: &Arc<App>, key: &SigningKey) {
    let raw = base64::engine::general_purpose::STANDARD.encode(key.verifying_key().to_bytes());
    std::fs::write(app.ctx.home.join("person-key.pub"), raw).expect("the key of the app");
}

/// The mark any local process can write.
fn mark() -> Sent<'static> {
    vec![("x-topics-action-origin", "interface".into())]
}

/// The mark and a signature over `POST unlock` with the body `{}`.
fn signed(key: &SigningKey) -> Sent<'static> {
    let (at, nonce) = (now_ms(), random()[..32].to_string());
    let digest: String = Sha256::digest(b"{}").iter().map(|b| format!("{b:02x}")).collect();
    let signature = key.sign(format!("v2\nPOST\n{UNLOCK}\n{digest}\n{at}\n{nonce}").as_bytes());
    let mut sent = mark();
    sent.push(("x-topics-person-signature", format!("{at}.{nonce}.{}", base64::engine::general_purpose::STANDARD.encode(signature.to_bytes()))));
    sent
}

fn with<'a>(mut sent: Sent<'a>, name: &'a str, value: &str) -> Sent<'a> {
    sent.push((name, value.into()));
    sent
}

impl Bench {
    async fn from(&self, address: IpAddr, via_tunnel: bool, method: &str, uri: &str, sent: &Sent<'_>, body: Value) -> (u16, Value) {
        let mut request = Request::builder().method(method).uri(uri).header("content-type", "application/json");
        for (name, value) in sent {
            request = request.header(*name, value);
        }
        let mut request = request.body(Body::from(body.to_string())).expect("request");
        request.extensions_mut().insert(Caller { role: Some(Role::Owner), address, via_tunnel, ..Caller::unknown() });
        let answer = self.router.clone().oneshot(request).await.expect("an answer");
        let status = answer.status().as_u16();
        let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await.expect("body");
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn ask(&self, method: &str, uri: &str, sent: &Sent<'_>, body: Value) -> (u16, Value) {
        self.from(IpAddr::V4(Ipv4Addr::LOCALHOST), false, method, uri, sent, body).await
    }

    async fn refusal(&self, method: &str, uri: &str, sent: &Sent<'_>, body: Value) -> (u16, String) {
        let (status, said) = self.ask(method, uri, sent, body).await;
        (status, said["code"].as_str().unwrap_or_default().to_string())
    }

    fn home(&self) -> String {
        self.app.ctx.home.to_string_lossy().into_owned()
    }

    fn list(&self) -> String {
        format!("/api/home-files/list?path={}", self.home())
    }

    async fn unlock(&self) -> String {
        let (status, said) = self.ask("POST", UNLOCK, &signed(&app_key()), json!({})).await;
        assert_eq!(status, 200, "{said}");
        said["grant"].as_str().expect("a grant").to_string()
    }
}

fn locked() -> (u16, String) {
    (403, "home_files_locked".into())
}

fn person_only() -> (u16, String) {
    (403, "person_only".into())
}

#[tokio::test(flavor = "multi_thread")]
async fn the_socket_and_the_mark_of_the_app_open_no_route() {
    let b = bench("mark");
    enroll(&b.app, &app_key());
    let notes = format!("{}/notes.txt", b.home());
    let routes = [
        ("GET", b.list(), json!({})),
        ("GET", format!("/api/home-files/content?path={notes}"), json!({})),
        ("GET", format!("/api/home-files/raw?path={notes}"), json!({})),
        ("GET", format!("/api/home-files/thumbnail?path={notes}"), json!({})),
        ("GET", format!("/api/home-files/aside?path={notes}&id=0a1b2c3d"), json!({})),
        ("GET", format!("/api/home-files/search?q=notes&path={}", b.home()), json!({})),
        ("PUT", "/api/home-files/content".into(), json!({ "path": notes, "content": "taken", "version": "x" })),
        ("POST", "/api/home-files/drop-aside".into(), json!({ "path": notes, "id": "0a1b2c3d" })),
        ("POST", "/api/home-files/create".into(), json!({ "path": format!("{}/new.txt", b.home()), "kind": "file" })),
        ("POST", "/api/home-files/move".into(), json!({ "from": notes, "to": format!("{}/moved.txt", b.home()) })),
        ("POST", "/api/home-files/copy".into(), json!({ "from": notes, "to": format!("{}/copy.txt", b.home()) })),
        ("POST", "/api/home-files/trash".into(), json!({ "paths": [notes] })),
        ("POST", "/api/home-files/restore".into(), json!({ "ids": ["x"] })),
        ("POST", "/api/home-files/reveal".into(), json!({ "path": b.home() })),
        ("POST", "/api/home-files/permission-panel".into(), json!({ "panel": "files" })),
        ("POST", "/api/home-files/lock".into(), json!({})),
        // A route nobody wrote is behind the same door.
        ("GET", "/api/home-files/made-up".into(), json!({})),
    ];
    for (method, uri, body) in &routes {
        for sent in [mark(), with(mark(), GRANT_HEADER, "made-up"), with(mark(), CREDENTIALS[4], "an-agent")] {
            assert_eq!(b.refusal(method, uri, &sent, body.clone()).await, locked(), "{method} {uri}");
        }
    }
    assert_eq!(std::fs::read_to_string(&notes).expect("untouched"), "hello");
    for made in ["new.txt", "moved.txt", "copy.txt"] {
        assert!(!b.app.ctx.home.join(made).exists(), "{made}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_a_request_signed_by_the_key_of_the_app_unlocks() {
    let b = bench("signature");
    // An installation with no key yet: nothing stands in for the signature.
    assert_eq!(b.refusal("POST", UNLOCK, &mark(), json!({})).await, person_only(), "no key, the mark alone");
    assert_eq!(b.refusal("POST", UNLOCK, &signed(&app_key()), json!({})).await, person_only(), "no key registered");

    enroll(&b.app, &app_key());
    assert_eq!(b.refusal("POST", UNLOCK, &mark(), json!({})).await, person_only(), "the mark alone");
    assert_eq!(b.refusal("POST", UNLOCK, &signed(&SigningKey::from_bytes(&[8; 32])), json!({})).await, person_only(), "another key");
    assert_eq!(b.refusal("POST", UNLOCK, &signed(&app_key()), json!({ "x": 1 })).await, person_only(), "a signature over another body");
    for name in CREDENTIALS {
        let sent = with(signed(&app_key()), name, "an-agent");
        assert_eq!(b.refusal("POST", UNLOCK, &sent, json!({})).await, person_only(), "signed, beside {name}");
    }
    // Away from this machine even the signature of the app is not enough.
    for (address, tunnel) in [(IpAddr::from([192, 168, 1, 7]), false), (IpAddr::V4(Ipv4Addr::LOCALHOST), true)] {
        let (status, said) = b.from(address, tunnel, "POST", UNLOCK, &signed(&app_key()), json!({})).await;
        assert_eq!((status, said["code"].as_str()), (403, Some("home_files_elsewhere")), "{address} tunnel={tunnel}");
    }

    let sent = signed(&app_key());
    let (status, said) = b.ask("POST", UNLOCK, &sent, json!({})).await;
    assert!(status == 200 && said["grant"].as_str().is_some_and(|g| g.len() == 64), "{status} {said}");
    assert_eq!(b.refusal("POST", UNLOCK, &sent, json!({})).await, person_only(), "the same signature a second time");
}

/// Every file below `dir` that holds `needle`.
fn files_with(dir: &Path, needle: &[u8]) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).expect("dir").flatten() {
        let path = entry.path();
        if path.is_dir() {
            found.extend(files_with(&path, needle));
        } else if std::fs::read(&path).unwrap_or_default().windows(needle.len()).any(|w| w == needle) {
            found.push(path);
        }
    }
    found
}

#[tokio::test(flavor = "multi_thread")]
async fn a_grant_opens_for_the_app_and_not_for_an_agent_and_dies_with_the_server() {
    let b = bench("grant");
    enroll(&b.app, &app_key());
    let grant = b.unlock().await;
    let held = with(mark(), GRANT_HEADER, &grant);
    let (status, said) = b.ask("GET", &b.list(), &held, json!({})).await;
    assert!(status == 200 && said["entries"].as_array().is_some_and(|e| e.iter().any(|e| e["name"] == "notes.txt")), "{status} {said}");

    for name in CREDENTIALS {
        let sent = with(held.clone(), name, "an-agent");
        assert_eq!(b.refusal("GET", &b.list(), &sent, json!({})).await, locked(), "a stolen grant beside {name}");
    }
    assert_eq!(files_with(&b.app.ctx.home, grant.as_bytes()), Vec::<PathBuf>::new(), "the grant is on the disk");

    // The same data behind a server started again: the grant was never kept.
    let again = Bench { app: b.app.clone(), router: b.app.router().with_state(b.app.ctx.clone()) };
    assert_eq!(again.refusal("GET", &b.list(), &held, json!({})).await, locked(), "after a restart");
    assert_eq!(b.ask("POST", "/api/home-files/lock", &held, json!({})).await.0, 200);
    assert_eq!(b.refusal("GET", &b.list(), &held, json!({})).await, locked(), "after a lock");
}
