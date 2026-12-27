//! `shared/tool-phrase.ts`: the types the server's model fallback exchanges
//! (`server/services/tool-phrase-fallback.ts`). `toolPhrase` itself is called
//! by the client alone and stays there.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolCategory {
    Read,
    Write,
    Search,
    Network,
    Browser,
    Shell,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Phrase {
    pub text: String,
    pub category: ToolCategory,
    /// True when only the humanized name was available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guessed: Option<bool>,
}
