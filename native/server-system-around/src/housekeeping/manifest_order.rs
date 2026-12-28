//! `services/migrations-manifest-order.ts`: a hand-merged migration manifest is
//! reordered and committed on the branch.

use std::cmp::Ordering;
use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;

/// True when the `.sql` names are not in (number, name) order.
pub fn manifest_out_of_order(manifest: &str) -> bool {
    static NAME: OnceLock<Regex> = OnceLock::new();
    let re = NAME.get_or_init(|| Regex::new(r"(?-u:\b)[0-9]+-[0-9A-Za-z_.-]*?\.sql(?-u:\b)").expect("static pattern"));
    let version = |x: &str| x.split('-').next().and_then(|n| n.parse::<f64>().ok()).unwrap_or(0.0);
    let by_version = |x: &&str, y: &&str| version(x).partial_cmp(&version(y)).unwrap_or(Ordering::Equal).then_with(|| x.cmp(y));
    let names: Vec<&str> = re.find_iter(manifest).map(|m| m.as_str()).collect();
    !names.is_sorted_by(|a, b| by_version(a, b) != Ordering::Greater)
}

pub struct Ran {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// The git side, owned by the card that merges (`task-automerge.ts`).
pub trait ManifestRepo {
    fn show(&mut self) -> Ran;
    /// Runs `run` inside a worktree of the branch (a scratch one if it has none).
    fn with_worktree(&mut self, run: &mut dyn FnMut(&mut dyn ManifestRepo, &Path));
    fn regenerate(&mut self, cwd: &Path) -> Ran;
    fn commit(&mut self, cwd: &Path) -> Ran;
    fn restore(&mut self, cwd: &Path);
    fn log(&mut self, message: &str);
}

/// True only when a reorder commit landed on the branch.
pub fn repair_manifest_order(repo: &mut dyn ManifestRepo) -> bool {
    let shown = repo.show();
    if shown.code != 0 || !manifest_out_of_order(&shown.stdout) {
        return false;
    }
    let mut committed = false;
    repo.with_worktree(&mut |repo, cwd| {
        let generated = repo.regenerate(cwd);
        let at = cwd.display();
        if generated.code != 0 {
            let said = if generated.stderr.is_empty() { &generated.stdout } else { &generated.stderr };
            let chars: Vec<u16> = said.trim().encode_utf16().collect();
            let tail = String::from_utf16_lossy(&chars[chars.len().saturating_sub(300)..]);
            repo.log(&format!("[automerge] manifest delle migration non rigenerato in {at}: {tail}"));
            return;
        }
        if repo.commit(cwd).code != 0 {
            repo.restore(cwd);
            repo.log(&format!("[automerge] manifest delle migration riordinato ma non committato in {at}: ripristinato"));
            return;
        }
        committed = true;
    });
    committed
}
