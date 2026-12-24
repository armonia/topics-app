//! The bundle of the delivered branch (`delivery-bundle.ts`).

use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::js;
use super::node::{BundleResult, Shared};

/// The temporary repository of a bundle, gone however the work ends.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A folder only this user reads, as `mkdtemp` makes it: it will hold the card's code.
fn private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// In the throwaway repository only: no automatic maintenance and none of the user's hooks. It
/// borrows the whole checkout, and a `reference-transaction` hook run per ref costs thousands of
/// processes.
const SCRATCH: [&str; 4] = ["-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null"];

impl Shared {
    /// The bundle of the delivered branch against a commit the checkout ALREADY
    /// has: the merge-base with its HEAD. Built in a temporary bare repository
    /// that borrows the checkout's objects, so the checkout is left untouched.
    pub(super) async fn delivery_bundle(&self, task_id: &str, origin_url: &str, branch: &str) -> Result<(String, BundleResult), String> {
        let repo = (self.deps.repo_path_of_task)(task_id).ok_or("questo progetto non ha un checkout su questa macchina")?;
        let dir = self.deps.temp_dir.join(format!("topics-cloud-bundle-{}", js::head(&Uuid::new_v4().simple().to_string(), 12)));
        private_dir(&dir).map_err(|e| e.to_string())?;
        let dir = TempDir(dir);
        let work = dir.0.as_path();
        let must = |args: Vec<String>, cwd: PathBuf, what: String| async move {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            let r = self.git(&args, Some(&cwd)).await;
            if r.code == 0 {
                return Ok(js::trim(&r.stdout).to_owned());
            }
            let why = js::trim(&r.stderr);
            Err(format!("{what}: {}", if why.is_empty() { format!("exit {}", r.code) } else { why.to_owned() }))
        };
        let list = |args: &[&str]| args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>();
        let scratch = |args: &[&str]| SCRATCH.iter().chain(args).map(|a| (*a).to_owned()).collect::<Vec<_>>();
        let tip_ref = format!("refs/heads/{branch}");
        let refspec = format!("+{tip_ref}:{tip_ref}");
        let dir_text = work.to_string_lossy().into_owned();

        let objects = must(list(&["rev-parse", "--path-format=absolute", "--git-common-dir"]), repo.clone(), "checkout illeggibile".into()).await?;
        let local_head = must(list(&["rev-parse", "HEAD"]), repo, "HEAD del checkout".into()).await?;
        must(scratch(&["init", "--bare", "-q", &dir_text]), self.deps.temp_dir.clone(), "repo temporaneo".into()).await?;
        let alternates = format!("{}\n", Path::new(&objects).join("objects").display());
        std::fs::write(work.join("objects").join("info").join("alternates"), alternates).map_err(|e| e.to_string())?;
        // `--no-tags`: with the objects already borrowed, git would follow every tag of the repo.
        must(scratch(&["fetch", "-q", "--no-tags", origin_url, &refspec]), work.into(), format!("fetch del ramo {branch}")).await?;
        let base = must(scratch(&["merge-base", &tip_ref, &local_head]), work.into(), "il ramo non ha storia in comune col checkout".into()).await?;
        let tip = must(scratch(&["rev-parse", &tip_ref]), work.into(), "punta del ramo".into()).await?;
        if tip == base {
            return Ok((base, BundleResult::Empty));
        }
        let file = work.join("out.bundle");
        must(scratch(&["bundle", "create", &file.to_string_lossy(), &tip_ref, &format!("^{base}")]), work.into(), "bundle".into()).await?;
        let bytes = std::fs::read(&file).map_err(|e| e.to_string())?;
        Ok((base, BundleResult::Bytes(bytes)))
    }
}
