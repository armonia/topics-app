//! `shared/chat-move.ts`: where a move puts a chat.

/// For each field, `None` keeps what the chat has and `Some(None)` clears it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChatDestination {
    pub parent: Option<Option<String>>,
    pub project_path: Option<Option<String>>,
}

impl ChatDestination {
    pub fn from_json(value: &serde_json::Value) -> Self {
        let field = |name: &str| value.get(name).map(|v| v.as_str().map(str::to_string));
        Self { parent: field("parent"), project_path: field("projectPath") }
    }

    pub fn to_json(&self) -> serde_json::Value {
        let mut out = serde_json::Map::new();
        if let Some(parent) = &self.parent {
            out.insert("parent".into(), parent.clone().into());
        }
        if let Some(path) = &self.project_path {
            out.insert("projectPath".into(), path.clone().into());
        }
        out.into()
    }
}
