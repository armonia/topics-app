//! `shared/project-scripts.ts`: a script detected in a project.

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DetectedScript {
    /// `<manifest>#<name>`, the key it is launched with.
    pub id: String,
    pub name: String,
    pub detail: String,
    pub argv: Vec<String>,
    pub from: String,
}
