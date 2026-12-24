//! The hash of a node's model token is private from the moment its file exists.
//! One test in this file: the file size limit holds for the whole process.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;

use topics_server_system_around::security::model_proxy;

#[test]
fn an_interrupted_mint_leaves_no_readable_hash_file() {
    let dir = std::env::temp_dir().join(format!("topics-model-mode-{}", std::process::id()));
    // SAFETY: plain calls on this process; no memory of ours is involved.
    unsafe {
        libc::umask(0o022);
        libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
        libc::setrlimit(libc::RLIMIT_FSIZE, &libc::rlimit { rlim_cur: 0, rlim_max: libc::RLIM_INFINITY });
    }
    let minted = model_proxy::mint_model_token(&dir, "node-1");
    // Given back at once: the test report itself may be going to a file.
    // SAFETY: as above.
    unsafe {
        libc::setrlimit(libc::RLIMIT_FSIZE, &libc::rlimit { rlim_cur: libc::RLIM_INFINITY, rlim_max: libc::RLIM_INFINITY });
    }
    assert!(minted.is_err());
    let file = model_proxy::model_token_path(&dir, "node-1").unwrap();
    let mode = std::fs::metadata(file).map(|m| m.permissions().mode() & 0o777);
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(mode.unwrap_or(0o600) & 0o077, 0, "the hash file is open to others");
}
