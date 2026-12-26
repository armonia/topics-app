//! `shared/connections.ts`: the connections registry.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::shared::types::wire_enum;

wire_enum! {
    AccessKind {
        BrowserSession = "browser-session",
        CliToken = "cli-token",
        Oauth = "oauth",
    }
}

wire_enum! {
    AccessStatus {
        Valid = "valid",
        Expiring = "expiring",
        Expired = "expired",
        NeedsPerson = "needs-person",
        Unknown = "unknown",
    }
}

wire_enum! {
    ConnectionRequestStatus {
        Pending = "pending",
        Approved = "approved",
        Refused = "refused",
        ResolvedByRecovery = "resolved-by-recovery",
    }
}

wire_enum! {
    ConnectionAnswer {
        Approve = "approve",
        Refuse = "refuse",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRow {
    pub id: String,
    pub name: String,
    pub kind: AccessKind,
    pub check_command: Vec<String>,
    pub renew_command: Vec<String>,
    pub used_by: String,
    pub status: AccessStatus,
    pub expires_at: Option<String>,
    pub last_check_at: Option<String>,
    pub last_renew_at: Option<String>,
    pub failed_rounds: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// A row as the list shows it: the commands stay on the server.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicConnection {
    pub id: String,
    pub name: String,
    pub kind: AccessKind,
    pub used_by: String,
    pub status: AccessStatus,
    pub expires_at: Option<String>,
    pub last_check_at: Option<String>,
    pub last_renew_at: Option<String>,
    pub failed_rounds: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
}

pub const CONNECTION_EARLY_RENEW_MS: i64 = 24 * 60 * 60 * 1000;
pub const CONNECTION_MAX_RENEW_AGE_MS: i64 = 24 * 60 * 60 * 1000;
pub const CONNECTION_ROUND_MS: i64 = 15 * 60 * 1000;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRequest {
    pub id: String,
    pub connection_id: String,
    pub service: String,
    pub account: Option<String>,
    pub status: ConnectionRequestStatus,
    pub created_at: String,
    pub resolved_at: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
