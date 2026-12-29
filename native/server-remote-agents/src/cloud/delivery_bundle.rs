//! The bundle of a delivered branch and the pictures that travel with it
//! (`server/providers/claude-cloud/delivery-bundle.ts`).

use std::path::{Path, PathBuf};

use topics_server_shared::services::cloud_visual_proof::PROOF_DIR;
use uuid::Uuid;

use super::commands::Git;
use super::js;
use super::node::{BundleResult, GIT_TIMEOUT};

const MAX_PICTURES: usize = 12;
const MAX_PICTURE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub struct ProofPicture {
    pub name: String,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DeliveryBundle {
    pub base: String,
    pub result: BundleResult,
    pub pictures: Vec<ProofPicture>,
}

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

fn owned(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| (*a).to_owned()).collect()
}

/// In the throwaway repo only: no automatic maintenance and none of the user's hooks. It borrows
/// the whole checkout, and a `reference-transaction` hook run per ref costs thousands of processes.
fn scratch(args: &[&str]) -> Vec<String> {
    owned(&[&["-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null"], args].concat())
}

async fn ask(git: &dyn Git, args: &[String], cwd: &Path) -> super::commands::GitOutput {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    git.run(&args, Some(cwd), GIT_TIMEOUT).await
}

async fn must(git: &dyn Git, args: Vec<String>, cwd: &Path, what: &str) -> Result<String, String> {
    let r = ask(git, &args, cwd).await;
    if r.code == 0 {
        return Ok(js::trim(&r.stdout).to_owned());
    }
    let why = js::trim(&r.stderr);
    Err(format!("{what}: {}", if why.is_empty() { format!("exit {}", r.code) } else { why.to_owned() }))
}

/// The pictures committed under [`PROOF_DIR`] in `range`, read from the history:
/// the next commit removes them, so the tip alone has none. The newest version
/// of each path wins. Regular files only, never a symlink.
async fn proof_pictures(git: &dyn Git, dir: &Path, range: &str) -> Vec<ProofPicture> {
    let log = ask(git, &scratch(&["-c", "core.quotePath=false", "log", "--no-renames", "--diff-filter=AM", "--name-only", "--format=commit %H", range, "--", PROOF_DIR]), dir).await;
    if log.code != 0 {
        return Vec::new();
    }
    let mut newest: std::collections::BTreeMap<&str, &str> = Default::default();
    let mut sha = "";
    for line in log.stdout.split('\n') {
        if let Some(commit) = line.strip_prefix("commit ") {
            sha = js::trim(commit);
        } else if line.rsplit_once('.').is_some_and(|(_, e)| ["png", "jpg", "jpeg", "webp", "gif"].iter().any(|p| e.eq_ignore_ascii_case(p))) {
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
        let entry = ask(git, &scratch(&["ls-tree", "-l", commit, "--", path]), dir).await;
        let words = js::words(&entry.stdout);
        let regular = words.first().is_some_and(|mode| mode.starts_with("100"));
        let size = words.get(3).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
        if entry.code != 0 || !regular || size == 0 || size > MAX_PICTURE_BYTES {
            continue;
        }
        // Checked out to a file: the runner returns text, which would corrupt the bytes.
        let checkout = ask(git, &scratch(&["--git-dir", &dir_text, "--work-tree", &tree_text, "checkout", commit, "--", path]), dir).await;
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
pub async fn delivery_bundle(git: &dyn Git, temp_dir: &Path, repo: Option<&Path>, origin_url: &str, branch: &str) -> Result<DeliveryBundle, String> {
    let repo = repo.ok_or("questo progetto non ha un checkout su questa macchina")?;
    let dir = temp_dir.join(format!("topics-cloud-bundle-{}", js::head(&Uuid::new_v4().simple().to_string(), 12)));
    private_dir(&dir).map_err(|e| e.to_string())?;
    let dir = TempDir(dir);
    let work = dir.0.as_path();
    let tip_ref = format!("refs/heads/{branch}");
    let dir_text = work.to_string_lossy().into_owned();

    let objects = must(git, owned(&["rev-parse", "--path-format=absolute", "--git-common-dir"]), repo, "checkout illeggibile").await?;
    let local_head = must(git, owned(&["rev-parse", "HEAD"]), repo, "HEAD del checkout").await?;
    must(git, scratch(&["init", "--bare", "-q", &dir_text]), temp_dir, "repo temporaneo").await?;
    let alternates = format!("{}\n", Path::new(&objects).join("objects").display());
    std::fs::write(work.join("objects").join("info").join("alternates"), alternates).map_err(|e| e.to_string())?;
    // `--no-tags`: with the objects already borrowed, git would follow every tag of the repo.
    must(git, scratch(&["fetch", "-q", "--no-tags", origin_url, &format!("+{tip_ref}:{tip_ref}")]), work, &format!("fetch del ramo {branch}")).await?;
    let base = must(git, scratch(&["merge-base", &tip_ref, &local_head]), work, "il ramo non ha storia in comune col checkout").await?;
    let tip = must(git, scratch(&["rev-parse", &tip_ref]), work, "punta del ramo").await?;
    if tip == base {
        return Ok(DeliveryBundle { base, result: BundleResult::Empty, pictures: Vec::new() });
    }
    // A picture that cannot be read did not arrive: the delivery itself goes on.
    let pictures = proof_pictures(git, work, &format!("{base}..{tip}")).await;
    let file = work.join("out.bundle");
    must(git, scratch(&["bundle", "create", &file.to_string_lossy(), &tip_ref, &format!("^{base}")]), work, "bundle").await?;
    let bytes = std::fs::read(&file).map_err(|e| e.to_string())?;
    Ok(DeliveryBundle { base, result: BundleResult::Bytes(bytes), pictures })
}
