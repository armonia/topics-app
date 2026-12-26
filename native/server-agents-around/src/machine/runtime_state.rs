//! `server/lib/runtime-state.ts`: the `.state/` folder of runtime files.

use std::path::Path;

use super::node_join;

pub const RUNTIME_STATE_FOLDER: &str = ".state";

/// The files that used to live in the state root, by name.
pub const ROOT_STATE_FILES: [&str; 7] = [
    "swap-freeze.json", "node-breakers.json", "mem-samples.json", "saving-holds.json",
    "claude-cloud-runs.json", "direct-endpoints.json", "vapid-keys.json",
];

/// Copied, not moved: a rolled-back release must still find them.
const COPIED_FILES: [&str; 2] = ["vapid-keys.json", "direct-endpoints.json"];

pub fn runtime_state_path(state_dir: &str, name: &str) -> String {
    node_join(&[state_dir, RUNTIME_STATE_FOLDER, name])
}

/// Moves every old root file under `.state/`; a file already there wins.
pub fn migrate_root_state_files(state_dir: &str, log: &mut dyn FnMut(String)) -> Vec<&'static str> {
    let mut moved = Vec::new();
    for name in ROOT_STATE_FILES {
        let from = node_join(&[state_dir, name]);
        let to = runtime_state_path(state_dir, name);
        if !Path::new(&from).exists() || Path::new(&to).exists() {
            continue;
        }
        let result = std::fs::create_dir_all(node_join(&[state_dir, RUNTIME_STATE_FOLDER])).and_then(|()| {
            if COPIED_FILES.contains(&name) { std::fs::copy(&from, &to).map(|_| ()) } else { std::fs::rename(&from, &to) }
        });
        match result {
            Ok(()) => moved.push(name),
            Err(err) => log(format!("[state] could not move {name} to {RUNTIME_STATE_FOLDER}/: {err}")),
        }
    }
    if !moved.is_empty() {
        log(format!("[state] moved to {RUNTIME_STATE_FOLDER}/: {}", moved.join(", ")));
    }
    moved
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moves_copies_and_leaves_a_live_file_alone() {
        let dir = std::env::temp_dir().join(format!("agents-around-state-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".state")).unwrap();
        for name in ["mem-samples.json", "vapid-keys.json", "swap-freeze.json"] {
            std::fs::write(dir.join(name), "old").unwrap();
        }
        std::fs::write(dir.join(".state/swap-freeze.json"), "live").unwrap();
        let mut lines = Vec::new();
        let moved = migrate_root_state_files(dir.to_str().unwrap(), &mut |l| lines.push(l));
        assert_eq!(moved, ["mem-samples.json", "vapid-keys.json"]);
        assert!(!dir.join("mem-samples.json").exists() && dir.join("vapid-keys.json").exists());
        assert_eq!(std::fs::read_to_string(dir.join(".state/swap-freeze.json")).unwrap(), "live");
        assert_eq!(lines, ["[state] moved to .state/: mem-samples.json, vapid-keys.json"]);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
