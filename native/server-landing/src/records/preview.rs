//! `boot/preview-delivery.ts`, the parts that decide something: whose server
//! answers on a preview port, what a chat preview says, which checkout holds a
//! card's delivery. The rest of that file wires the preview manager, another card.

use std::time::Duration;

use serde_json::{json, Value};

use super::text::{js_trim, utf16_prefix};
use crate::ports::{Command, Runner, WorktreeRow};

/// `AUTO_PREVIEW_DIR` of `shared/media-kind.ts`.
const AUTO_PREVIEW_DIR: &str = "task-previews";

/// Live chat previews at the same time: `TOPICS_MAX_CHAT_PREVIEWS`, 2 by default.
pub fn chat_preview_cap(env: Option<&str>) -> u64 {
    let wanted = env
        .and_then(|text| js_trim(text).parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n >= 1.0);
    wanted.map_or(2, |n| n.floor() as u64)
}

/// The text of a short command, empty when it fails.
fn said(runner: &dyn Runner, argv: &[&str]) -> String {
    runner
        .run(&Command {
            argv,
            timeout: Duration::from_secs(2),
            ..Default::default()
        })
        .stdout
}

/// Who listens on `port`. A port that answers does not say whose it is.
pub fn listener_pid(runner: &dyn Runner, lsof: &str, port: u16) -> Option<u32> {
    let out = said(
        runner,
        &[lsof, "-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-t"],
    );
    out.split_whitespace()
        .filter_map(|word| word.parse().ok())
        .find(|pid| *pid > 0)
}

/// The folder a process runs in: a preview's listener is a descendant of the
/// command we started, and only its folder ties it to the worktree of the card.
pub fn process_folder(runner: &dyn Runner, lsof: &str, pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    if let Ok(folder) = std::fs::read_link(format!("/proc/{pid}/cwd")) {
        return Some(folder.to_string_lossy().into_owned());
    }
    let out = said(
        runner,
        &[lsof, "-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"],
    );
    out.lines()
        .find(|line| line.starts_with("n/"))
        .and_then(|line| line.strip_prefix('n'))
        .map(str::to_string)
}

/// A chat preview in words, with its pictures served from the media folder.
pub fn chat_preview_text(content: &str, media: &[&str]) -> String {
    let images = media.iter().map(|path| {
        let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
        format!("\n\n![Anteprima](/media/{AUTO_PREVIEW_DIR}/{name})") // allow-italian: alt text a person reads
    });
    format!("{content}{}", images.collect::<String>())
}

/// The two frames of that message once it is stored under `id`.
pub fn chat_preview_frames(
    topic: &str,
    session: &str,
    content: &str,
    text: &str,
    id: &Value,
    timestamp: &Value,
) -> [Value; 2] {
    [
        json!({ "type": "message", "sessionKey": session, "message": { "id": id, "role": "assistant", "content": text, "timestamp": timestamp } }),
        json!({ "type": "message:new", "topicId": topic, "sessionKey": session, "role": "assistant", "messageId": id, "content": text, "preview": utf16_prefix(content, 100) }),
    ]
}

/// The checkout a card's delivery is read in: its own branch worktree, or nothing.
/// A reused checkout holds the work of others too.
pub fn delivery_checkout(worktree: Option<&WorktreeRow>) -> Option<&str> {
    worktree
        .filter(|w| w.mode == "branch")
        .map(|w| w.path.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::Output;

    struct Says(&'static str);
    impl Runner for Says {
        fn run(&self, _: &Command<'_>) -> Output {
            Output {
                code: 0,
                stdout: self.0.into(),
                stderr: String::new(),
            }
        }
    }

    #[test]
    fn the_cap_is_two_unless_a_number_says_more_than_zero() {
        for (env, cap) in [
            (None, 2),
            (Some(""), 2),
            (Some("x"), 2),
            (Some("0"), 2),
            (Some("3.7"), 3),
            (Some(" 1 "), 1),
        ] {
            assert_eq!(chat_preview_cap(env), cap, "{env:?}");
        }
    }

    #[test]
    fn a_listener_is_told_by_pid_and_folder() {
        assert_eq!(listener_pid(&Says("x\n412\n9\n"), "lsof", 5200), Some(412));
        assert_eq!(listener_pid(&Says(""), "lsof", 5200), None);
        assert_eq!(
            process_folder(&Says("p412\nfcwd\nn/work/card\n"), "lsof", u32::MAX).as_deref(),
            Some("/work/card")
        );
    }

    #[test]
    fn a_reused_checkout_is_not_the_delivery_of_a_card() {
        let at = |mode: &str| WorktreeRow {
            mode: mode.into(),
            branch: None,
            path: "/w".into(),
        };
        assert_eq!(delivery_checkout(Some(&at("branch"))), Some("/w"));
        assert_eq!(delivery_checkout(Some(&at("reuse"))), None);
        assert_eq!(
            chat_preview_text("done", &["/a/b.png"]),
            "done\n\n![Anteprima](/media/task-previews/b.png)"
        ); // allow-italian: alt text a person reads
    }
}
