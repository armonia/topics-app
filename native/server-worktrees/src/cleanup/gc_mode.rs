//! `server/services/worktree-gc-mode.ts` and `WORKTREE_GC_MODES` of
//! `shared/worktree-settings.ts`: whether the timed cleanup removes folders or
//! only logs its plan.

use super::disk::Env;

pub const WORKTREE_GC_MODES: [&str; 2] = ["list", "remove"];
/// A removal cannot be undone: a person reads the plan and switches it on.
pub const DEFAULT_WORKTREE_GC_MODE: &str = "list";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GcMode {
    List,
    Remove,
}

/// The setting, then `TOPICS_WORKTREE_GC_MODE`, then `list`. A value nobody
/// knows never removes. A setting that could not be read is `Some("list")`.
pub fn resolve_worktree_gc_mode(setting: Option<&str>, env: Env) -> GcMode {
    let raw = setting.map(str::to_owned).or_else(|| env("TOPICS_WORKTREE_GC_MODE")).unwrap_or_default();
    if raw.trim().eq_ignore_ascii_case("remove") { GcMode::Remove } else { GcMode::List }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_explicit_remove_removes_and_the_setting_beats_the_environment() {
        let env = |v: Option<&'static str>| move |_: &str| v.map(str::to_owned);
        assert_eq!(resolve_worktree_gc_mode(None, &env(None)), GcMode::List);
        assert_eq!(resolve_worktree_gc_mode(None, &env(Some(" Remove "))), GcMode::Remove);
        assert_eq!(resolve_worktree_gc_mode(Some("list"), &env(Some("remove"))), GcMode::List);
        assert_eq!(resolve_worktree_gc_mode(Some("wipe"), &env(Some("remove"))), GcMode::List);
    }
}
