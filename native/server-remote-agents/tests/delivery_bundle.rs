//! The pictures of a cloud session come back with the branch: committed under
//! `PROOF_DIR`, removed in the next commit, read from the history (the case of
//! `node-proof-pictures.test.ts`).

use std::path::Path;
use std::sync::Arc;

use topics_server_remote_agents::cloud::commands::{SystemCommands, SystemGit};
use topics_server_remote_agents::cloud::delivery_bundle::delivery_bundle;
use topics_server_remote_agents::cloud::node::BundleResult;
use topics_server_shared::services::cloud_visual_proof::PROOF_DIR;

const PNG: [u8; 12] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x00];

fn git(cwd: &Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

#[cfg(unix)]
#[tokio::test]
async fn pictures_are_read_from_the_history_byte_for_byte_though_the_tip_no_longer_has_them() {
    let root = std::env::temp_dir().join(format!("topics-proof-pictures-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("a.txt"), "a").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-qm", "base"]);
    git(&repo, &["checkout", "-qb", "work"]);
    std::fs::create_dir(repo.join(PROOF_DIR)).unwrap();
    std::fs::write(repo.join(PROOF_DIR).join("after.png"), PNG).unwrap();
    std::os::unix::fs::symlink("/etc/hostname", repo.join(PROOF_DIR).join("link.png")).unwrap();
    git(&repo, &["add", "-f", PROOF_DIR]);
    git(&repo, &["commit", "-qm", "pictures"]);
    git(&repo, &["rm", "-rq", PROOF_DIR]);
    git(&repo, &["commit", "-qm", "remove pictures"]);
    git(&repo, &["checkout", "-q", "main"]);

    let out = delivery_bundle(&SystemGit { commands: Arc::new(SystemCommands::default()), gate: None }, &root, Some(&repo), &repo.to_string_lossy(), "work").await;
    let _ = std::fs::remove_dir_all(&root);
    let out = out.unwrap();
    assert!(matches!(out.result, BundleResult::Bytes(_)));
    let names: Vec<&str> = out.pictures.iter().map(|p| p.name.as_str()).collect();
    assert_eq!(names, ["after.png"]);
    assert_eq!(out.pictures[0].bytes, PNG);
}
