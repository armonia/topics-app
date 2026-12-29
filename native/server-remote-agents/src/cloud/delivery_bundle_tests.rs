// The case of `node-proof-pictures.test.ts`: pictures on the delivery branch.
use std::sync::Arc;

use super::*;
use crate::cloud::commands::{SystemCommands, SystemGit};

const PNG: [u8; 12] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x00];

fn sh(repo: &Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(repo)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

#[tokio::test]
async fn pictures_are_read_from_the_history_byte_for_byte_though_the_tip_has_none() {
    let root = std::env::temp_dir().join(format!("topics-proof-pictures-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let root = TempDir(root);
    let repo = root.0.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    sh(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("a.txt"), "a").unwrap();
    sh(&repo, &["add", "-A"]);
    sh(&repo, &["commit", "-qm", "base"]);
    sh(&repo, &["checkout", "-qb", "work"]);
    std::fs::create_dir(repo.join(PROOF_DIR)).unwrap();
    std::fs::write(repo.join(PROOF_DIR).join("after.png"), PNG).unwrap();
    std::os::unix::fs::symlink("/etc/hostname", repo.join(PROOF_DIR).join("link.png")).unwrap();
    sh(&repo, &["add", "-f", PROOF_DIR]);
    sh(&repo, &["commit", "-qm", "pictures"]);
    sh(&repo, &["rm", "-rq", PROOF_DIR]);
    sh(&repo, &["commit", "-qm", "remove pictures"]);
    sh(&repo, &["checkout", "-q", "main"]);

    let git = SystemGit { commands: Arc::new(SystemCommands::default()), gate: None };
    let origin = repo.to_string_lossy().into_owned();
    let out = delivery_bundle(&git, &root.0, Some(repo.clone()), &origin, "work").await.unwrap();
    assert!(matches!(out.result, BundleResult::Bytes(_)));
    assert_eq!(out.pictures.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["after.png"]);
    assert_eq!(out.pictures[0].bytes, PNG);
}
