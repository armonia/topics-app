//! `server/services/worktree-scratch.ts`: the checkouts nobody keeps, under
//! `{root}/_scratch/{kind}`. `_` can never start a project slug.

use std::path::{Path, PathBuf};

use sha1::{Digest, Sha1};
use topics_server_files::paths;

use super::disk::names_in;
use crate::ports::WorktreePorts;

const SCRATCH_FOLDER: &str = "_scratch";
/// What `discardWorktree` adds to the name of the copy it moves aside.
const ASIDE_MARK: &str = ".discarded-";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScratchKind {
    Land,
    Realign,
    Integration,
    NodeChecks,
    NodeProofs,
    NativeChat,
}

/// The kinds with no lease of their own: what a restart cut is swept at boot.
pub const SWEPT_AT_BOOT: [ScratchKind; 4] = [ScratchKind::Land, ScratchKind::Realign, ScratchKind::Integration, ScratchKind::NodeProofs];

impl ScratchKind {
    pub fn folder(self) -> &'static str {
        match self {
            ScratchKind::Land => "land",
            ScratchKind::Realign => "realign",
            ScratchKind::Integration => "integrazione",
            ScratchKind::NodeChecks => "node-checks",
            ScratchKind::NodeProofs => "node-proofs",
            ScratchKind::NativeChat => "native-chat",
        }
    }
}

pub fn scratch_dir(kind: ScratchKind, root: &Path) -> PathBuf {
    root.join(SCRATCH_FOLDER).join(kind.folder())
}

pub fn ensure_scratch_dir(kind: ScratchKind, root: &Path) -> std::io::Result<PathBuf> {
    let dir = scratch_dir(kind, root);
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn sha1_hex(text: &str, length: usize) -> String {
    let hex: String = Sha1::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    hex.chars().take(length).collect()
}

/// A stable short name for a checkout, from what it is for.
pub fn scratch_id(parts: &[&str]) -> String {
    sha1_hex(&parts.join("\n"), 16)
}

/// Discards what an earlier process left; answers the folders.
pub fn sweep_scratch(ports: &dyn WorktreePorts, root: &Path, kinds: &[ScratchKind]) -> Result<Vec<PathBuf>, String> {
    let mut gone = Vec::new();
    for kind in kinds {
        let dir = scratch_dir(*kind, root);
        let names = names_in(&dir).unwrap_or_default();
        let mut entries: Vec<&str> = Vec::new();
        for name in &names {
            // A copy moved aside goes with the folder it came from.
            let entry = name.split(ASIDE_MARK).next().unwrap_or(name);
            if !entry.is_empty() && !entries.contains(&entry) {
                entries.push(entry);
            }
        }
        for entry in entries {
            let aside = format!("{entry}{ASIDE_MARK}");
            let copies = names.iter().filter(|n| n.starts_with(&aside)).map(String::as_str);
            let repo = std::iter::once(entry).chain(copies).find_map(|n| ports.repo_of(&dir.join(n)));
            let path = dir.join(entry);
            ports.discard(repo.as_deref(), &path)?;
            gone.push(path);
        }
    }
    Ok(gone)
}

/// Where node checkouts lived before they moved under the root: only to sweep it.
pub fn legacy_node_check_root(home: &Path, tmp: &Path, default_home: &Path) -> PathBuf {
    let home = paths::resolve(home);
    if home == paths::resolve(default_home) {
        return tmp.join("topics-node-checks");
    }
    tmp.join(format!("topics-node-checks-{}", sha1_hex(&paths::text(&home), 8)))
}
