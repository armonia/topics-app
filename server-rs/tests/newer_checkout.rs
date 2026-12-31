//! The server without Bun refuses a checkout whose migrations it does not carry.
//! @covers RUSTSRV-09

use std::process::Command;

#[test]
fn a_checkout_ahead_of_the_binary_is_refused_and_nothing_is_touched() {
    let root = std::env::temp_dir().join(format!("newer-checkout-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    for dir in ["home", "topics", "data", "app", "runtime/db/migrations"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let ahead = "99990101000000-from-the-future.sql";
    std::fs::write(root.join("runtime/db/migrations").join(ahead), "CREATE TABLE future (id TEXT);").unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"));
    command.env_clear();
    // Windows opens no socket in a process that was not told where the system is.
    if let Some(system) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", system);
    }
    let output = command
        .env("TOPICS_RUST_SOLO", "1")
        .env("TOPICS_E2E", "1")
        .env("NO_TLS", "1")
        .env("SERVER_HOST", "127.0.0.1")
        .env("PORT", "0")
        .env("HOME", root.join("home"))
        .env("TOPICS_HOME", root.join("topics"))
        .env("DATA_DIR", root.join("data"))
        .env("APP_DATA_DIR", root.join("app"))
        .env("TOPICS_FRONT_ROOT", &root)
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success(), "{said}");
    assert!(said.contains("refusing to start") && said.contains(ahead), "{said}");
    assert!(!root.join("data/topics.db").exists(), "the database was opened");
    assert!(!root.join("topics/daemon-state.json").exists());
    let _ = std::fs::remove_dir_all(&root);
}
