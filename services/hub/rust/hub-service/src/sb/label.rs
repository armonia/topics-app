//! The e-mail of an account saved without a `.label` (fetchAccountEmail of dashboard.mjs, lost in the port: a login
//! made by Claude Code's `/login` was saved by the proxy as `auto-N` with no label, so the tray showed «auto-5» and
//! the e-mail dedup of `api.rs` never saw it as the twin of the old login).
//! The lookup is one GET with the account's own token, out of the request path: a background round at start and every
//! 5 minutes, plus a wake-up when `discover_account` has just saved a login. One call in flight per account, and a
//! failure backs off (5 min, doubling, up to 6 h) so an account with a dead token is not asked every round.
use super::Sb;
use super::acct::now_ms;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

pub const SWEEP_EVERY: Duration = Duration::from_secs(5 * 60);
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(3);
const BACKOFF_FIRST_MS: f64 = 5.0 * 60_000.0;
const BACKOFF_MAX_MS: f64 = 6.0 * 3_600_000.0;

/// Lookup state of one account: busy while the call is in flight, then the instant before which it is not retried.
#[derive(Clone, Debug, Default)]
pub struct Try {
    pub busy: bool,
    pub fails: u32,
    pub retry_at: f64,
}

/// `organization_name` is «X's Organization» (X = the e-mail) or «X Organization»; anything else is taken whole.
pub fn parse_org_email(body: &str) -> String {
    let name = serde_json::from_str::<serde_json::Value>(body).ok().and_then(|v| v.get("organization_name").and_then(|n| n.as_str()).map(str::to_string)).unwrap_or_default();
    let name = name.trim();
    for suffix in ["'s Organization", " Organization"] {
        if let Some(x) = name.strip_suffix(suffix).filter(|x| !x.is_empty()) {
            return x.to_string();
        }
    }
    name.to_string()
}

fn backoff_ms(fails: u32) -> f64 {
    (BACKOFF_FIRST_MS * 2f64.powi(fails.saturating_sub(1).min(16) as i32)).min(BACKOFF_MAX_MS)
}

impl Sb {
    /// `""` when the call fails, times out or the answer carries no organization.
    pub async fn fetch_account_email(&self, token: &str) -> String {
        let url = format!("{}/api/oauth/claude_cli/roles", self.cfg.upstream.trim_end_matches('/'));
        let call = async {
            let r = self.http.get(&url).bearer_auth(token).send().await.ok()?;
            if !r.status().is_success() {
                return None;
            }
            r.text().await.ok()
        };
        match tokio::time::timeout(LOOKUP_TIMEOUT, call).await {
            Ok(Some(body)) => parse_org_email(&body),
            _ => String::new(),
        }
    }

    /// Writes `<name>.label` for every saved account that has none and a token. Returns how many were written.
    pub async fn label_sweep(self: &Arc<Sb>) -> usize {
        let mut written = 0;
        for a in self.accounts() {
            if !a.label.is_empty() || self.account_side(&a.name, "label").exists() {
                continue;
            }
            {
                let mut tries = self.label_tries.lock().unwrap_or_else(|e| e.into_inner());
                let t = tries.entry(a.name.clone()).or_default();
                if t.busy || now_ms() < t.retry_at {
                    continue;
                }
                t.busy = true;
            }
            let email = self.fetch_account_email(&a.token).await;
            let mut tries = self.label_tries.lock().unwrap_or_else(|e| e.into_inner());
            let t = tries.entry(a.name.clone()).or_default();
            t.busy = false;
            // The label may have been written by someone else while the call was out (the dashboard, a hand edit).
            if email.is_empty() || self.account_side(&a.name, "label").exists() {
                if email.is_empty() {
                    t.fails += 1;
                    t.retry_at = now_ms() + backoff_ms(t.fails);
                }
                continue;
            }
            tries.remove(&a.name);
            drop(tries);
            if super::write_atomic(&self.account_side(&a.name, "label"), email.as_bytes()).is_err() {
                continue;
            }
            written += 1;
            self.log_activity("account-labelled", json!({"name": a.name, "label": email}));
            self.log("label", &format!("{}: e-mail resolved -> {email}", a.name));
            // The dedup by e-mail in api.rs sees the twin at the next read.
            self.invalidate_accounts();
        }
        written
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Config, Sb};
    use super::*;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn organization_name_gives_the_email() {
        assert_eq!(parse_org_email(r#"{"organization_name":"a@example.com's Organization"}"#), "a@example.com");
        assert_eq!(parse_org_email(r#"{"organization_name":"Acme Organization"}"#), "Acme");
        assert_eq!(parse_org_email(r#"{"organization_name":"Acme srl"}"#), "Acme srl");
        assert_eq!(parse_org_email(r#"{"organization_name":" Organization"}"#), "Organization");
        assert_eq!(parse_org_email(r#"{"x":1}"#), "");
        assert_eq!(parse_org_email("not json"), "");
    }

    #[test]
    fn backoff_doubles_and_stops_at_six_hours() {
        assert_eq!(backoff_ms(1), 300_000.0);
        assert_eq!(backoff_ms(2), 600_000.0);
        assert_eq!(backoff_ms(40), BACKOFF_MAX_MS);
    }

    /// A stand-in for api.anthropic.com: answers `status`/`body` and records the Authorization header of each call.
    async fn fake_roles(status: u16, body: &'static str, seen: Arc<Mutex<Vec<String>>>) -> u16 {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut c, _)) = l.accept().await else { return };
                let mut buf = vec![0u8; 8192];
                let n = c.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                let line = req.lines().next().unwrap_or("").to_string();
                let auth = req.lines().find(|l| l.to_lowercase().starts_with("authorization:")).unwrap_or("").to_string();
                seen.lock().unwrap().push(format!("{line} | {auth}"));
                let _ = c.write_all(format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
            }
        });
        port
    }

    fn sb_with(upstream_port: u16, tag: &str) -> (Arc<Sb>, std::path::PathBuf) {
        let d = std::env::temp_dir().join(format!("sb-label-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let mut cfg = Config::bench(&d);
        cfg.upstream = format!("http://127.0.0.1:{upstream_port}");
        let sb = Sb::open(cfg);
        std::fs::create_dir_all(d.join("accounts")).unwrap();
        (sb, d)
    }

    /// `Sb::open` caches the (empty) account list for 5 s: a file written after it needs the cache dropped.
    fn save(sb: &Sb, d: &std::path::Path, name: &str, token: &str) {
        sb.invalidate_accounts();
        let c = serde_json::json!({"claudeAiOauth": {"accessToken": token, "refreshToken": format!("rt-{name}"), "expiresAt": 0}});
        std::fs::write(d.join(format!("accounts/{name}.json")), c.to_string()).unwrap();
    }

    #[tokio::test]
    async fn unlabelled_account_gets_its_email_with_its_own_token() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let port = fake_roles(200, r#"{"organization_name":"a@example.com's Organization"}"#, seen.clone()).await;
        let (sb, d) = sb_with(port, "ok");
        save(&sb, &d, "auto-5", "tok-5");
        save(&sb, &d, "known", "tok-k");
        std::fs::write(d.join("accounts/known.label"), "k@example.com").unwrap();
        assert_eq!(sb.label_sweep().await, 1);
        assert_eq!(std::fs::read_to_string(d.join("accounts/auto-5.label")).unwrap(), "a@example.com");
        assert_eq!(std::fs::read_to_string(d.join("accounts/known.label")).unwrap(), "k@example.com", "a labelled account is not asked");
        let calls = seen.lock().unwrap().clone();
        assert_eq!(calls.len(), 1, "{calls:?}");
        assert!(calls[0].starts_with("GET /api/oauth/claude_cli/roles"), "{calls:?}");
        assert!(calls[0].to_lowercase().ends_with("bearer tok-5"), "{calls:?}");
        assert_eq!(sb.accounts().iter().find(|a| a.name == "auto-5").unwrap().label, "a@example.com", "cache invalidated");
        assert_eq!(sb.label_sweep().await, 0);
        assert_eq!(seen.lock().unwrap().len(), 1, "labelled now: no more calls");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn two_logins_of_one_email_become_one_account_once_labelled() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let port = fake_roles(200, r#"{"organization_name":"a@example.com's Organization"}"#, seen.clone()).await;
        let (sb, d) = sb_with(port, "dedup");
        // the old login (token revoked, expires first) and the one made on 16/11, both with no label
        save(&sb, &d, "auto-1", "old");
        save(&sb, &d, "auto-5", "new");
        let later = serde_json::json!({"claudeAiOauth": {"accessToken": "new", "refreshToken": "rt-auto-5", "expiresAt": 9_999_999_999_999f64}});
        std::fs::write(d.join("accounts/auto-5.json"), later.to_string()).unwrap();
        sb.invalidate_accounts();
        assert_eq!(sb.load_profiles().await.len(), 2, "no label, no dedup: the bug");
        assert_eq!(sb.label_sweep().await, 2);
        let names: Vec<String> = sb.load_profiles().await.iter().map(|p| p["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, vec!["auto-5"], "same e-mail: the later-expiring login stays");
        assert!(!d.join("accounts/auto-1.json").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn failure_backs_off_instead_of_asking_every_round() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let port = fake_roles(401, r#"{"error":"revoked"}"#, seen.clone()).await;
        let (sb, d) = sb_with(port, "fail");
        save(&sb, &d, "auto-1", "dead");
        assert_eq!(sb.label_sweep().await, 0);
        assert_eq!(sb.label_sweep().await, 0);
        assert_eq!(seen.lock().unwrap().len(), 1, "second round inside the backoff: no call");
        assert!(!d.join("accounts/auto-1.label").exists());
        // once the backoff is over it asks again
        sb.label_tries.lock().unwrap().get_mut("auto-1").unwrap().retry_at = 0.0;
        sb.label_sweep().await;
        assert_eq!(seen.lock().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn busy_account_is_not_asked_twice() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let port = fake_roles(200, r#"{"organization_name":"b@example.com's Organization"}"#, seen.clone()).await;
        let (sb, d) = sb_with(port, "busy");
        save(&sb, &d, "auto-1", "t");
        sb.label_tries.lock().unwrap().insert("auto-1".into(), Try { busy: true, ..Default::default() });
        assert_eq!(sb.label_sweep().await, 0);
        assert!(seen.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn a_new_login_without_email_wakes_the_lookup() {
        let (sb, d) = sb_with(1, "wake");
        sb.write_active(&serde_json::json!({"claudeAiOauth": {"accessToken": "t-new", "refreshToken": "r-new", "expiresAt": 0}})).unwrap();
        sb.discover_account(None);
        assert!(d.join("accounts/auto-1.json").exists());
        assert!(!d.join("accounts/auto-1.label").exists(), "the proxy path writes nothing more");
        tokio::time::timeout(Duration::from_millis(200), sb.label_wake.notified()).await.expect("woken");
        let _ = std::fs::remove_dir_all(&d);
    }
}
