//! What area `security` needs from parts owned by other cards.
//!
//! Synchronous: whoever wires an async implementation calls from a blocking thread.

use std::path::Path;

use serde_json::Value;

/// `scripts/lib/state/atomic-write.ts`: temp next to the file, then rename over it.
pub trait AtomicWrite: Send + Sync {
    fn write_atomic(&self, path: &Path, data: &[u8], mode: u32) -> std::io::Result<()>;
}

/// One subject a grant can name (`server/lib/principals.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Principal {
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Principals {
    pub list: Vec<Principal>,
    pub person_id: Option<String>,
    /// The person is not an owner of this installation.
    pub confined: bool,
    pub rev: i64,
}

/// `server/lib/{principals,grants,grants-query}.ts`.
pub trait Grants: Send + Sync {
    fn principals_rev(&self) -> i64;
    fn resolve_principals(&self, device_id: &str) -> Principals;
    fn is_guest_safe_frame(&self, kind: &str) -> bool;
    fn has_grant(&self, principals: &[Principal], resource: &str, id: &str) -> bool;
}

/// `scripts/lib/orgs.ts`.
pub trait Orgs {
    fn acting_person_id(&self, device_id: Option<&str>) -> Option<String>;
}

/// `server/services/node-client.ts`.
pub trait NodeRevoker {
    fn revoke_delegated_request(&self, base_url: &str, request_id: &str, claim: Option<&str>, capability_id: Option<&str>) -> Result<(), String>;
}

/// The board's answer to a delete.
#[derive(Debug, Clone)]
pub struct BoardAnswer {
    pub status: u16,
    pub body: Option<Value>,
}

/// The board routes (`DELETE` of a task). `Ok(None)` is no response at all.
pub trait BoardTasks {
    fn delete_task(&self, project_id: &str, task_id: &str) -> Result<Option<BoardAnswer>, String>;
}

/// `server/notification-registry.ts`.
pub trait Notifications {
    fn record(&self, notification: Value);
}

/// `server/services/{app-settings,profile-stats}.ts`.
pub trait ProfileSource: Send + Sync {
    /// The `AppSettings` object, camelCase keys.
    fn app_settings(&self) -> Value;
    /// `profileStatsCached`, or why it failed.
    fn profile_stats(&self) -> Result<Value, String>;
    /// Display name of the default installation owner.
    fn owner_name(&self) -> Option<String>;
}

/// `server/providers/native/{base-url,long-window}.ts` plus the HTTP client
/// towards the model API and the Claude login of this machine.
pub trait ModelUpstream: Send + Sync + 'static {
    fn messages_url(&self) -> String;
    /// `betaHeader(false)`: the comma separated betas every call needs.
    fn beta_header(&self) -> String;
    fn access_token(&self) -> futures_util::future::BoxFuture<'_, Option<String>>;
    fn recover_after_401(&self, stale: String) -> futures_util::future::BoxFuture<'_, Option<String>>;
    fn send(&self, url: String, headers: Vec<(String, String)>, body: bytes_type::Bytes) -> futures_util::future::BoxFuture<'_, Result<UpstreamResponse, String>>;
    /// The machine of a token still has a row.
    fn machine_exists(&self, machine_id: &str) -> bool;
}

pub mod bytes_type {
    pub use axum::body::Bytes;
}

pub struct UpstreamResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: axum::body::Body,
}
