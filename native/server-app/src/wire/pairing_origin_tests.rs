//! What the approval card reads about where a request comes from, through the
//! routes of the server: the word follows the address of the connection.
//!
//! @covers PAIRING-01

use std::net::IpAddr;
use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use serde_json::Value;
use topics_server_core::{Caller, Role};
use tower::ServiceExt;

use crate::App;

/// A stranger knocks from `address`; the word the owner reads beside the request.
async fn word_for(app: &Arc<App>, address: &str, via_tunnel: bool) -> String {
    let router = app.router().with_state(app.ctx.clone());
    let send = |method: &str, uri: &str, caller: Caller| {
        let mut request = Request::builder().method(method).uri(uri).header("content-type", "application/json").body(Body::from("{}")).expect("request");
        request.extensions_mut().insert(caller);
        let router = router.clone();
        async move {
            let answer = router.oneshot(request).await.expect("an answer");
            let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await.expect("body");
            serde_json::from_slice::<Value>(&bytes).expect("json")
        }
    };
    let address: IpAddr = address.parse().expect("an address");
    let asked = send("POST", "/api/auth/pair/request", Caller { address, via_tunnel, ..Caller::unknown() }).await;
    let here = Caller { role: Some(Role::Owner), address: IpAddr::from([127, 0, 0, 1]), via_tunnel: false, ..Caller::unknown() };
    let pending = send("GET", "/api/auth/pair/pending", here).await;
    let row = pending["requests"].as_array().expect("requests").iter().find(|r| r["id"] == asked["requestId"]).cloned();
    row.unwrap_or_else(|| panic!("{asked} is not in {pending}"))["from"].as_str().expect("a word").to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_owner_reads_where_a_request_comes_from() {
    let app = crate::wire::nodes::test_app("pairing-origin");
    for (address, tunnel, word) in [
        ("127.0.0.1", false, "locale"),
        ("192.168.1.7", false, "lan"),
        ("::ffff:192.168.1.7", false, "lan"),
        ("172.32.0.1", false, "internet"),
        ("203.0.113.40", true, "internet"),
    ] {
        assert_eq!(word_for(&app, address, tunnel).await, word, "{address}");
    }
}

/// Through the tunnel the peer is always this computer. When the relay does not
/// say who asked, the address left is the loopback, and it is nobody's.
#[ignore = "defect: a request through the tunnel with no declared address reads «from this computer» (read() in wire/people.rs hands over the loopback peer)"]
#[tokio::test(flavor = "multi_thread")]
async fn a_request_through_the_tunnel_with_no_address_stays_unknown() {
    let app = crate::wire::nodes::test_app("pairing-origin-tunnel");
    assert_eq!(word_for(&app, "127.0.0.1", true).await, "ignota");
}
