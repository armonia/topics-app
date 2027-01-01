use std::io::{Read, Write};
use crate::notices::types::NoticeType;
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes128Gcm, Nonce};
use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
use p256::{PublicKey, SecretKey};
use serde_json::{json, Value};

use super::delivery::{deliver_push, DeliveryTarget, PushTransport};
use super::devices::{deliverable_subscriptions, DeliverableSubscription};
use super::transport::HttpTransport;
use super::webpush::*;
use crate::api::OutgoingPushPayload;
use crate::ports::PushPorts;

struct Subscriber {
    secret: SecretKey,
    p256dh: Vec<u8>,
    auth: [u8; 16],
}

fn subscriber() -> Subscriber {
    let keys = generate_vapid_keys().unwrap();
    let secret = SecretKey::from_slice(&decode(&keys.private_key)).unwrap();
    Subscriber { secret, p256dh: decode(&keys.public_key), auth: [7; 16] }
}

/// What the device does with the body.
fn open(sub: &Subscriber, body: &[u8]) -> Vec<u8> {
    let salt = &body[..16];
    let size = u32::from_be_bytes(body[16..20].try_into().unwrap()) as usize;
    let sender = &body[21..21 + body[20] as usize];
    let theirs = PublicKey::from_sec1_bytes(sender).unwrap();
    let shared = p256::ecdh::diffie_hellman(sub.secret.to_nonzero_scalar(), theirs.as_affine());
    let ikm = input_keying(&sub.auth, &shared.raw_secret_bytes()[..], &sub.p256dh, sender).unwrap();
    let (key, nonce) = content_keys(salt, &ikm).unwrap();
    let cipher = Aes128Gcm::new_from_slice(&key).unwrap();
    let mut clear = Vec::new();
    for (i, record) in body[21 + sender.len()..].chunks(size).enumerate() {
        let mut iv = nonce;
        iv[11] ^= i as u8;
        let mut part = cipher.decrypt(&Nonce::from(iv), record).unwrap();
        while part.pop() == Some(0) {}
        clear.extend(part);
    }
    clear
}

fn verify(authorization: &str, public_key: &str) -> Value {
    let rest = authorization.strip_prefix("vapid t=").unwrap();
    let (jwt, k) = rest.split_once(", k=").unwrap();
    assert_eq!(k, public_key);
    let (signed, signature) = jwt.rsplit_once('.').unwrap();
    let key = VerifyingKey::from_sec1_bytes(&decode(public_key)).unwrap();
    key.verify(signed.as_bytes(), &Signature::from_slice(&decode(signature)).unwrap()).unwrap();
    serde_json::from_slice(&decode(signed.split_once('.').unwrap().1)).unwrap()
}

type Seen = Arc<Mutex<Vec<(String, String, Vec<u8>)>>>;

/// A push service on loopback: answers by path, keeps what it received.
fn fake_service() -> (String, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen: Seen = Arc::default();
    let keep = seen.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let keep = keep.clone();
            std::thread::spawn(move || {
                let mut stream = stream.unwrap();
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let (head, body) = loop {
                    let n = stream.read(&mut chunk).unwrap();
                    assert!(n > 0, "closed early");
                    raw.extend_from_slice(&chunk[..n]);
                    let Some(at) = raw.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                    let head = String::from_utf8_lossy(&raw[..at]).into_owned();
                    let length: usize = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
                    if raw.len() >= at + 4 + length {
                        break (head, raw[at + 4..].to_vec());
                    }
                };
                let path = head.split(' ').nth(1).unwrap().to_string();
                let answer = if path.starts_with("/ok/") {
                    "201 Created\r\nContent-Length: 0\r\n\r\n".to_string()
                } else if path.starts_with("/gone/") {
                    "410 Gone\r\nContent-Length: 0\r\n\r\n".to_string()
                } else {
                    let reason = r#"{"reason":"BadJwtToken"}"#;
                    format!("403 Forbidden\r\nContent-Length: {}\r\n\r\n{reason}", reason.len())
                };
                keep.lock().unwrap().push((path, head, body));
                // The stream is dropped after one answer: said, or a client may send the next push on it.
                stream.write_all(format!("HTTP/1.1 {}", answer.replacen("\r\n", "\r\nConnection: close\r\n", 1)).as_bytes()).unwrap();
            });
        }
    });
    (base, seen)
}

fn folder(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("attention-notify-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&path);
    std::fs::create_dir_all(&path).unwrap();
    path
}

fn header<'a>(head: &'a str, name: &str) -> &'a str {
    head.lines().find_map(|l| l.split_once(": ").filter(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v)).unwrap_or("")
}

fn target(base: &str, path: &str, sub: &Subscriber, body: &str, label: &str) -> DeliveryTarget {
    DeliveryTarget { endpoint: format!("{base}{path}"), keys_p256dh: encode(&sub.p256dh), keys_auth: encode(&sub.auth), body: body.into(), label: Some(label.into()) }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_is_signed_encrypted_and_counted() {
    let (base, seen) = fake_service();
    let keys = generate_vapid_keys().unwrap();
    let vapid = VapidDetails { subject: "mailto:push-test@example.com".into(), public_key: keys.public_key.clone(), private_key: keys.private_key };
    let sub = subscriber();
    let long = "x".repeat(9000);
    let targets = vec![
        target(&base, "/ok/one", &sub, "{\"title\":\"ciao\"}", "iPhone"),
        target(&base, "/ok/long", &sub, &long, "Mac"),
        target(&base, "/gone/z", &sub, "{}", "old"),
        target(&base, "/broken/x", &sub, "{}", "no"),
        DeliveryTarget { endpoint: format!("{base}/ok/bad"), keys_p256dh: "AAAA".into(), keys_auth: "AAAA".into(), body: "{}".into(), label: None },
    ];
    let (lines, gone) = (Mutex::new(Vec::new()), Mutex::new(Vec::new()));
    let summary = deliver_push(targets, "t", &vapid, Arc::new(HttpTransport), 1_800_000_000, &|e| gone.lock().unwrap().push(e.to_string()), &|l| lines.lock().unwrap().push(l)).await;
    assert_eq!((summary.delivered, summary.failed, summary.expired.len()), (2, 2, 1));
    assert_eq!(*gone.lock().unwrap(), [format!("{base}/gone/z")]);
    let lines = lines.into_inner().unwrap();
    assert!(lines.iter().any(|l| l.contains("status=403 reason={\"reason\":\"BadJwtToken\"}")), "{lines:?}");
    assert!(lines.iter().any(|l| l.contains("to=\"unknown device\"") && l.ends_with("error=The subscription p256dh value should be 65 bytes long.")), "{lines:?}");
    assert_eq!(lines.last().unwrap(), "[Push] tag=t delivered 2/5, failed 2, expired 1");

    let seen = seen.lock().unwrap();
    for (path, head, body) in seen.iter().filter(|(p, _, _)| p.starts_with("/ok/")) {
        assert_eq!(header(head, "ttl"), "86400");
        assert_eq!(header(head, "content-encoding"), "aes128gcm");
        assert_eq!(header(head, "urgency"), "normal");
        let claims = verify(header(head, "authorization"), &keys.public_key);
        assert_eq!(claims, json!({ "aud": base, "exp": 1_800_000_000 + 43_200, "sub": "mailto:push-test@example.com" }));
        let clear = open(&sub, body);
        if path == "/ok/long" {
            assert_eq!(clear, long.as_bytes());
        } else {
            assert_eq!(clear, b"{\"title\":\"ciao\"}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unreachable_service_and_nobody_to_send_to_are_said() {
    let keys = generate_vapid_keys().unwrap();
    let vapid = VapidDetails { subject: "mailto:a@example.com".into(), public_key: keys.public_key, private_key: keys.private_key };
    let lines = Mutex::new(Vec::new());
    let log = |l: String| lines.lock().unwrap().push(l);
    let none = deliver_push(vec![], "t", &vapid, Arc::new(HttpTransport), 0, &|_| {}, &log).await;
    let dead = target("http://127.0.0.1:1", "/unreachable", &subscriber(), "{}", "iPhone");
    let failed = deliver_push(vec![dead], "t", &vapid, Arc::new(HttpTransport), 0, &|_| {}, &log).await;
    assert_eq!((none.delivered, failed.failed), (0, 1));
    let lines = lines.into_inner().unwrap();
    assert_eq!(lines[0], "[Push] not sent tag=t: no subscribed device (push_subscriptions has no deliverable row)");
    assert!(lines[1].starts_with("[Push] FAILED tag=t to=\"iPhone\" via=127.0.0.1:1 error="));
}

struct Ports {
    folder: PathBuf,
    quiet: bool,
    subscriptions: Vec<DeliverableSubscription>,
    removed: Mutex<Vec<String>>,
}

impl PushPorts for Ports {
    fn quiet_skip(&self, _: &str) -> bool {
        self.quiet
    }
    fn vapid_keys_path(&self) -> PathBuf {
        self.folder.join(".state/vapid-keys.json")
    }
    fn legacy_vapid_keys_path(&self) -> Option<PathBuf> {
        Some(self.folder.join("legacy.json"))
    }
    fn vapid_subject(&self) -> Option<String> {
        None
    }
    fn deliverable_subscriptions(&self) -> Result<Vec<DeliverableSubscription>, String> {
        Ok(self.subscriptions.clone())
    }
    fn with_db(&self, work: &mut dyn FnMut(&topics_server_core::rusqlite::Connection)) -> bool {
        topics_server_core::rusqlite::Connection::open(self.folder.join("topics.db")).map(|db| work(&db)).is_ok()
    }
    fn remove_subscription(&self, endpoint: &str) {
        self.removed.lock().unwrap().push(endpoint.into());
    }
    fn transport(&self) -> Arc<dyn PushTransport> {
        Arc::new(HttpTransport)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_push_reaches_each_device_with_its_own_preference() {
    let (base, seen) = fake_service();
    let sub = subscriber();
    let row = |path: &str, when: &str| DeliverableSubscription { endpoint: format!("{base}{path}"), keys_p256dh: encode(&sub.p256dh), keys_auth: encode(&sub.auth), when_open: Some(when.into()), device_label: None, ..Default::default() };
    let folder = folder("send");
    let ports = Arc::new(Ports { folder: folder.clone(), quiet: false, subscriptions: vec![row("/ok/a", "in-app"), row("/gone/b", "strange")], removed: Mutex::default() });
    let service = super::service::PushService::new(ports.clone());
    let payload = OutgoingPushPayload { title: "t".into(), body: "b".into(), badge: Some(3), ..Default::default() };
    let summary = service.send_notice(NoticeType::Finished, payload.clone(), None).await.unwrap();
    assert_eq!((summary.delivered, summary.expired.len()), (1, 1));
    assert_eq!(*ports.removed.lock().unwrap(), [format!("{base}/gone/b")]);
    let body = seen.lock().unwrap().iter().find(|(p, _, _)| p == "/ok/a").map(|(_, _, b)| b.clone()).unwrap();
    assert_eq!(String::from_utf8(open(&sub, &body)).unwrap(), r#"{"title":"t","body":"b","badge":3,"whenOpen":"in-app"}"#);
    assert_eq!(service.public_key().unwrap(), service.init_vapid().unwrap().public_key);

    let quiet = Arc::new(Ports { folder: folder.clone(), quiet: true, subscriptions: vec![row("/ok/quiet", "native")], removed: Mutex::default() });
    super::service::PushService::new(quiet).send_notice(NoticeType::Finished, payload, None).await.unwrap();
    assert!(!seen.lock().unwrap().iter().any(|(p, _, _)| p == "/ok/quiet"));
}

#[test]
fn keys_are_kept_owner_only_adopted_and_refused_when_broken() {
    let folder = folder("keys");
    let (path, legacy) = (folder.join(".state/vapid-keys.json"), folder.join("legacy.json"));
    let first = super::service::load_vapid(&path, Some(&legacy), "mailto:a@example.com").unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.starts_with("{\n  \"publicKey\": \""));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    std::fs::rename(&path, &legacy).unwrap();
    assert_eq!(super::service::load_vapid(&path, Some(&legacy), "mailto:a@example.com").unwrap(), first);
    assert!(legacy.exists());
    let refused = super::service::load_vapid(&path, None, "ftp://x").unwrap_err();
    assert_eq!(refused, "Vapid subject is not an https: or mailto: URL. ftp://x");
    std::fs::write(&path, "{\"publicKey\":\"AAAA\"}").unwrap();
    assert_eq!(super::service::load_vapid(&path, None, "mailto:a@example.com").unwrap_err(), "Vapid public key should be 65 bytes long when decoded.");
    std::fs::write(&path, "not json").unwrap();
    assert!(super::service::load_vapid(&path, None, "mailto:a@example.com").is_err());
}

#[test]
fn a_switched_off_or_revoked_device_receives_nothing() {
    let db = topics_server_core::rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE devices (id TEXT, revoked_at TEXT);
         CREATE TABLE push_subscriptions (endpoint TEXT, keys_p256dh TEXT, keys_auth TEXT, when_open TEXT, device_label TEXT, enabled INTEGER, auth_device_id TEXT, user_agent TEXT);
         INSERT INTO devices VALUES ('live', NULL), ('dead', '2026-01-01');
         ALTER TABLE devices ADD COLUMN access TEXT NOT NULL DEFAULT 'full';
         INSERT INTO push_subscriptions VALUES ('a','k','s',NULL,NULL,1,NULL,NULL), ('b','k','s',NULL,NULL,1,'live',NULL), ('c','k','s',NULL,NULL,1,'dead',NULL),
                                               ('d','k','s',NULL,NULL,0,NULL,NULL), ('e','k','s',NULL,NULL,1,'unknown',NULL);",
    )
    .unwrap();
    let who: Vec<String> = deliverable_subscriptions(&db).unwrap().into_iter().map(|s| s.endpoint).collect();
    assert_eq!(who, ["a", "b"]);
}

#[test]
fn a_hook_refusal_neutralizes_the_merge_message_and_settling_counts() {
    use super::driver::drive;
    let repo = folder("hook");
    let git = |args: &[&str]| {
        let done = std::process::Command::new("git").arg("-C").arg(&repo).args(["-c", "user.name=t", "-c", "user.email=t@example.com"]).args(args).output().unwrap();
        assert!(done.status.success(), "{args:?}: {}", String::from_utf8_lossy(&done.stderr));
        String::from_utf8(done.stdout).unwrap().trim().to_string()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    git(&["checkout", "-q", "-b", "side"]);
    git(&["commit", "-q", "--allow-empty", "-m", "work"]);
    git(&["checkout", "-q", "main"]);
    git(&["merge", "-q", "--no-ff", "side", "-m", "merge secretword"]);
    let cwd = repo.to_str().unwrap();
    let ask = |op: &str, input: Value| drive(op, &input).unwrap();
    assert_eq!(ask("neutralize", json!({ "cwd": cwd, "neutral": "merge 1" })), json!(false), "no hook yet");
    let hook = repo.join(".git/hooks/pre-push");
    std::fs::write(&hook, "#!/bin/sh\nread a sha b base\n! git log --format=%s $base..$sha | grep -q secretword\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let parent = git(&["rev-parse", "HEAD^1"]);
    assert_eq!(ask("mergeRefused", json!({ "cwd": cwd, "parent": parent, "message": "secretword" })), json!(true));
    assert_eq!(ask("mergeRefused", json!({ "cwd": cwd, "parent": parent, "message": "fine" })), json!(false));
    assert_eq!(ask("neutralize", json!({ "cwd": cwd, "neutral": "merge 1" })), json!(true));
    assert_eq!(git(&["log", "-1", "--format=%s"]), "merge 1");

    let settled = ask("settle", json!({
        "cards": [{ "id": "a", "deliveryCommit": "c1" }, { "id": "b", "deliveryCommit": "c2" }, { "id": "c", "deliveryCommit": "c3" }, { "id": "d" }],
        "ancestors": { "c1": true, "c2": false }, "merges": { "d": true },
    }));
    assert_eq!(settled, json!({ "counts": { "landed": 2, "unlanded": 1, "unknown": 1 }, "calls": [["a", true], ["b", false], ["d", true]] }));
}

/// The type and the preferences of each device's person decide who is written to.
#[tokio::test(flavor = "multi_thread")]
async fn a_push_follows_the_preferences_of_each_persons_channel() {
    let (base, seen) = fake_service();
    let sub = subscriber();
    let row = |path: &str, agent: &str, device: Option<&str>| DeliverableSubscription {
        endpoint: format!("{base}{path}"),
        keys_p256dh: encode(&sub.p256dh),
        keys_auth: encode(&sub.auth),
        user_agent: Some(agent.into()),
        auth_device_id: device.map(str::to_string),
        ..Default::default()
    };
    let folder = folder("send-preferences");
    let db = topics_server_core::rusqlite::Connection::open(folder.join("topics.db")).unwrap();
    db.execute_batch(crate::notices::tests::SCHEMA).unwrap();
    db.execute_batch(
        "INSERT INTO installation_owners VALUES ('ada', 1);
         INSERT INTO devices (id, person_id) VALUES ('d-bob', 'bob');
         INSERT INTO notice_preferences (person_id, type, phone, updated_at) VALUES ('ada', 'finished', 0, 'now');",
    )
    .unwrap();
    let subscriptions = vec![
        row("/ok/ada-phone", "Mozilla/5.0 (iPhone; like Mac OS X)", None),
        row("/ok/ada-mac", "Mozilla/5.0 (Macintosh)", None),
        row("/ok/bob-phone", "Mozilla/5.0 (Android)", Some("d-bob")),
    ];
    let ports = Arc::new(Ports { folder, quiet: false, subscriptions, removed: Mutex::default() });
    let service = super::service::PushService::new(ports);
    let payload = OutgoingPushPayload { title: "t".into(), body: "b".into(), ..Default::default() };
    let posted = || {
        let mut paths: Vec<String> = seen.lock().unwrap().drain(..).map(|(p, _, _)| p).collect();
        paths.sort();
        paths
    };
    service.send_notice(NoticeType::Finished, payload.clone(), None).await.unwrap();
    assert_eq!(posted(), ["/ok/ada-mac", "/ok/bob-phone"]);
    service.send_notice(NoticeType::Decide, payload.clone(), None).await.unwrap();
    assert_eq!(posted(), ["/ok/ada-mac", "/ok/ada-phone", "/ok/bob-phone"]);
    let to = super::service::NoticeAudience { person_id: "bob".into(), channel: crate::notices::types::NoticeDeviceChannel::Phone };
    let summary = service.send_notice(NoticeType::Finished, payload, Some(to)).await.unwrap();
    assert_eq!((summary.delivered, posted()), (1, vec!["/ok/bob-phone".to_string()]));
}

/// As `fetch` of Bun: the proxy variables carry the push. In a process of its
/// own, so that no other test reads them.
#[test]
fn a_push_goes_through_the_proxy_of_the_environment() {
    const CHILD: &str = "TOPICS_TEST_PUSH_PROXY_CHILD";
    if std::env::var_os(CHILD).is_some() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let request = super::webpush::PushRequest { endpoint: "http://push.invalid/ok/a".into(), method: "POST", headers: Vec::new(), body: None };
        let answer = runtime.block_on(HttpTransport.send(request)).unwrap();
        // The stand-in refuses the absolute request target a proxy is sent: the answer is its own.
        assert_eq!(answer.status, 403);
        return;
    }
    let (proxy, seen) = fake_service();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    child.args(["--exact", "notify::tests::a_push_goes_through_the_proxy_of_the_environment"]).env_clear();
    // Windows opens no socket in a process that was not told where the system is.
    if let Some(system) = std::env::var_os("SystemRoot") {
        child.env("SystemRoot", system);
    }
    let run = child
        .env(CHILD, "1")
        .env("HTTP_PROXY", &proxy)
        .output()
        .unwrap();
    assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stdout));
    assert_eq!(seen.lock().unwrap().iter().map(|(p, _, _)| p.clone()).collect::<Vec<_>>(), ["http://push.invalid/ok/a"]);
}

/// An automation that waits to be switched on is parked with no card: it stays in the bell and says
/// nothing on the phone, where the words would be those of a card that does not exist.
/// @covers PUSH-04
#[test]
fn only_a_parked_card_is_announced() {
    use super::driver::drive;
    let parked = |fact: Value| drive("announce", &json!({ "fact": fact })).unwrap();
    let without = parked(json!({ "kind": "parked", "subject": "job:nightly" }));
    assert_eq!(without, Value::Null);
    let with = parked(json!({ "kind": "parked", "subject": "task:t1", "projectId": "p", "taskId": "t1", "taskTitle": "Sign the builds" }));
    assert_eq!((&with["push"]["title"], &with["push"]["url"]), (&json!("Task non consegnato"), &json!("/task/t1")), "{with}");
}
