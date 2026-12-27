//! `requestMainRelease` (`server/lib/release-deploy.ts`): in release mode a land
//! is live only once the release command has deployed it.

use std::collections::HashMap;
use std::path::Path;

use topics_server_landing::ports::flow::Release;
use topics_server_system_around::integrations::ports::{Git as ReleasePortGit, GitOut};
use topics_server_system_around::integrations::release_deploy::{start_release_deploy, MainRelease};

/// The git of a release request: a fetch never waits for a password.
struct ReleaseGit;

impl ReleasePortGit for ReleaseGit {
    fn git(&self, cwd: &str, args: &[&str], _env: &[(&str, &str)]) -> Result<GitOut, String> {
        let out = std::process::Command::new("git").arg("-C").arg(cwd).args(args).env("GIT_TERMINAL_PROMPT", "0").output().map_err(|e| e.to_string())?;
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
        Ok(GitOut { code: out.status.code().unwrap_or(-1), stdout: text(&out.stdout), stderr: text(&out.stderr) })
    }
}

pub(super) fn request_release(asked: &MainRelease, env: HashMap<String, String>, home: &Path, repo: &str, commit: Option<&str>) -> Release {
    match asked.request(&ReleaseGit, &env, home, repo, commit, &start_release_deploy) {
        "started" => Release::Started,
        "already" => Release::Already,
        _ => Release::Off,
    }
}

#[cfg(all(test, unix))]
mod release_tests {
    use super::*;

    #[test]
    fn a_land_on_the_live_checkout_asks_the_release_command_for_its_commit() {
        let dir = std::env::temp_dir().join(format!("land-release-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = dir.to_string_lossy().into_owned();
        let git = |args: &[&str]| ReleaseGit.git(&repo, args, &[]).unwrap().stdout.trim().to_string();
        git(&["init", "-q", "-b", "main"]);
        git(&["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first"]);
        let head = git(&["rev-parse", "HEAD"]);
        std::fs::write(dir.join("release.sh"), "echo \"$1 $2\" > \"$TOPICS_RELEASE_REPO/asked\"\n").unwrap();
        let env: std::collections::HashMap<String, String> = [
            ("PATH", std::env::var("PATH").unwrap()),
            ("TOPICS_RELEASE_CMD", dir.join("release.sh").to_string_lossy().into_owned()),
            ("TOPICS_LIVE_CHECKOUT", repo.clone()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();

        let asked = MainRelease::default();
        assert!(matches!(request_release(&asked, env.clone(), &dir, &repo, Some(&head)), Release::Started));
        assert!(matches!(request_release(&asked, env.clone(), &dir, &repo, Some(&head)), Release::Already));
        for _ in 0..100 {
            if std::fs::read_to_string(dir.join("asked")).is_ok_and(|s| !s.is_empty()) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_eq!(std::fs::read_to_string(dir.join("asked")).unwrap().trim(), format!("deploy {head}"));
        // Not the live checkout: not in release mode.
        assert!(matches!(request_release(&asked, Default::default(), &dir, &repo, Some(&head)), Release::Off));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
