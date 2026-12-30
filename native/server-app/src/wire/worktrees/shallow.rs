//! A project repository with a cut history and many branches is named in the log,
//! once per boot, with the command that mends it. A shallow clone makes git drop
//! the commit graph, so every `--contains` walks the whole history.
//!
//! Nothing is fetched here: whoever cloned with `--depth` on purpose would get
//! gigabytes nobody asked for.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::wire::chat::git::read_git;
use crate::App;

/// Under this many refs a walk without the graph stays cheap.
const MANY_BRANCHES: usize = 50;

/// One line for each repository to mend: projects that share one count once.
fn warnings(paths: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut lines = Vec::new();
    for path in paths {
        let (code, out) = read_git(path, &["rev-parse", "--is-shallow-repository", "--git-common-dir"]);
        let mut answer = out.lines();
        if code != 0 || answer.next() != Some("true") {
            continue;
        }
        let Some(common) = answer.next() else { continue };
        let common = Path::new(path).join(common);
        if !seen.insert(std::fs::canonicalize(&common).unwrap_or(common)) {
            continue;
        }
        let (code, refs) = read_git(path, &["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]);
        let branches = refs.lines().count();
        if code == 0 && branches >= MANY_BRANCHES {
            lines.push(format!(
                "[shallow-repo] {path}: the git history is cut and there are {branches} branches, so branch searches are slow. To restore it: git -C \"{path}\" fetch --unshallow"
            ));
        }
    }
    lines
}

pub(super) fn report(app: &App, log: &mut dyn FnMut(&str)) {
    let paths: Result<Vec<String>, _> = app
        .ctx
        .db
        .read_blocking(|db| db.prepare("SELECT path FROM projects WHERE archived = 0 ORDER BY path")?.query_map([], |r| r.get(0))?.collect());
    match paths {
        Ok(paths) => warnings(&paths).iter().for_each(|line| log(line)),
        Err(error) => log(&format!("[shallow-repo] the projects could not be read: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;

    fn git(cwd: &Path, args: &[&str]) {
        let done = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.com"]).args(args).current_dir(cwd).output().unwrap();
        assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
    }

    /// @covers GITISO-03
    #[tokio::test(flavor = "multi_thread")]
    async fn a_cut_history_with_many_branches_is_named_once_and_left_as_it_is() {
        let app = crate::wire::nodes::test_app("shallow-repo");
        let home = app.ctx.home.clone();
        let origin = home.join("origin");
        std::fs::create_dir_all(&origin).unwrap();
        git(&origin, &["init", "-q", "-b", "main"]);
        git(&origin, &["commit", "-q", "--allow-empty", "-m", "one"]);
        git(&origin, &["commit", "-q", "--allow-empty", "-m", "two"]);
        let url = format!("file:///{}", origin.to_string_lossy().replace('\\', "/").trim_start_matches('/'));
        let clone = |name: &str, extra: &[&str], branches: usize| {
            git(&home, &[&["clone", "-q"], extra, &[url.as_str(), name]].concat());
            let dir = home.join(name);
            for n in 0..branches {
                git(&dir, &["branch", &format!("b{n}")]);
            }
            dir
        };
        let cut = clone("cut", &["--depth=1"], MANY_BRANCHES);
        let few = clone("few", &["--depth=1"], 1);
        let full = clone("full", &[], MANY_BRANCHES);
        git(&cut, &["worktree", "add", "-q", "../cut-tree", "b0"]);
        let dirs = [cut.clone(), home.join("cut-tree"), few, full, home.join("gone")].map(|d| d.to_string_lossy().into_owned());
        app.ctx
            .db
            .write(move |db| {
                for (n, dir) in dirs.iter().enumerate() {
                    db.execute(
                        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?1, ?1, ?1, ?2, 'x', 'x')",
                        [&format!("p{n}"), dir],
                    )?;
                }
                Ok(())
            })
            .await
            .expect("projects");

        let mut lines = Vec::new();
        report(&app, &mut |line| lines.push(line.to_owned()));

        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains(&format!("git -C \"{}\" fetch --unshallow", cut.to_string_lossy())), "{}", lines[0]);
        assert!(cut.join(".git/shallow").exists(), "the history is not fetched by the server");
    }
}
