//! `server/routes/topics.ts` and the route files split out of it
//! (`topics-update.ts`, `topics-projects.ts`, `topics-ui-state.ts`).
//!
//! [`dispatch`] answers the routes these files own, over [`TopicsPorts`].
//! `None`: the route belongs to another file, and the caller goes on to it.
//! No axum router yet: every route needs the topic mapping or the in-memory
//! state of another card.
//!
//! [`TopicsPorts`]: crate::ports::TopicsPorts

#[doc(hidden)]
pub mod fake;
pub mod js;
mod list;
pub mod previews;
pub mod projects;
pub mod routes;
pub mod project_archive;
pub mod ui_state;
pub mod update;

use serde_json::{json, Value};

pub use list::list_shape;
pub use routes::{dispatch, detect_localhost_auto_nav};

/// One request, as much of it as these routes read.
#[derive(Debug, Clone, Default)]
pub struct Request {
    pub method: String,
    pub path: String,
    /// Decoded query pairs.
    pub query: Vec<(String, String)>,
    /// Header names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl Request {
    pub fn param(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    /// `ctx.readJSON`: `Null` when the body is not JSON.
    pub fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Body {
    Json(Value),
    /// The bytes of a file of a changeset.
    Raw { headers: Vec<(String, String)>, bytes: Vec<u8> },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub status: u16,
    pub body: Body,
}

impl Answer {
    pub fn ok(body: Value) -> Self {
        Self { status: 200, body: Body::Json(body) }
    }

    pub fn status(status: u16, body: Value) -> Self {
        Self { status, body: Body::Json(body) }
    }

    pub fn error(status: u16, message: &str) -> Self {
        Self::status(status, json!({ "error": message }))
    }

    pub fn coded(status: u16, message: &str, code: &str) -> Self {
        Self::status(status, json!({ "error": message, "code": code }))
    }
}

#[cfg(test)]
mod tests;
