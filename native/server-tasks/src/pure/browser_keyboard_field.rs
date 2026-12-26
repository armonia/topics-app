//! `shared/browser-keyboard-field.ts`: the field a remote page has focused, as
//! the server sends it. The keyboard profile is the client's business.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteField {
    pub tag: String,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enter_key_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_capitalize: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_correct: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spell_check: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_form: Option<bool>,
}
