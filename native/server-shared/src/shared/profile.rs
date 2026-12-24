//! `shared/profile.ts`: the two shapes of a profile that cross the wire.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfilePrivacy {
    pub show_profile: bool,
    pub show_stats: bool,
    pub show_email: bool,
    pub show_followers: bool,
    pub show_presence: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FollowCounts {
    pub followers: f64,
    pub following: f64,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
