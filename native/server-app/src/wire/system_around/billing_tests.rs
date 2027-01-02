//! The subscription checkout asks for the person's signature once a key is
//! registered, before Stripe is asked anything.
//!
//! @covers PERSON-SIG-17

use axum::body::Body;
use axum::handler::Handler;
use axum::http::{HeaderMap, HeaderValue, Request};
use axum::routing::any_service;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use topics_server_core::Caller;
use topics_server_system_around::security::person_key::PersonKeys;

use super::*;

const SEATS: &str = r#"{"seats":3}"#;

fn interface() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("x-topics-action-origin", HeaderValue::from_static("interface"));
    headers
}

fn signed(key: &SigningKey, nonce: u8, body: &str) -> HeaderMap {
    let (ts, nonce) = (now_ms(), format!("{nonce:032x}"));
    let digest: String = Sha256::digest(body.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let signature = key.sign(format!("v2\nPOST\n/api/billing/checkout\n{digest}\n{ts}\n{nonce}").as_bytes());
    let value = format!("{ts}.{nonce}.{}", base64::engine::general_purpose::STANDARD.encode(signature.to_bytes()));
    let mut headers = interface();
    headers.insert("x-topics-person-signature", HeaderValue::from_str(&value).expect("header"));
    headers
}

/// The status of a checkout and the code of its refusal, if any.
async fn checkout(app: &Arc<App>, headers: HeaderMap) -> (u16, Option<String>) {
    let router = app.router().with_state(app.ctx.clone());
    let mut request = Request::builder().method("POST").uri("/api/billing/checkout").body(Body::from(SEATS)).expect("request");
    *request.headers_mut() = headers;
    request.extensions_mut().insert(Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
    let response = Handler::call(any_service(router), request, ()).await;
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.expect("body");
    let code = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v["code"].as_str().map(str::to_string));
    (status, code)
}

fn refused() -> (u16, Option<String>) {
    (403, Some("person_only".to_string()))
}

/// @covers PERSON-SIG-02
#[tokio::test(flavor = "multi_thread")]
async fn with_a_key_only_the_person_opens_a_checkout() {
    let app = crate::wire::nodes::test_app("billing-signed");
    let keys = PersonKeys::new(app.ctx.home.clone(), None, None);
    app.services.put(Arc::new(keys));
    let (mine, theirs) = (SigningKey::from_bytes(&[1; 32]), SigningKey::from_bytes(&[2; 32]));

    // With no key it behaves as before: nothing is asked.
    assert_ne!(checkout(&app, HeaderMap::new()).await.0, 403);

    let public = base64::engine::general_purpose::STANDARD.encode(mine.verifying_key().to_bytes());
    tokio::task::block_in_place(|| Person::new(&app, &app.ctx).keys().write(&public, false)).expect("installed");

    assert_eq!(checkout(&app, HeaderMap::new()).await, refused());
    assert_eq!(checkout(&app, interface()).await, refused(), "the mark alone is not the person");
    assert_eq!(checkout(&app, signed(&theirs, 1, SEATS)).await, refused(), "another key");
    assert_eq!(checkout(&app, signed(&mine, 2, r#"{"seats":2}"#)).await, refused(), "another body");
    let mut agent = signed(&mine, 3, SEATS);
    agent.insert("authorization", HeaderValue::from_static("Bearer agent-token"));
    assert_eq!(checkout(&app, agent).await, refused(), "an agent credential");

    let once = signed(&mine, 4, SEATS);
    assert_ne!(checkout(&app, once.clone()).await.0, 403, "the person's signature passes");
    assert_eq!(checkout(&app, once).await, refused(), "and passes once");
}
