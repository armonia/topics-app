//! `claude-cloud/delivery-bundle.ts`: the delivered branch of a cloud session as
//! a bundle for this checkout, with the pictures the session committed on it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use topics_server_core::cloud_visual_proof::PROOF_DIR;
use uuid::Uuid;

use super::commands::{Git, GitOutput};
use super::js;
use super::node::BundleResult;

const GIT_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_PICTURES: usize = 12;
const MAX_PICTURE_BYTES: u64 = 8 * 1024 * 1024;

pub struct ProofPicture {
    pub name: String,
    pub bytes: Vec<u8>,
}

pub struct Delivery {
    /// The merge-base of the branch with the checkout's HEAD.
    pub base: String,
    pub result: BundleResult,
    pub pictures: Vec<ProofPicture>,
}

/// A folder only this user reads, as `mkdtemp` makes it: it will hold the card's code.
fn private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// The temporary repository of a bundle, gone however the work ends.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// In the throwaway repo only: no automatic maintenance and none of the user's hooks. It borrows
/// the whole checkout, and a `reference-transaction` hook run per ref costs thousands of processes.
const SCRATCH: [&str; 4] = ["-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null"];

async fn in_scratch(git: &dyn Git, args: &[&str], dir: &Path) -> GitOutput {
    git.run(&[&SCRATCH[..], args].concat(), Some(dir), GIT_TIMEOUT).await
}

fn answered(r: GitOutput, what: &str) -> Result<String, String> {
    if r.code == 0 {
        return Ok(js::trim(&r.stdout).to_owned());
    }
    let why = js::trim(&r.stderr);
    Err(format!("{what}: {}", if why.is_empty() { format!("exit {}", r.code) } else { why.to_owned() }))
}

fn is_still_picture(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".webp", ".gif"].iter().any(|end| lower.ends_with(end))
}

/// The pictures the session committed under `PROOF_DIR` in `range`, read from
/// the history: the next commit removes them, so the tip alone has none. The
/// newest version of each path wins. Regular files only, never a symlink.
async fn proof_pictures(git: &dyn Git, dir: &Path, range: &str) -> Vec<ProofPicture> {
    let log = in_scratch(git, &["-c", "core.quotePath=false", "log", "--no-renames", "--diff-filter=AM", "--name-only", "--format=commit %H", range, "--", PROOF_DIR], dir).await;
    if log.code != 0 {
        return Vec::new();
    }
    let mut newest: BTreeMap<&str, &str> = BTreeMap::new();
    let mut sha = "";
    for line in log.stdout.split('\n') {
        if let Some(commit) = line.strip_prefix("commit ") {
            sha = js::trim(commit);
        } else if is_still_picture(line) {
            newest.entry(line).or_insert(sha);
        }
    }
    let tree = dir.join("proof-tree");
    if std::fs::create_dir_all(&tree).is_err() {
        return Vec::new();
    }
    let (dir_text, tree_text) = (dir.to_string_lossy().into_owned(), tree.to_string_lossy().into_owned());
    let mut out = Vec::new();
    for (path, commit) in newest.into_iter().take(MAX_PICTURES) {
        let entry = in_scratch(git, &["ls-tree", "-l", commit, "--", path], dir).await;
        let words = js::words(&entry.stdout);
        let regular = words.first().is_some_and(|mode| mode.starts_with("100"));
        let fits = words.get(3).and_then(|size| size.parse::<u64>().ok()).is_some_and(|size| size > 0 && size <= MAX_PICTURE_BYTES);
        if entry.code != 0 || !regular || !fits {
            continue;
        }
        // Checked out to a file: the runner returns text, which would corrupt the bytes.
        let checkout = in_scratch(git, &["--git-dir", &dir_text, "--work-tree", &tree_text, "checkout", commit, "--", path], dir).await;
        if checkout.code != 0 {
            continue;
        }
        let Ok(bytes) = std::fs::read(tree.join(path)) else { continue };
        let name = path.get(PROOF_DIR.len() + 1..).unwrap_or(path).replace('/', "-");
        out.push(ProofPicture { name, bytes });
    }
    out
}

/// The bundle of the delivered branch against a commit the checkout ALREADY
/// has: the merge-base with its HEAD. Built in a temporary bare repository that
/// borrows the checkout's objects, so the checkout is left untouched.
pub async fn delivery_bundle(git: &dyn Git, temp_dir: &Path, repo: Option<PathBuf>, origin_url: &str, branch: &str) -> Result<Delivery, String> {
    let repo = repo.ok_or("questo progetto non ha un checkout su questa macchina")?;
    let dir = temp_dir.join(format!("topics-cloud-bundle-{}", js::head(&Uuid::new_v4().simple().to_string(), 12)));
    private_dir(&dir).map_err(|e| e.to_string())?;
    let dir = TempDir(dir);
    let work = dir.0.as_path();
    let tip_ref = format!("refs/heads/{branch}");
    let dir_text = work.to_string_lossy().into_owned();

    let objects = answered(git.run(&["rev-parse", "--path-format=absolute", "--git-common-dir"], Some(&repo), GIT_TIMEOUT).await, "checkout illeggibile")?;
    let local_head = answered(git.run(&["rev-parse", "HEAD"], Some(&repo), GIT_TIMEOUT).await, "HEAD del checkout")?;
    answered(in_scratch(git, &["init", "--bare", "-q", &dir_text], temp_dir).await, "repo temporaneo")?;
    let alternates = format!("{}\n", Path::new(&objects).join("objects").display());
    std::fs::write(work.join("objects").join("info").join("alternates"), alternates).map_err(|e| e.to_string())?;
    // `--no-tags`: with the objects already borrowed, git would follow every tag of the repo.
    let refspec = format!("+{tip_ref}:{tip_ref}");
    answered(in_scratch(git, &["fetch", "-q", "--no-tags", origin_url, &refspec], work).await, &format!("fetch del ramo {branch}"))?;
    let base = answered(in_scratch(git, &["merge-base", &tip_ref, &local_head], work).await, "il ramo non ha storia in comune col checkout")?;
    let tip = answered(in_scratch(git, &["rev-parse", &tip_ref], work).await, "punta del ramo")?;
    if tip == base {
        return Ok(Delivery { base, result: BundleResult::Empty, pictures: Vec::new() });
    }
    // A picture that cannot be read is a picture that did not arrive: the delivery itself goes on.
    let pictures = proof_pictures(git, work, &format!("{base}..{tip}")).await;
    let file = work.join("out.bundle");
    answered(in_scratch(git, &["bundle", "create", &file.to_string_lossy(), &tip_ref, &format!("^{base}")], work).await, "bundle")?;
    let bytes = std::fs::read(&file).map_err(|e| e.to_string())?;
    Ok(Delivery { base, result: BundleResult::Bytes(bytes), pictures })
}

#[cfg(all(test, unix))]
#[path = "delivery_bundle_tests.rs"]
mod tests;
