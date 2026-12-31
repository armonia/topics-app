//! `shared/migration-numbers.ts`: when two migrations contend for a number.

use std::collections::HashMap;

use crate::ports::js_text;

pub const MIGRATIONS_DIR: &str = "runtime/db/migrations";
/// Where a base or a branch from before the move keeps them: read with [`MIGRATIONS_DIR`].
pub const LEGACY_MIGRATIONS_DIR: &str = "server/db/migrations";

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Collision {
    pub version: f64,
    /// Every distinct file name claiming the number, sorted.
    pub files: Vec<String>,
    /// Those not on the base.
    pub introduced: Vec<String>,
}

fn last_segment(path: &str) -> &str {
    js_text::trim(path).rsplit(['\\', '/']).next().unwrap_or("")
}

/// The digits of `^(\d+)-.+\.sql$`.
fn number_of(name: &str) -> Option<&str> {
    let digits = name.len() - name.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let rest = name[digits..].strip_prefix('-')?.strip_suffix(".sql")?;
    (digits > 0 && !rest.is_empty() && !rest.contains(js_text::is_terminator)).then(|| &name[..digits])
}

/// Valid migration file names, without repeats and sorted.
pub fn migration_file_names(paths: &[String]) -> Vec<String> {
    let mut names: Vec<String> = paths.iter().map(|p| last_segment(p)).filter(|n| number_of(n).is_some()).map(String::from).collect();
    names.sort_by(|a, b| js_text::cmp(a, b));
    names.dedup();
    names
}

/// A counter claimed by two different names; 14-digit timestamps never collide.
pub fn find_number_collisions(branch_files: &[String], base_files: &[String]) -> Vec<Collision> {
    let counters = |files: &[String]| -> Vec<String> {
        migration_file_names(files).into_iter().filter(|f| number_of(f).is_some_and(|n| n.len() != 14)).collect()
    };
    let (branch, base) = (counters(branch_files), counters(base_files));
    let mut order: Vec<u64> = Vec::new();
    let mut by_version: HashMap<u64, Vec<String>> = HashMap::new();
    for file in branch.iter().chain(&base) {
        let Some(version) = number_of(file).and_then(|n| n.parse::<f64>().ok()) else { continue };
        let set = by_version.entry(version.to_bits()).or_insert_with(|| {
            order.push(version.to_bits());
            Vec::new()
        });
        if !set.contains(file) {
            set.push(file.clone());
        }
    }
    let mut collisions: Vec<Collision> = order
        .into_iter()
        .filter_map(|bits| {
            let mut files = by_version.remove(&bits)?;
            if files.len() < 2 {
                return None;
            }
            files.sort_by(|a, b| js_text::cmp(a, b));
            let introduced = files.iter().filter(|f| !base.contains(f)).cloned().collect();
            Some(Collision { version: f64::from_bits(bits), files, introduced })
        })
        .collect();
    collisions.sort_by(|a, b| a.version.total_cmp(&b.version));
    collisions
}
