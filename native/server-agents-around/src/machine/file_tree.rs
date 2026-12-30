//! `server/lib/file-tree.ts`. Bun serves the tree from the native walker
//! (`topics-native`) and keeps a JavaScript walk for when the addon does not load
//! or a setting turns it off. Here the walker is linked, so there is one walk.

use std::sync::Mutex;

pub use topics_native::FileNode;

/// Folders no walk or search enters: build output and caches.
pub const HEAVY_DIRS: [&str; 13] = [
    "node_modules", ".next", "dist", "build", "__pycache__", ".cache", ".turbo",
    ".vercel", ".output", "coverage", ".nyc_output", ".parcel-cache", "target",
];

const FILE_TREE_SLOW_MS: f64 = 200.0;
const FILE_TREE_REPEAT_MS: f64 = 60_000.0;

/// Says a slow walk at most once a minute.
#[derive(Default)]
pub struct FileTreeSlowLog {
    last_logged_at: Mutex<Option<f64>>,
}

impl FileTreeSlowLog {
    /// The line to log for a walk that took `duration_ms`, if any.
    pub fn line(&self, duration_ms: f64, now_ms: f64) -> Option<String> {
        let mut last = self.last_logged_at.lock().unwrap_or_else(|e| e.into_inner());
        if duration_ms <= FILE_TREE_SLOW_MS || last.is_some_and(|at| now_ms - at < FILE_TREE_REPEAT_MS) {
            return None;
        }
        *last = Some(now_ms);
        Some(format!("[FILE-TREE] {}ms", topics_server_js::round(duration_ms)))
    }
}

/// The tree behind `GET /api/files`: `root` down to `depth` levels, in the order
/// of the directory. An unreadable root is an empty tree.
pub fn walk_file_tree(root: &str, depth: u32, home: &str) -> Vec<FileNode> {
    topics_native::compute_file_tree(root, depth, Some(home)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slow_walks_are_logged_once_a_minute() {
        let log = FileTreeSlowLog::default();
        assert_eq!(log.line(200.0, 0.0), None);
        assert_eq!(log.line(201.4, 1.0).as_deref(), Some("[FILE-TREE] 201ms"));
        assert_eq!(log.line(900.0, 60_000.0), None);
        assert_eq!(log.line(900.0, 60_001.0).as_deref(), Some("[FILE-TREE] 900ms"));
    }

    #[test]
    fn heavy_folders_are_left_out_and_a_missing_root_is_empty() {
        let dir = std::env::temp_dir().join(format!("agents-around-tree-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let names: Vec<String> = walk_file_tree(dir.to_str().unwrap(), 2, "/nowhere").into_iter().map(|n| n.name).collect();
        assert_eq!(names, ["src"]);
        assert!(walk_file_tree("/does/not/exist", 2, "/nowhere").is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
