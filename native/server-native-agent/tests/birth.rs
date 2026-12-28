//! The checkout of a native chat bound to production is born through `turn-host
//! --worktree-add`, and by plain git when there is no such binary.
//!
//! @covers WORKTREE-21
#![cfg(unix)]

#[path = "../../server-core/tests/support/birth.rs"]
mod birth;

use std::path::PathBuf;
use std::sync::Arc;

use topics_server_chat::resume::native_chat_lock::NativeChatLocks;
use topics_server_core::worktree_birth;
use topics_server_native_agent::guard::ensure_isolated_workspace;
use topics_server_native_agent::host::tools::Checkouts;

use birth::{assert_born, assert_shares_blocks, make_repo, real_turn_host, Recorded};

// One test: where the turn host is, is said once for the whole process.
#[tokio::test]
async fn a_native_chat_checkout_is_born_through_the_turn_host_and_by_git_without_it() {
    let Some(real) = real_turn_host() else { return };
    let base = std::env::temp_dir().join(format!("native-birth-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).expect("mkdir");
    let base = std::fs::canonicalize(&base).expect("canonical");
    let repo = base.join("prod");
    make_repo(&repo);
    let ports = Checkouts { db: topics_server_core::Db::new(None, Vec::new()), locks: Arc::new(NativeChatLocks::default()) };
    let (prod, root) = (repo.to_string_lossy().into_owned(), base.join("worktrees").to_string_lossy().into_owned());
    let resume = async |key: &str| {
        let made = ensure_isolated_workspace(Some(&prod), key, Some(&prod), Some(&root), &ports).await;
        PathBuf::from(made.expect("a checkout").expect("a folder"))
    };

    worktree_birth::set_turn_host(Some(base.join("missing")));
    assert_born(&repo, &resume("topic:plain").await, "chat without a turn host");

    let recorded = Recorded::new(&base, &real);
    worktree_birth::set_turn_host(Some(recorded.bin.clone()));
    let chat = resume("topic:cloned").await;
    assert_born(&repo, &chat, "native chat");
    assert_shares_blocks(&chat, "native chat");

    // There is no origin here: the first try fails, the second makes it.
    let chat = chat.to_string_lossy();
    assert_eq!(
        recorded.calls(),
        ["origin/main", "main"].map(|start| format!("--worktree-add --repo {prod} --path {chat} -- --detach {chat} {start}"))
    );
    let _ = std::fs::remove_dir_all(&base);
}
