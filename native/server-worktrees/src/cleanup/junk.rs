//! `server/services/worktree-junk.ts`: what a checkout holds that is nobody's work.

/// Is this path something Topics or a tool writes by itself?
pub fn is_worktree_junk(path: &str) -> bool {
    path.starts_with(".topics-daemon/") || path.starts_with("graphify-out/") || path == ".claude-task-summary.md"
}

/// The paths of a `status --porcelain` that are somebody's work.
pub fn real_dirt_paths(porcelain: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in porcelain.split('\n').filter(|l| !l.is_empty()) {
        let mut chars = line.chars();
        let renamed = chars.by_ref().take(2).any(|c| c == 'R' || c == 'C');
        let rest: String = line.chars().skip(3).collect();
        let paths: Vec<&str> = if renamed { rest.split(" -> ").collect() } else { vec![&rest] };
        for raw in paths {
            let path = raw.strip_prefix('"').unwrap_or(raw);
            let path = path.strip_suffix('"').unwrap_or(path);
            if !is_worktree_junk(path) {
                out.push(path.to_owned());
            }
        }
    }
    out
}
