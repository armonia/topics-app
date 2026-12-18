//! Nodo principale a soli abbonamenti: con tutti gli account OAuth limitati l'hub risponde l'errore di limite e il
//! finto upstream non riceve nessuna chiamata con una chiave API. Il controllo (senza `--subscription-only`) mostra
//! che lo stesso scenario, altrimenti, passerebbe dalla chiave: il test sa vedere ciò che nega.
mod common;
use common::*;
use hub_service::http;
use std::process::{Command, Stdio};

struct Rig {
    port: u16,
    fake: u16,
    tmp: std::path::PathBuf,
    _procs: Vec<Proc>,
}

fn rig(name: &str, subscription_only: bool) -> Rig {
    let tmp = tmp_dir(name);
    let (f, fake) = fake_anthropic();
    let far = far_ms();
    // acct-a/acct-b: token con refresh, limitati. acct-d: token da un anno (refreshToken null, scadenza lontana),
    // limitato. acct-c: nessun token OAuth, non entra nel pool.
    write(&tmp.join("accounts/acct-a.json"), &creds("tok-limited-a", Some("rt-a"), far));
    write(&tmp.join("accounts/acct-b.json"), &creds("tok-limited-b", Some("rt-b"), far));
    write(&tmp.join("accounts/acct-d.json"), &creds("tok-limited-year-d", None, far * 12));
    write(&tmp.join("accounts/acct-c.json"), r#"{"note":"nessun claudeAiOauth"}"#);
    write(&tmp.join("active-credentials.json"), &creds("tok-limited-a", Some("rt-a"), far));
    write(&tmp.join("config.json"), r#"{"usageCapHoldMin":0}"#);
    write(&tmp.join("account-state.json"), "{}");
    write(&tmp.join("api-accounts.json"), r#"[{"name":"spare-key","service":"s","account":"good","priority":1}]"#);
    write(&tmp.join("api-keys.json"), r#"{"s/good":"key-good-1"}"#);
    let port = free_port();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_hub-service"));
    cmd.args(["--port", &port.to_string(), "--state"])
        .arg(&tmp)
        .args(["--upstream", &format!("http://127.0.0.1:{fake}"), "--oauth-url", &format!("http://127.0.0.1:{fake}/v1/oauth/token")])
        .stderr(Stdio::null());
    if subscription_only {
        cmd.arg("--subscription-only");
    }
    let s = Proc(cmd.spawn().unwrap());
    wait_up(port);
    Rig { port, fake, tmp, _procs: vec![f, s] }
}

impl Rig {
    fn ask(&self) -> (u16, String) {
        self.ask_path("/v1/messages")
    }
    fn ask_path(&self, path: &str) -> (u16, String) {
        let body = r#"{"model":"m","messages":[{"role":"user","content":"x"}],"max_tokens":8}"#;
        let r = http(self.port, "POST", path, Some(body), 30).unwrap();
        (r.status, r.body)
    }
    /// Every request the fake upstream saw that carried an x-api-key.
    fn key_calls(&self) -> usize {
        let log: serde_json::Value = serde_json::from_str(&http(self.fake, "GET", "/_log", None, 5).unwrap().body).unwrap();
        log.as_array().unwrap().iter().filter(|e| e["headers"].get("x-api-key").is_some()).count()
    }
    fn oauth_calls(&self) -> u64 {
        serde_json::from_str::<serde_json::Value>(&http(self.fake, "GET", "/_oauth_calls", None, 5).unwrap().body).unwrap()["calls"].as_u64().unwrap()
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.tmp);
    }
}

#[test]
fn all_accounts_limited_answers_the_limit_and_no_key_call_reaches_upstream() {
    let r = rig("sub-only", true);
    // the first requests teach the service which accounts are limited; whatever the order, none may use a key
    let mut last = (0, String::new());
    for _ in 0..4 {
        last = r.ask();
    }
    assert_eq!(last.0, 429, "errore di limite, non una risposta pagata: {} {}", last.0, last.1);
    assert!(last.1.contains("rate_limit"), "{}", last.1);
    assert_eq!(r.key_calls(), 0, "nessuna chiamata con chiave API al finto upstream");
    assert_eq!(r.oauth_calls(), 0, "il token da un anno non si rinnova e gli altri sono validi");
}

#[test]
fn account_without_oauth_token_is_out_of_the_pool_and_the_one_year_token_is_in() {
    let r = rig("pool", true);
    let h: serde_json::Value = serde_json::from_str(&http(r.port, "GET", "/health", None, 5).unwrap().body).unwrap();
    assert_eq!(h["accounts"], 3, "acct-a, acct-b e il token da un anno; acct-c senza token no: {h}");
}

#[test]
fn control_without_the_flag_the_same_scenario_is_served_by_the_key() {
    let r = rig("control", false);
    let mut last = (0, String::new());
    for _ in 0..4 {
        last = r.ask();
    }
    assert_eq!(last.0, 200, "senza il flag la chiave risponde: {} {}", last.0, last.1);
    assert!(r.key_calls() >= 1, "il controllo vede la chiave arrivare all'upstream");
}

#[test]
fn unversioned_messages_path_is_served_like_v1_messages() {
    // jcode takes the base URL without /v1 and posts to /messages: it used to get an empty 404
    let r = rig("unversioned", false);
    let mut last = (0, String::new());
    for _ in 0..4 {
        last = r.ask_path("/messages");
    }
    assert_eq!(last.0, 200, "/messages must reach the same route as /v1/messages: {} {}", last.0, last.1);
    assert!(r.key_calls() >= 1, "the request reached the upstream");
}
