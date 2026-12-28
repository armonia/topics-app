//! `shared/api-provider-credentials.ts`.

use crate::shared::types::wire_enum;

wire_enum! {
    /// Provider whose API credentials Topics can store locally.
    ApiProviderName {
        Openai = "openai",
        Claude = "claude",
    }
}
