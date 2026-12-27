//! `server/routes/permission.ts` and `server/routes/topics-tool-response.ts`.
//!
//! No route is claimed: every one of them needs state another card holds (the
//! rendez-vous maps, the grants, the person check), so the handlers are
//! functions over [`crate::ports::PermissionPorts`] and
//! [`crate::ports::ToolResponsePorts`].

pub mod job_switch;
pub(crate) mod jsval;
pub mod permission;
pub mod tool_response;

use serde_json::{json, Value};

/// A status and a JSON body: what `ctx.json` and `ctx.errorResponse` send.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub status: u16,
    pub body: Value,
}

impl Answer {
    pub fn ok(body: Value) -> Self {
        Self { status: 200, body }
    }

    pub fn status(status: u16, body: Value) -> Self {
        Self { status, body }
    }

    pub fn error(status: u16, message: &str) -> Self {
        Self::status(status, json!({ "error": message }))
    }
}

#[cfg(test)]
use crate::ports;
#[cfg(test)]
#[path = "scripted.rs"]
pub(crate) mod scripted;
#[cfg(test)]
mod tests;
