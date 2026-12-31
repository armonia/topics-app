//! `shared/worktree-settings.ts`: defaults and bounds of the worktree settings.

pub const WORKTREE_ROOT_FOLDER: &str = "worktrees";

#[derive(Debug, Clone, Copy)]
pub struct Bounds {
    pub min: i64,
    pub max: i64,
    pub default: i64,
}

pub const MAX_PER_PROJECT: Bounds = Bounds { min: 1, max: 200, default: 20 };
pub const DISK_FLOOR_GB: Bounds = Bounds { min: 1, max: 500, default: 12 };
pub const ABANDON_DAYS: Bounds = Bounds { min: 1, max: 365, default: 7 };
pub const QUARANTINE_DAYS: Bounds = Bounds { min: 1, max: 90, default: 7 };

pub const CARGO_TARGET_MODES: [&str; 2] = ["shared", "per-worktree"];
pub const GC_FOREIGN_MODES: [&str; 2] = ["off", "merged"];
pub const DEFAULT_GC_FOREIGN_MODE: &str = "merged";
pub const CLAUDE_WORKTREE_HOOK_MODES: [&str; 2] = ["off", "topics"];
pub const DEFAULT_CLAUDE_WORKTREE_HOOK_MODE: &str = "topics";

/// A number rounded into the bounds; anything else is the default.
pub fn clamp_into(value: Option<f64>, bounds: Bounds) -> i64 {
    match value.filter(|v| v.is_finite()) {
        // `Math.round`: halves go up.
        Some(v) => (topics_server_js::round(v) as i64).clamp(bounds.min, bounds.max),
        None => bounds.default,
    }
}
