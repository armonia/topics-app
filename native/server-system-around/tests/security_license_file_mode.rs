//! The licence token is private from the moment its file exists: a write that
//! stops halfway must not leave it open to the other users of the machine.
//! One test in this file: the file size limit holds for the whole process.
#![cfg(unix)]

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use topics_server_system_around::security::license;

#[test]
fn an_interrupted_write_leaves_no_readable_token_file() {
    let key = SigningKey::from_bytes(&[7; 32]);
    let env = HashMap::from([("TOPICS_LICENSE_PUBKEYS".to_string(), format!("t:{}", URL_SAFE_NO_PAD.encode(key.verifying_key().to_bytes())))]);
    let body = URL_SAFE_NO_PAD.encode(r#"{"v":1,"iid":"inst","plan":"team","seats":5,"exp":9e12}"#);
    let token = format!("{body}.{}", URL_SAFE_NO_PAD.encode(key.sign(body.as_bytes()).to_bytes()));
    let dir = std::env::temp_dir().join(format!("topics-license-mode-{}", std::process::id()));
    let service = license::LicenseService::new(dir.clone(), env, "inst".into());

    // No byte can be written: the file is created and the write fails.
    // SAFETY: plain calls on this process; no memory of ours is involved.
    unsafe {
        libc::umask(0o022);
        libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
        libc::setrlimit(libc::RLIMIT_FSIZE, &libc::rlimit { rlim_cur: 0, rlim_max: libc::RLIM_INFINITY });
    }
    let entitlement = service.install(&token, 1000.0);
    // Given back at once: the test report itself may be going to a file.
    // SAFETY: as above.
    unsafe {
        libc::setrlimit(libc::RLIMIT_FSIZE, &libc::rlimit { rlim_cur: libc::RLIM_INFINITY, rlim_max: libc::RLIM_INFINITY });
    }
    assert_eq!(entitlement.reason, license::Reason::Valid);
    let mode = std::fs::metadata(license::token_path(&dir)).map(|m| m.permissions().mode() & 0o777);
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(mode.unwrap_or(0o600) & 0o077, 0, "the token file is open to others");
}
