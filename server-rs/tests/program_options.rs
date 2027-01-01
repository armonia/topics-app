//! An option asks the program something: only no option at all starts the server.

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// `--version`, asked by an agent on a computer in use, started a second server
/// on the folders of the first (31/12).
/// @covers RUSTSRV-33
#[test]
fn an_option_never_starts_the_server() {
    for (option, code) in [("--version", 0), ("--no-such-option", 2)] {
        let home = std::env::temp_dir().join(format!("topics-option{option}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"))
            .arg(option)
            .current_dir(&home)
            .env("HOME", &home)
            .env("TOPICS_HOME", home.join("topics"))
            .env("TOPICS_DATA_DIR", home.join("data"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let asked = Instant::now();
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            if asked.elapsed() > Duration::from_secs(20) {
                let _ = child.kill();
                panic!("{option} started the server");
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        assert_eq!(status.code(), Some(code), "{option}");
        assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0, "{option} wrote in the folders of the server");
        let _ = std::fs::remove_dir_all(&home);
    }
}
