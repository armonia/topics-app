//! `shared/file-tree.ts`: a node of the tree `GET /api/files` returns.

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct FileNode {
    pub name: String,
    /// "file" or "dir".
    #[serde(rename = "type")]
    pub kind: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<FileNode>>,
}
