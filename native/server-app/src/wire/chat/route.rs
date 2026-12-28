//! A request to the server's own routes, without a socket: what Bun does when
//! it hands a `Request` to `topicsRouter`.

use std::future::poll_fn;
use std::pin::Pin;
use std::sync::Arc;

use axum::body::{Body, HttpBody};
use axum::handler::Handler;
use axum::http::{header, Method, Request, Response};
use axum::routing::any_service;
use serde_json::Value;
use topics_server_core::Caller;

use crate::App;

/// `POST path` with a JSON body, as a caller on this machine.
pub(crate) async fn post(app: &Arc<App>, path: &str, body: String) -> Result<Response<Body>, String> {
    send(app, Method::POST, path, body).await
}

/// `POST /api/chat` with the sender the server declares for it.
pub(crate) async fn post_from(app: &Arc<App>, body: String, sender: Value) -> Result<Response<Body>, String> {
    ask(app, Method::POST, "/api/chat", body, Some(sender)).await
}

/// The same with any method.
pub(crate) async fn send(app: &Arc<App>, method: Method, path: &str, body: String) -> Result<Response<Body>, String> {
    ask(app, method, path, body, None).await
}

async fn ask(app: &Arc<App>, method: Method, path: &str, body: String, sender: Option<Value>) -> Result<Response<Body>, String> {
    let router = app.router().with_state(app.ctx.clone());
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .map_err(|e| e.to_string())?;
    request.extensions_mut().insert(Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
    // Every caller is code of the server: the marks of its wakes are its own.
    request.extensions_mut().insert(crate::wire::chat_api::turn::OwnWords(sender));
    // Only the abort is an `internalRequest` in Bun; a resend of a message is not.
    if path == "/api/chat/abort" {
        request.extensions_mut().insert(crate::wire::chat_api::turn::ServerBuilt);
    }
    Ok(Handler::call(any_service(router), request, ()).await)
}

/// The next piece of a streaming body; `None` at its end.
pub(crate) async fn next_chunk(body: &mut Body) -> Result<Option<Vec<u8>>, String> {
    loop {
        let frame = poll_fn(|cx| Pin::new(&mut *body).poll_frame(cx)).await;
        match frame {
            None => return Ok(None),
            Some(Err(error)) => return Err(error.to_string()),
            // Trailers carry no text.
            Some(Ok(frame)) => {
                if let Ok(data) = frame.into_data() {
                    return Ok(Some(data.to_vec()));
                }
            }
        }
    }
}

/// Reads a body to its end and throws it away: cancelling it would end the turn.
pub(crate) async fn drain(mut body: Body) -> Result<(), String> {
    while next_chunk(&mut body).await?.is_some() {}
    Ok(())
}
