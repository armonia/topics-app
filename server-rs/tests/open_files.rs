//! The server asks for more open files than the system starts it with.
//!
//! @covers RUSTSRV-35
#![cfg(unix)]

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};

/// 256 is what the Mac gives a program opened from the Finder, and the installed app starts the server itself.
#[test]
fn a_server_started_with_few_open_files_asks_for_more() {
    let root = std::env::temp_dir().join(format!("open-files-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    for dir in ["home", "topics", "data", "app", "public"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let mut child = Command::new("sh")
        .args(["-c", "ulimit -S -n 256 && ulimit -S -n && ulimit -H -n && exec \"$0\" 2>/dev/null", env!("CARGO_BIN_EXE_topics-server-rs")])
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("TOPICS_RUST_SOLO", "1")
        .env("TOPICS_E2E", "1")
        .env("NO_TLS", "1")
        .env("SERVER_HOST", "127.0.0.1")
        .env("PORT", "0")
        .env("HOME", root.join("home"))
        .env("TOPICS_HOME", root.join("topics"))
        .env("DATA_DIR", root.join("data"))
        .env("APP_DATA_DIR", root.join("app"))
        .env("TOPICS_PUBLIC_DIR", root.join("public"))
        .env("TOPICS_FRONT_ROOT", &root)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines().map_while(Result::ok);
    let (given, most) = (lines.next().unwrap_or_default(), lines.next().unwrap_or_default());
    // The first lines only: this is said before anything is opened.
    let said: Vec<String> = lines.by_ref().take(20).collect();
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&root);

    assert_eq!(given, "256");
    let wanted = most.parse::<u64>().unwrap_or(u64::MAX).min(65_536);
    assert!(said.contains(&format!("[front] open files allowed: {wanted}")), "at most {most}:\n{}", said.join("\n"));
}

/// A limit already higher is somebody's choice.
#[test]
fn the_limit_is_never_lowered() {
    let before = topics_server_rs::open_files::raise_limit().unwrap();
    assert_eq!(topics_server_rs::open_files::raise_limit().unwrap(), before);
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) }, 0);
    assert_eq!(limit.rlim_cur as u64, before, "what it says is what the system holds");
}
