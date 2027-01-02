//! The production transport: one POST, TLS with the roots of the system.
//! Redirects are not followed. `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and
//! `NO_PROXY` are obeyed, as `fetch` of Bun obeys them.

use std::sync::OnceLock;
use std::time::Duration;

use super::delivery::{PushResponse, PushTransport, SendFuture};
use super::webpush::PushRequest;

const SEND_TIMEOUT: Duration = Duration::from_secs(15);
/// The push services answer a short reason; nothing longer is read.
const MAX_ANSWER: usize = 64 * 1024;

pub struct HttpTransport;

fn client() -> Result<reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT.get_or_init(|| crate::outbound_client::client_builder().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())).clone()
}

async fn send(push: PushRequest) -> Result<PushResponse, String> {
    let method = reqwest::Method::from_bytes(push.method.as_bytes()).map_err(|e| e.to_string())?;
    let mut request = client()?.request(method, &push.endpoint);
    for (name, value) in &push.headers {
        // `content-length` is the client's own: set twice, a push service refuses it.
        if !name.eq_ignore_ascii_case("content-length") {
            request = request.header(*name, value);
        }
    }
    let mut response = request.body(push.body.unwrap_or_default()).send().await.map_err(|e| e.to_string())?;
    let status = response.status().as_u16();
    let mut read = Vec::new();
    while let Ok(Some(data)) = response.chunk().await {
        read.extend_from_slice(&data);
        if read.len() > MAX_ANSWER {
            break;
        }
    }
    Ok(PushResponse { status, text: String::from_utf8_lossy(&read).into_owned() })
}

impl PushTransport for HttpTransport {
    fn send(&self, request: PushRequest) -> SendFuture {
        Box::pin(async move { tokio::time::timeout(SEND_TIMEOUT, send(request)).await.map_err(|_| "The operation timed out.".to_string())? })
    }
}
