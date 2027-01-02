//! The round over the cargo folders the working copies share.

use std::path::{Path, PathBuf};

use topics_server_core::{paths, Db};
use topics_server_worktrees::api as wt;
use topics_server_worktrees::cleanup::disk::process_env;

use crate::wire::worktrees::gate::cleanup_mode_now;
use crate::wire::worktrees::host::worktree_root_in;

/// Most the shared cargo folder of one project may hold, in GB.
/// `TOPICS_CARGO_CACHE_MAX_GB` changes it, 0 switches it off.
const CEILING_GB: u64 = 8;

fn ceiling(written: Option<String>) -> Option<u64> {
    let gb = written.and_then(|v| v.trim().parse::<u64>().ok()).unwrap_or(CEILING_GB);
    (gb > 0).then(|| gb.saturating_mul(1 << 30))
}

/// A cargo with its folder in one of our roots. Processes that cannot be read count as one.
fn cargo_at_work(roots: &[PathBuf]) -> bool {
    let Ok(processes) = wt::read_process_cwds() else { return true };
    let is_cargo = |command: &str| Path::new(command).file_name().is_some_and(|name| name.to_string_lossy().starts_with("cargo"));
    processes.iter().any(|p| is_cargo(&p.command) && roots.iter().any(|root| paths::is_inside(Path::new(&p.cwd), root)))
}

/// `list` and the switch-off file in `reports` hold it, like every other removal.
pub fn hold_ceiling(db: &Db, reports: &Path) {
    let Some(max) = ceiling(process_env("TOPICS_CARGO_CACHE_MAX_GB")) else { return };
    if wt::idle_sweep_off_reason(&process_env, reports).is_some() || cleanup_mode_now(db).mode == wt::GcMode::List {
        return;
    }
    let roots = [worktree_root_in(db), wt::default_worktree_root_dir(&process_env)];
    for done in wt::trim_cargo_folders(&roots, max, &|| cargo_at_work(&roots)) {
        let rest = if done.after > max { "; the rest is in use" } else { "" };
        println!(
            "[cargo-folder] {}: {} MB freed, {} MB left, ceiling {} MB{rest}",
            done.folder.display(),
            (done.before.saturating_sub(done.after)) >> 20,
            done.after >> 20,
            max >> 20
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ceiling_is_eight_gigabytes_unless_written_and_zero_switches_it_off() {
        let gb = |written: Option<&str>| ceiling(written.map(str::to_owned)).map(|bytes| bytes >> 30);
        assert_eq!((gb(None), gb(Some("x")), gb(Some(" 20 ")), gb(Some("0"))), (Some(8), Some(8), Some(20), None));
    }
}
