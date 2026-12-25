//! The plan each account carries, as this service writes it in `accounts/*.json` and answers it on `/api/profiles`.
//! `tests/fixtures/switcher-plans` is that output, byte for byte: Topics reads it in its own tests
//! (`server/providers/claude-cloud/accounts.test.ts`), so it stays what the producer really writes.
//! The logins fed in have the shape of the CLI's credential blob, with made-up tokens and e-mails.
mod common;
use axum::body::Bytes;
use axum::http::Method;
use common::*;
use hub_service::sb::{Config, Sb};
use serde_json::{Value, json};
use std::path::Path;

fn login(n: usize, tier: &str) -> Value {
    json!({"claudeAiOauth": {
        "accessToken": format!("tok-{n}"), "refreshToken": format!("rt-{n}"), "expiresAt": 4_000_000_000_000u64,
        "scopes": ["user:inference", "user:profile", "user:sessions:claude_code"],
        "subscriptionType": "max", "rateLimitTier": tier
    }})
}

/// `name`, `label` and `rateLimitTier` of each profile: what Topics reads, without the clock-dependent rest.
async fn profiles(sb: &std::sync::Arc<Sb>) -> Value {
    let res = sb.handle_api(Method::GET, "/api/profiles", "", Bytes::new()).await;
    let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let all: Value = serde_json::from_slice(&body).unwrap();
    let rows: Vec<Value> = all["profiles"].as_array().unwrap().iter()
        .map(|p| json!({"name": p["name"], "label": p["label"], "rateLimitTier": p["rateLimitTier"]}))
        .collect();
    json!({"profiles": rows})
}

/// `UPDATE_FIXTURES=1 cargo test --test switcher_plans` writes it again.
fn check(file: &str, got: &str) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/switcher-plans").join(file);
    if std::env::var_os("UPDATE_FIXTURES").is_some() {
        write(&path, got);
    }
    assert_eq!(std::fs::read_to_string(&path).unwrap_or_default(), got, "{file} is not what the service writes");
}

#[tokio::test]
async fn the_plan_of_each_account_as_written_and_as_answered() {
    const MAX_20X: &str = "default_claude_max_20x";
    const MAX_5X: &str = "default_claude_max_5x";
    let tmp = tmp_dir("switcher-plans");
    let (_fake, port) = fake_anthropic();
    let mut cfg = Config::bench(&tmp);
    cfg.upstream = format!("http://127.0.0.1:{port}");
    cfg.oauth_url = format!("http://127.0.0.1:{port}/v1/oauth/token");
    let sb = Sb::open(cfg);

    for (i, tier) in [MAX_20X, MAX_20X, MAX_20X, MAX_5X].into_iter().enumerate() {
        sb.write_active(&login(i + 1, tier)).unwrap();
        sb.discover_account(Some(&format!("account{}@example.test", i + 1)));
    }
    for n in 1..=4 {
        let file = format!("auto-{n}.json");
        check(&file, &std::fs::read_to_string(tmp.join("accounts").join(&file)).unwrap());
    }
    check("profiles.json", &format!("{:#}\n", profiles(&sb).await));

    // The same token with another plan: the saved file is left as it was, and the answer for the
    // active account comes from the active login. The two sources differ here.
    sb.write_active(&login(2, MAX_5X)).unwrap();
    sb.discover_account(None);
    check("auto-2.json", &std::fs::read_to_string(tmp.join("accounts/auto-2.json")).unwrap());
    check("profiles-active-changed.json", &format!("{:#}\n", profiles(&sb).await));
}
