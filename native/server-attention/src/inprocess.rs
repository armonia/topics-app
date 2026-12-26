//! A read asked to the server's own routes without a socket, for what another
//! area owns and serves (the cards of every board).

use axum::body::Body;
use axum::http::Request;
use axum::Router;
use serde_json::Value;
use tower::ServiceExt;

const MAX_ANSWER: usize = 32 * 1024 * 1024;

/// `GET path` as this computer's owner; `(status, body)`, `Null` when not JSON.
pub async fn get<S: Clone + Send + Sync + 'static>(router: Router<S>, state: S, caller: topics_server_core::Caller, path: &str) -> Result<(u16, Value), String> {
    let mut request = Request::builder().uri(path).body(Body::empty()).map_err(|e| e.to_string())?;
    request.extensions_mut().insert(caller);
    let response = router.with_state(state).oneshot(request).await.map_err(|e| e.to_string())?;
    let status = response.status().as_u16();
    let body = axum::body::to_bytes(response.into_body(), MAX_ANSWER).await.map_err(|e| e.to_string())?;
    Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null)))
}
