//! 22/12 22:53: five accounts out of quota and one unpaid, tried last. The 403 of the unpaid one reached the clients:
//! a dead login, so 25 answers in 18 chats died and none resumed by itself. Out of quota must say so, with its time.
mod common;
use common::*;
use hub_service::http;
use std::process::{Command, Stdio};

fn ask(name: &str, active: &str, accounts: &[&str]) -> (u16, String) {
    let tmp = tmp_dir(name);
    let (_f, fake) = fake_anthropic();
    let far = far_ms();
    for (i, token) in accounts.iter().enumerate() {
        write(&tmp.join(format!("accounts/auto-{}.json", i + 1)), &creds(token, Some("rt-ok"), far));
    }
    write(&tmp.join("active-credentials.json"), &creds(active, Some("rt-ok"), far));
    write(&tmp.join("config.json"), r#"{"rotationStrategy":"sticky","usageCapHoldMin":0}"#);
    write(&tmp.join("account-state.json"), "{}");
    let port = free_port();
    let _s = Proc(
        Command::new(env!("CARGO_BIN_EXE_hub-service"))
            .args(["--port", &port.to_string(), "--state"])
            .arg(&tmp)
            .args(["--upstream", &format!("http://127.0.0.1:{fake}"), "--oauth-url", &format!("http://127.0.0.1:{fake}/v1/oauth/token"), "--subscription-only"])
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    wait_up(port);
    let body = r#"{"model":"m","messages":[{"role":"user","content":"x"}],"max_tokens":8}"#;
    let r = http(port, "POST", "/v1/messages", Some(body), 30).unwrap();
    let _ = std::fs::remove_dir_all(&tmp);
    (r.status, r.body)
}

#[test]
fn an_unpaid_account_tried_last_does_not_hide_that_the_others_are_out_of_quota() {
    let (status, body) = ask("unpaid-last", "tok-limited-a", &["tok-limited-a", "tok-unpaid-b"]);
    assert_eq!(status, 429, "{body}");
    assert!(body.contains("accounts rate limited. Earliest reset: "), "{body}");
}

#[test]
fn an_unpaid_account_alone_still_says_so() {
    let (status, body) = ask("unpaid-alone", "tok-unpaid-b", &["tok-unpaid-b"]);
    assert_eq!(status, 403, "{body}");
    assert!(body.contains("oauth_not_allowed_for_organization"), "{body}");
}
