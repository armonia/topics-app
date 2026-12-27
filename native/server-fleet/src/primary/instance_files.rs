//! The closed list of the files that follow the primary (`instance-files.ts`).

use crate::ports::primary::InstanceEntry;

/// `ID_SEGMENT`.
pub const ID_SEGMENT: &str = "[A-Za-z0-9_-]{1,128}";
const TOPIC_ID: &str = "[A-Za-z0-9_:-]{1,128}";
/// One segment of an attachment name: no separator, control character or leading dot.
const FILE_SEGMENT: &str = r"[^/\\\x00-\x1f.][^/\\\x00-\x1f]{0,254}";

fn entry(kind: &str, prefix: &str, root: &str, base: &str, path: &str, accept: Vec<String>) -> InstanceEntry {
    InstanceEntry {
        kind: kind.into(),
        prefix: prefix.into(),
        root: root.into(),
        base: base.into(),
        path: path.into(),
        accept,
        fallback_root: None,
    }
}

/// `INSTANCE_ENTRIES`, in the order the bundle lists them.
pub fn entries() -> Vec<InstanceEntry> {
    let tree = format!("{FILE_SEGMENT}(?:/{FILE_SEGMENT})*");
    let state = |path: &str, accept: Vec<String>| entry("state", "state", "state", "", path, accept);
    let app = |path: &str| entry("app-data", "app-data", "app-data", "", path, vec![path.replace('.', r"\.")]);
    let nodes = state(
        "nodes",
        vec![
            format!(r"nodes/{ID_SEGMENT}\.token"),
            format!(r"nodes/{ID_SEGMENT}\.model-token\.sha256"),
            format!(r"nodes/delegated/{ID_SEGMENT}/{ID_SEGMENT}\.token"),
        ],
    );
    let mut installation = entry("secrets", "secrets", "secrets", "", "installation-id", vec!["installation-id".into()]);
    installation.fallback_root = Some("state".into());
    let single = |path: &str| state(path, vec![path.replace('.', r"\.")]);
    vec![
        nodes,
        single("license-token"),
        installation,
        state("memory", vec![format!(r"memory/{TOPIC_ID}\.md")]),
        single(".state/claude-cloud-runs.json"),
        single(".state/claude-cloud-pace.json"),
        single(".state/vapid-keys.json"),
        app("agent-engine.json"),
        app("waiting-items.json"),
        app("decision-digest.json"),
        single(".state/saving-holds.json"),
        entry("media", "media", "app-data", "media", "", vec![tree.clone()]),
        entry("uploads", "uploads", "state", "uploads", "", vec![tree.clone()]),
        entry("context-files", "context-files", "state", "context-files", "", vec![format!("{TOPIC_ID}/{tree}")]),
        entry("views", "views", "data", "views", "", vec![format!(r"{ID_SEGMENT}\.json")]),
        entry("kept-transcripts", "claude-transcripts", "data", "claude-transcripts", "", vec![format!(r"{ID_SEGMENT}\.jsonl")]),
    ]
}
