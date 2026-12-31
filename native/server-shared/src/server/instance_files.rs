//! `scripts/lib/instance-files.ts`: the one list of the files and folders that
//! follow the primary to another computer.

use crate::server::data_dir::node_join;

#[derive(Debug, serde::Serialize)]
pub struct InstanceEntry {
    pub kind: &'static str,
    pub prefix: &'static str,
    /// `state`, `secrets`, `app-data` or `data`.
    pub root: &'static str,
    pub base: &'static str,
    pub path: &'static str,
    #[serde(rename = "type")]
    pub entry_type: &'static str,
    /// Regex sources for the part of a bundle name after the prefix.
    pub accept: &'static [&'static str],
    #[serde(rename = "fallbackRoot", skip_serializing_if = "Option::is_none")]
    pub fallback_root: Option<&'static str>,
}

#[derive(Debug, Default, Clone)]
pub struct InstanceDirs {
    pub state_dir: Option<String>,
    pub secrets_dir: Option<String>,
    pub app_data_dir: Option<String>,
    pub data_dir: Option<String>,
}

pub const ID_SEGMENT: &str = "[A-Za-z0-9_-]{1,128}";
/// One path segment of an attachment.
pub const FILE_SEGMENT: &str = r"[^/\\\x00-\x1f.][^/\\\x00-\x1f]{0,254}";

macro_rules! id {
    () => {
        "[A-Za-z0-9_-]{1,128}"
    };
}
macro_rules! segment {
    () => {
        r"[^/\\\x00-\x1f.][^/\\\x00-\x1f]{0,254}"
    };
}
macro_rules! tree {
    () => {
        concat!(segment!(), "(?:/", segment!(), ")*")
    };
}
/// A topic id is also a file name.
macro_rules! topic {
    () => {
        "[A-Za-z0-9_:-]{1,128}"
    };
}

const fn state(path: &'static str, entry_type: &'static str, accept: &'static [&'static str]) -> InstanceEntry {
    InstanceEntry { kind: "state", prefix: "state", root: "state", base: "", path, entry_type, accept, fallback_root: None }
}
const fn app_data(path: &'static str, accept: &'static [&'static str]) -> InstanceEntry {
    InstanceEntry { kind: "app-data", prefix: "app-data", root: "app-data", base: "", path, entry_type: "file", accept, fallback_root: None }
}
const fn folder(name: &'static str, prefix: &'static str, root: &'static str, base: &'static str, accept: &'static [&'static str]) -> InstanceEntry {
    InstanceEntry { kind: name, prefix, root, base, path: "", entry_type: "folder", accept, fallback_root: None }
}

/// Node tokens: the credentials this primary uses to call its nodes.
pub const NODES: InstanceEntry = state(
    "nodes",
    "folder",
    &[
        concat!(r"nodes/", id!(), r"\.token"),
        concat!(r"nodes/", id!(), r"\.model-token\.sha256"),
        concat!("nodes/delegated/", id!(), "/", id!(), r"\.token"),
    ],
);
pub const LICENSE_TOKEN: InstanceEntry = state("license-token", "file", &["license-token"]);
pub const INSTALLATION_ID: InstanceEntry = InstanceEntry {
    kind: "secrets",
    prefix: "secrets",
    root: "secrets",
    base: "",
    path: "installation-id",
    entry_type: "file",
    accept: &["installation-id"],
    fallback_root: Some("state"),
};
pub const TOPIC_MEMORY: InstanceEntry = state("memory", "folder", &[concat!("memory/", topic!(), r"\.md")]);
pub const CLAUDE_CLOUD_RUNS: InstanceEntry = state(".state/claude-cloud-runs.json", "file", &[r"\.state/claude-cloud-runs\.json"]);
/// The cloud pace's last measured session cost and the sessions that ended lately.
pub const CLAUDE_CLOUD_PACE: InstanceEntry = state(".state/claude-cloud-pace.json", "file", &[r"\.state/claude-cloud-pace\.json"]);
pub const SAVING_HOLDS: InstanceEntry = state(".state/saving-holds.json", "file", &[r"\.state/saving-holds\.json"]);
pub const VAPID_KEYS: InstanceEntry = state(".state/vapid-keys.json", "file", &[r"\.state/vapid-keys\.json"]);
pub const AGENT_ENGINE: InstanceEntry = app_data("agent-engine.json", &[r"agent-engine\.json"]);
pub const WAITING_ITEMS: InstanceEntry = app_data("waiting-items.json", &[r"waiting-items\.json"]);
pub const DIGEST_STATE: InstanceEntry = app_data("decision-digest.json", &[r"decision-digest\.json"]);
pub const MEDIA: InstanceEntry = folder("media", "media", "app-data", "media", &[tree!()]);
pub const UPLOADS: InstanceEntry = folder("uploads", "uploads", "state", "uploads", &[tree!()]);
pub const CONTEXT_FILES: InstanceEntry =
    folder("context-files", "context-files", "state", "context-files", &[concat!(topic!(), "/", tree!())]);
pub const VIEWS: InstanceEntry = folder("views", "views", "data", "views", &[concat!(id!(), r"\.json")]);
pub const KEPT_TRANSCRIPTS: InstanceEntry =
    folder("kept-transcripts", "claude-transcripts", "data", "claude-transcripts", &[concat!(id!(), r"\.jsonl")]);

/// Every entry, in the order the bundle lists them.
pub const INSTANCE_ENTRIES: &[InstanceEntry] = &[
    NODES, LICENSE_TOKEN, INSTALLATION_ID, TOPIC_MEMORY, CLAUDE_CLOUD_RUNS, CLAUDE_CLOUD_PACE, VAPID_KEYS, AGENT_ENGINE, WAITING_ITEMS, DIGEST_STATE,
    SAVING_HOLDS, MEDIA, UPLOADS, CONTEXT_FILES, VIEWS, KEPT_TRANSCRIPTS,
];

fn root_dir<'a>(root: &str, dirs: &'a InstanceDirs) -> Result<&'a str, String> {
    let dir = match root {
        "state" => &dirs.state_dir,
        "secrets" => &dirs.secrets_dir,
        "app-data" => &dirs.app_data_dir,
        _ => &dirs.data_dir,
    };
    dir.as_deref().filter(|d| !d.is_empty()).ok_or_else(|| format!("the {root} folder is not known here"))
}

/// The folder a whole bundle prefix lands in.
pub fn instance_base_dir(entry: &InstanceEntry, dirs: &InstanceDirs) -> Result<String, String> {
    Ok(node_join(&[root_dir(entry.root, dirs)?, entry.base]))
}

/// Where an entry lives.
pub fn instance_entry_path(entry: &InstanceEntry, dirs: &InstanceDirs) -> Result<String, String> {
    Ok(node_join(&[&instance_base_dir(entry, dirs)?, entry.path]))
}
