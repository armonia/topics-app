//! `lib/stripe.ts` and the decisions of `routes/billing.ts`: the payment, and
//! only the payment. What is granted is decided by the licence alone.

use std::collections::HashMap;
use std::time::Duration;

use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;

use super::{js, license::LicenseService};

const API_BASE_DEFAULT: &str = "https://api.stripe.com";
/// Five minutes, Stripe's own tolerance.
const TOLERANCE_MS: f64 = 300_000.0;
const SLOTS_DEFAULT: f64 = 2.0;
const SEATS_MAX: f64 = 500.0;

pub struct StripeConfig {
    secret_key: Option<String>,
    webhook_secret: Option<String>,
    price_id: Option<String>,
    api_base: String,
}

/// Empty or with a blank inside counts as absent.
fn variable(env: &HashMap<String, String>, name: &str) -> Option<String> {
    let v = js::trim(env.get(name).map(String::as_str).unwrap_or(""));
    (!v.is_empty() && !v.contains(char::is_whitespace)).then(|| v.to_string())
}

impl StripeConfig {
    /// Read at every request, not at boot.
    pub fn from_env(env: &HashMap<String, String>) -> Self {
        let raw = js::trim(env.get("STRIPE_API_BASE").map(String::as_str).unwrap_or(""));
        let api_base = url::Url::parse(raw)
            .ok()
            .filter(|u| matches!(u.scheme(), "http" | "https"))
            .map(|u| format!("{}{}", u.origin().ascii_serialization(), u.path().strip_suffix('/').unwrap_or(u.path())))
            .unwrap_or_else(|| API_BASE_DEFAULT.into());
        Self { secret_key: variable(env, "STRIPE_SECRET_KEY"), webhook_secret: variable(env, "STRIPE_WEBHOOK_SECRET"), price_id: variable(env, "STRIPE_PRICE_ID"), api_base }
    }

    /// Two booleans and the installation: nothing of a key ever leaves.
    pub fn public_state(&self, installation_id: &str) -> Value {
        json!({
            "configured": self.secret_key.is_some() && self.price_id.is_some(),
            "webhookConfigured": self.webhook_secret.is_some(),
            "installationId": installation_id,
        })
    }
}

/// `Stripe-Signature`: `t=..,v1=..`, more than one `v1` during a rotation.
pub fn verify_signature(raw_body: &str, header: Option<&str>, secret: Option<&str>, now_ms: f64) -> Result<(), &'static str> {
    let secret = secret.ok_or("no_secret")?;
    let header = header.filter(|h| !js::trim(h).is_empty()).ok_or("missing_header")?;
    let mut t = None;
    let mut signatures = Vec::new();
    for piece in header.split(',') {
        let Some((k, v)) = piece.split_once('=') else { continue };
        let (k, v) = (js::trim(k), js::trim(v));
        if k == "t" && t.is_none() {
            t = Some(v);
        } else if k == "v1" && !v.is_empty() {
            signatures.push(v);
        }
    }
    let Some(t) = t.filter(|_| !signatures.is_empty()) else { return Err("malformed_header") };
    if t.is_empty() || !t.bytes().all(|b| b.is_ascii_digit()) {
        return Err("bad_timestamp");
    }
    let at_ms = t.parse::<f64>().map_err(|_| "bad_timestamp")? * 1000.0;
    if !at_ms.is_finite() {
        return Err("bad_timestamp");
    }
    if now_ms - at_ms > TOLERANCE_MS {
        return Err("too_old");
    }
    // Bun accepts any future date: such a delivery stays replayable until that date passes.
    if at_ms - now_ms > TOLERANCE_MS {
        return Err("bad_timestamp");
    }
    let mut mac = <Hmac<Sha256>>::new_from_slice(secret.as_bytes()).map_err(|_| "bad_signature")?;
    mac.update(format!("{t}.{raw_body}").as_bytes());
    let expected = js::hex(&mac.finalize().into_bytes());
    let good = signatures.iter().any(|s| js::same_bytes(s.to_lowercase().as_bytes(), expected.as_bytes()));
    good.then_some(()).ok_or("bad_signature")
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().map(js::trim).filter(|s| !s.is_empty())
}

/// The answer to a webhook delivery: signature first, over the exact bytes.
pub fn webhook(config: &StripeConfig, raw_body: &str, signature: Option<&str>, installation_id: &str, license: &LicenseService, now_ms: f64) -> (u16, Value) {
    let refuse = |status: u16, code: &str| (status, json!({ "ok": false, "code": code }));
    if let Err(reason) = verify_signature(raw_body, signature, config.webhook_secret.as_deref(), now_ms) {
        // 503 only for the missing secret: Stripe should try that one again.
        return refuse(if reason == "no_secret" { 503 } else { 400 }, reason);
    }
    let Ok(body) = serde_json::from_str::<Value>(raw_body) else { return refuse(400, "malformed_json") };
    let (Some(id), Some(kind)) = (text(&body["id"]), text(&body["type"])) else { return refuse(400, "not_an_event") };

    let data = &body["data"]["object"];
    let ack = |action: &str, applied: bool, reason: Option<&str>| {
        let mut out = json!({ "received": true, "id": id, "action": action, "applied": applied });
        if let Some(reason) = reason {
            out["reason"] = reason.into();
        }
        (200, out)
    };
    let theirs = text(&data["client_reference_id"]).or_else(|| text(&data["metadata"]["installation_id"]));
    if theirs.is_some_and(|theirs| !installation_id.is_empty() && theirs != installation_id) {
        return ack("ignore", false, Some("other_installation"));
    }
    let remove = || {
        license.remove(now_ms);
        ack("remove_license", true, None)
    };
    match kind {
        "checkout.session.completed" | "customer.subscription.created" | "customer.subscription.updated" => {
            if text(&data["status"]).is_some_and(|s| ["canceled", "unpaid", "incomplete_expired"].contains(&s)) {
                return remove();
            }
            let Some(token) = text(&data["metadata"]["license_token"]) else { return ack("ignore", false, Some("no_token_in_event")) };
            // The one door: the token is verified again there.
            let reason = license.install(token, now_ms).reason.as_str();
            if reason != "valid" {
                eprintln!("[billing] token refused on {id}: {reason}");
            }
            ack("install_token", reason == "valid", Some(reason))
        }
        "customer.subscription.deleted" => remove(),
        _ => ack("ignore", false, Some("unhandled_type")),
    }
}

/// Opens a checkout session. The return addresses come from the caller of this
/// function (the request's origin), never from the request body.
pub async fn checkout(config: &StripeConfig, installation_id: &str, body: &Value, origin: &str) -> (u16, Value) {
    let refuse = |code: &str| (409, json!({ "ok": false, "code": code }));
    let (Some(key), Some(price)) = (&config.secret_key, &config.price_id) else { return refuse("not_configured") };
    if js::trim(installation_id).is_empty() {
        return refuse("no_installation");
    }
    let seats = body["seats"].as_f64().unwrap_or(SLOTS_DEFAULT).floor();
    if !(1.0..=SEATS_MAX).contains(&seats) {
        return refuse("bad_seats");
    }
    let form = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs([
            ("mode", "subscription"),
            ("line_items[0][price]", price.as_str()),
            ("line_items[0][quantity]", &format!("{}", seats as i64)),
            ("client_reference_id", installation_id),
            ("metadata[installation_id]", installation_id),
            ("subscription_data[metadata][installation_id]", installation_id),
            ("success_url", &format!("{origin}/?billing=ok")),
            ("cancel_url", &format!("{origin}/?billing=cancelled")),
        ])
        .finish();
    let Ok(client) = crate::outbound_client::client_builder().timeout(Duration::from_secs(60)).build() else { return refuse("unreachable") };
    let sent = client
        .post(format!("{}/v1/checkout/sessions", config.api_base))
        .header("authorization", format!("Bearer {key}"))
        .header("content-type", "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .await;
    let Ok(response) = sent else { return refuse("unreachable") };
    if !response.status().is_success() {
        return refuse("upstream_error");
    }
    let answer: Value = response.bytes().await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
    match (text(&answer["url"]), text(&answer["id"])) {
        (Some(url), Some(id)) => (200, json!({ "ok": true, "url": url, "id": id })),
        _ => refuse("upstream_error"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signed(secret: &str, t: u64, body: &str) -> String {
        let mut mac = <Hmac<Sha256>>::new_from_slice(secret.as_bytes()).expect("any key length");
        mac.update(format!("{t}.{body}").as_bytes());
        format!("t={t},v1={}", js::hex(&mac.finalize().into_bytes()))
    }

    #[test]
    fn a_delivery_is_judged_by_its_signature_then_its_installation() {
        let env = HashMap::from([("STRIPE_WEBHOOK_SECRET".to_string(), "whsec_invented".to_string())]);
        let config = StripeConfig::from_env(&env);
        let license = LicenseService::new(std::env::temp_dir().join("topics-billing-none"), HashMap::new(), "mine".into());
        let body = r#"{"id":"evt_1","type":"checkout.session.completed","data":{"object":{"client_reference_id":"other"}}}"#;
        let good = signed("whsec_invented", 1000, body);
        let call = |header: Option<&str>, now: f64| webhook(&config, body, header, "mine", &license, now);
        assert_eq!(call(None, 1e6).1["code"], "missing_header");
        assert_eq!(call(Some(&good), 1e6 + TOLERANCE_MS + 1.0).1["code"], "too_old");
        assert_eq!(call(Some(&good), 1e6 - TOLERANCE_MS - 1.0).1["code"], "bad_timestamp");
        assert_eq!(call(Some(&good), 1e6 - TOLERANCE_MS).1["reason"], "other_installation");
        assert_eq!(call(Some(&signed("whsec_wrong", 1000, body)), 1e6).1["code"], "bad_signature");
        assert_eq!(call(Some(&good), 1e6).1["reason"], "other_installation");
        let bare = StripeConfig::from_env(&HashMap::new());
        assert_eq!(webhook(&bare, body, Some(&good), "mine", &license, 1e6).0, 503);
    }

    #[tokio::test]
    async fn without_a_key_nothing_leaves_the_machine() {
        let config = StripeConfig::from_env(&HashMap::new());
        assert_eq!(checkout(&config, "mine", &json!({}), "http://x").await, (409, json!({ "ok": false, "code": "not_configured" })));
    }

    /// Against a listener of this test only: the request a configured machine sends.
    #[tokio::test]
    async fn a_checkout_asks_the_configured_api() {
        use axum::extract::Request;
        let seen = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let store = seen.clone();
        let app = axum::Router::new().fallback(move |request: Request| {
            let store = store.clone();
            async move {
                let body = axum::body::to_bytes(request.into_body(), 4096).await.unwrap_or_default();
                *store.lock().unwrap_or_else(|p| p.into_inner()) = String::from_utf8_lossy(&body).into_owned();
                r#"{"url":"https://pay.invalid/s","id":"cs_1"}"#
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("loopback");
        let base = format!("http://{}", listener.local_addr().expect("address"));
        tokio::spawn(async move { axum::serve(listener, app).await });
        let env = HashMap::from([("STRIPE_API_BASE", base), ("STRIPE_SECRET_KEY", "sk_invented".into()), ("STRIPE_PRICE_ID", "price_invented".into())].map(|(k, v)| (k.to_string(), v)));
        let (status, answer) = checkout(&StripeConfig::from_env(&env), "mine", &json!({ "seats": 3.7 }), "https://host").await;
        assert_eq!((status, answer["id"].as_str()), (200, Some("cs_1")));
        let sent = seen.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert!(sent.contains("line_items%5B0%5D%5Bquantity%5D=3"), "{sent}");
        assert!(sent.contains("success_url=https%3A%2F%2Fhost%2F%3Fbilling%3Dok"), "{sent}");
    }
}
