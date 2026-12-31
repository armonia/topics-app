//! `lib/git-ceiling.ts`: a folder that lost its own `.git` is not «no repo»,
//! git walks up and writes in whatever repository it finds. Every bounded git
//! write of the server goes through here, so no caller has to remember it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use topics_server_files::exec::ceiling_env;
use topics_server_fleet::ports::processes::SpawnEnv;

pub(super) struct GitCeiling;

/// `git [-C dir]... [-c k=v]... <sub>`: the folder git works in and the subcommand.
fn parse_git<'a>(argv: &'a [String], cwd: &Path) -> Option<(PathBuf, &'a str)> {
    let mut dir = cwd.to_path_buf();
    let mut rest = argv.iter().skip(1);
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "-C" => dir = dir.join(rest.next().map_or(".", String::as_str)),
            "-c" => drop(rest.next()),
            flag if flag.starts_with('-') => {}
            sub => return Some((dir, sub)),
        }
    }
    None
}

impl SpawnEnv for GitCeiling {
    fn env_for(&self, argv: &[String], cwd: Option<&Path>, env: Option<&HashMap<String, String>>) -> Option<HashMap<String, String>> {
        let program = Path::new(argv.first()?).file_stem()?;
        if program != "git" || env.is_some_and(|e| e.contains_key("GIT_CEILING_DIRECTORIES") || e.get("GIT_DIR").is_some_and(|d| !d.is_empty())) {
            return None;
        }
        let here = cwd.map(Path::to_path_buf).or_else(|| std::env::current_dir().ok())?;
        let (dir, sub) = parse_git(argv, &here)?;
        let (name, ceiling) = ceiling_env(&["git", sub], Some(&dir))?;
        let mut out = env.cloned().unwrap_or_else(|| std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect());
        out.insert(name, ceiling);
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use topics_server_fleet::api::processes::{run_bounded, SpawnOptions};

    /// The road of the land: `run_bounded`, in a worktree that lost its `.git`
    /// inside a repository. Without the ceiling the write lands in the one above.
    #[tokio::test]
    async fn a_git_write_does_not_climb_out_of_a_folder_that_lost_its_repository() {
        let _app = crate::wire::nodes::test_app("git-ceiling");
        let above = std::env::temp_dir().join(format!("git-ceiling-above-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&above);
        let lost = above.join("worktrees").join("lost");
        std::fs::create_dir_all(&lost).unwrap();
        std::fs::write(lost.join("note.txt"), "not of the repository above").unwrap();
        let git = |args: &[&str], cwd: &std::path::Path| {
            let argv: Vec<String> = std::iter::once("git").chain(args.iter().copied()).map(String::from).collect();
            let options = SpawnOptions { cwd: Some(cwd.to_path_buf()), env: None, stdin_data: None, timeout: std::time::Duration::from_secs(20), grace: None };
            async move { run_bounded(&argv, options).await }
        };
        assert_eq!(git(&["init", "-q"], &above).await.exit_code, Some(0));
        let folder = lost.to_string_lossy().into_owned();
        let here = git(&["add", "-A"], &lost).await;
        let there = git(&["-C", &folder, "add", "-A"], &above).await;
        let staged = git(&["ls-files"], &above).await.stdout;
        let own = git(&["add", "-A"], &above).await;
        let _ = std::fs::remove_dir_all(&above);
        assert_eq!(staged, "", "the write reached the repository above");
        assert!(here.exit_code != Some(0) && there.exit_code != Some(0), "git found a repository from a folder that has none");
        assert_eq!(own.exit_code, Some(0), "a repository of its own is left alone");
    }
}
