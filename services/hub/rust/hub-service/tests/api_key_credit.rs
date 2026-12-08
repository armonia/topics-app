//! Subscriptions exhausted and the only API key out of credit: the client must get the 429 of the subscriptions
//! (a quota, with its reset), never the key's 400 "credit balance is too low", which every client reads as a
//! hard failure and on which sessions and sub-agents stopped until a person resumed them (card 072acb1b).
//! The spent key then rests: the next request does not ask it again.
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

fn rig(name: &str, keys: &str, secrets: &str) -> Rig {
    let tmp = tmp_dir(name);
    let (f, fake) = fake_anthropic();
    let far = far_ms();
    write(&tmp.join("accounts/acct-a.json"), &creds("tok-limited-a", Some("rt-a"), far));
    write(&tmp.join("active-credentials.json"), &creds("tok-limited-a", Some("rt-a"), far));
    write(&tmp.join("config.json"), r#"{"usageCapHoldMin":0}"#);
    write(&tmp.join("account-state.json"), "{}");
    write(&tmp.join("api-accounts.json"), keys);
    write(&tmp.join("api-keys.json"), secrets);
    let port = free_port();
    let s = Proc(
        Command::new(env!("CARGO_BIN_EXE_hub-service"))
            .args(["--port", &port.to_string(), "--state"])
            .arg(&tmp)
            .args(["--upstream", &format!("http://127.0.0.1:{fake}"), "--oauth-url", &format!("http://127.0.0.1:{fake}/v1/oauth/token")])
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    wait_up(port);
    Rig { port, fake, tmp, _procs: vec![f, s] }
}

impl Rig {
    fn ask(&self) -> (u16, String) {
        let body = r#"{"model":"m","messages":[{"role":"user","content":"x"}],"max_tokens":8}"#;
        let r = http(self.port, "POST", "/v1/messages", Some(body), 30).unwrap();
        (r.status, r.body)
    }
    fn calls_with_key(&self, prefix: &str) -> usize {
        let log: serde_json::Value = serde_json::from_str(&http(self.fake, "GET", "/_log", None, 5).unwrap().body).unwrap();
        log.as_array().unwrap().iter().filter(|e| e["headers"]["x-api-key"].as_str().is_some_and(|k| k.starts_with(prefix))).count()
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.tmp);
    }
}

#[test]
fn spent_key_gives_the_subscription_limit_not_the_credit_error() {
    let r = rig("credit", r#"[{"name":"spent","service":"s","account":"broke","priority":30}]"#, r#"{"s/broke":"key-broke-1"}"#);
    // the first requests teach the service that the only account is limited
    let mut last = (0, String::new());
    for _ in 0..4 {
        last = r.ask();
    }
    assert_eq!(last.0, 429, "a quota the client can wait out, not the key's refusal: {} {}", last.0, last.1);
    assert!(!last.1.to_lowercase().contains("credit balance"), "{}", last.1);
    let tried = r.calls_with_key("key-broke");
    assert!(tried >= 1, "the control: the scenario really reached the key");
    for _ in 0..3 {
        r.ask();
    }
    assert_eq!(r.calls_with_key("key-broke"), tried, "the spent key rests instead of being asked on every request");
}

#[test]
fn a_spent_key_still_lets_a_funded_one_serve() {
    let r = rig(
        "credit-next",
        r#"[{"name":"spent","service":"s","account":"broke","priority":30},{"name":"funded","service":"s","account":"good","priority":10}]"#,
        r#"{"s/broke":"key-broke-1","s/good":"key-good-1"}"#,
    );
    let mut last = (0, String::new());
    for _ in 0..4 {
        last = r.ask();
    }
    assert_eq!(last.0, 200, "the funded key answers: {} {}", last.0, last.1);
    assert_eq!(r.calls_with_key("key-broke"), 1, "the spent key was asked once, then rested");
}
