//! The answers of `ctx.json` and `ctx.errorResponse` (`server/utils.ts`).

use axum::body::Body;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use serde::Serialize;
use serde_json::{json, Value};

pub struct Reply;

impl Reply {
    /// `ctx.json(data)`: 200, never stored. Keys leave in the order of the type.
    pub fn json(data: impl Serialize) -> Response {
        Self::json_status(200, data)
    }

    pub fn json_status(status: u16, data: impl Serialize) -> Response {
        match serde_json::to_value(data) {
            Ok(value) => Self::json_value(status, &value),
            Err(error) => Self::error(500, &error.to_string()),
        }
    }

    /// `json_status` of a value already built: `to_value` would copy it whole,
    /// and a list of chats is a megabyte of it.
    pub fn json_value(status: u16, value: &Value) -> Response {
        let mut response = build(status, value);
        response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response
    }

    /// `ctx.errorResponse(status, message)`: `{"error": message}`.
    pub fn error(status: u16, message: &str) -> Response {
        build(status, &json!({ "error": message }))
    }
}

fn build(status: u16, value: &Value) -> Response {
    let mut response = Response::new(Body::from(crate::js::stringify(value)));
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}
