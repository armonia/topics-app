//! `shared/account.ts`: the vocabulary of the account.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::shared::types::wire_enum;

wire_enum! {
    /// Why a gesture was refused. A closed list, in the order it was born.
    CodiceAccount {
        NotConfigured = "not_configured",
        ServiceUnreachable = "service_unreachable",
        ServiceRefused = "service_refused",
        RateLimited = "rate_limited",
        BadResponse = "bad_response",
        InvalidEmail = "invalid_email",
        BadCode = "bad_code",
        NoPerson = "no_person",
        AlreadyLinkedOther = "already_linked_other",
        BelongsToOtherPerson = "belongs_to_other_person",
        PersonRevoked = "person_revoked",
        Unavailable = "unavailable",
    }
}

pub const CODICI_ACCOUNT: &[CodiceAccount] = CodiceAccount::ALL;

/// What `GET /api/auth/account` answers.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountState {
    pub configured: bool,
    pub linked: bool,
    pub account_id: Option<String>,
    pub email: Option<String>,
    pub person_id: Option<String>,
    pub person_name: Option<String>,
    pub linked_at: Option<f64>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
