//! `shared/friendship.ts`: the states of a friendship, as one person sees them.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::shared::types::wire_enum;

wire_enum! {
    FriendshipState {
        None = "none",
        PendingOut = "pending_out",
        PendingIn = "pending_in",
        Friends = "friends",
        DeclinedOut = "declined_out",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendshipEdge {
    pub person_id: String,
    pub state: FriendshipState,
    pub since: f64,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
