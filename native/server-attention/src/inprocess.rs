//! A read asked to the server's own routes without a socket, for what another
//! area owns and serves (the cards of every board).

use axum::body::Body;
use axum::http::Request;
use axum::Router;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tower::ServiceExt;

const MAX_ANSWER: usize = 32 * 1024 * 1024;

/// `GET path` as this computer's owner; `(status, body)`, `Null` when not JSON.
pub async fn get<S: Clone + Send + Sync + 'static>(router: Router<S>, state: S, caller: topics_server_core::Caller, path: &str) -> Result<(u16, Value), String> {
    let (status, body) = get_as(router, state, caller, path).await?;
    Ok((status, body.unwrap_or(Value::Null)))
}

/// The same read as `T`, `None` when it is not one: of a long answer only the
/// fields asked for are built.
pub async fn get_as<S: Clone + Send + Sync + 'static, T: DeserializeOwned>(router: Router<S>, state: S, caller: topics_server_core::Caller, path: &str) -> Result<(u16, Option<T>), String> {
    let mut request = Request::builder().uri(path).body(Body::empty()).map_err(|e| e.to_string())?;
    request.extensions_mut().insert(caller);
    let response = router.with_state(state).oneshot(request).await.map_err(|e| e.to_string())?;
    let status = response.status().as_u16();
    let body = axum::body::to_bytes(response.into_body(), MAX_ANSWER).await.map_err(|e| e.to_string())?;
    Ok((status, topics_server_core::off_the_loop(|| serde_json::from_slice(&body).ok())))
}
