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

    /// `conditionalJson` (`server/lib/conditional-json.ts`): a 200 carries the
    /// `ETag` of its body, and a caller that sends it back gets an empty 304.
    pub fn conditional(value: &Value, if_none_match: Option<&str>) -> Response {
        let body = crate::js::stringify(value);
        let tag = crate::etag::tag(body.as_bytes());
        let unchanged = if_none_match == Some(tag.as_str());
        let mut response = Response::new(Body::from(if unchanged { String::new() } else { body }));
        *response.status_mut() = if unchanged { StatusCode::NOT_MODIFIED } else { StatusCode::OK };
        let headers = response.headers_mut();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        headers.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, HeaderValue::from_static("ETag"));
        if let Ok(tag) = HeaderValue::from_str(&tag) {
            headers.insert(header::ETAG, tag);
        }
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
