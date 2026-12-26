//! `shared/browser-site-record.ts`: one site's data, as shown before deleting it.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SiteDataRecord {
    #[serde(rename = "displayName")]
    pub display_name: String,
    pub types: Vec<String>,
}
