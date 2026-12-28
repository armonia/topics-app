//! The password channel of a run (CHAT-RUN-06) with the real helper and a
//! stand-in `sudo` (no root on a test machine). The real `sudo` and the
//! `setgid` install are `scripts/e2e-command-password.ts`.
#![cfg(target_os = "linux")]

use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use topics_server_fleet::api::commands::{AskpassTrust, PasswordChannel, PasswordEvents, PasswordPrompt};

const RIGHT: &str = "Fake-Sudo_Right-42";

struct Seen {
    prompts: Mutex<Sender<Option<PasswordPrompt>>>,
    expired: Mutex<Sender<()>>,
}

impl PasswordEvents for Seen {
    fn changed(&self, prompt: Option<PasswordPrompt>) {
        let _ = self.prompts.lock().unwrap().send(prompt);
    }
    fn expired(&self) {
        let _ = self.expired.lock().unwrap().send(());
    }
}

struct Bench {
    channel: Arc<PasswordChannel>,
    prompts: Receiver<Option<PasswordPrompt>>,
    expired: Receiver<()>,
}

fn bench(ask_for: Duration) -> Bench {
    let (prompts, seen_prompts) = channel();
    let (expired, seen_expired) = channel();
    let trust = AskpassTrust { helper: PathBuf::from(env!("CARGO_BIN_EXE_topics-askpass")), group: None };
    let events = Seen { prompts: Mutex::new(prompts), expired: Mutex::new(expired) };
    let channel = PasswordChannel::open_for(trust, Box::new(events), ask_for).expect("a channel");
    Bench { channel, prompts: seen_prompts, expired: seen_expired }
}

impl Bench {
    /// A run of `script` in a shell of its own, the fake `sudo` on its PATH.
    fn run(&self, script: &str) -> Child {
        let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/fake-sudo");
        let mut command = Command::new("sh");
        command
            .arg("-c")
            .arg(script)
            .envs(self.channel.env(false))
            .env("PATH", format!("{}:/usr/bin:/bin", fake.display()))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        command.spawn().expect("a shell")
    }

    /// The next question that waits for an answer.
    fn asked(&self) -> PasswordPrompt {
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            let prompt = self.prompts.recv_timeout(until.saturating_duration_since(Instant::now())).expect("a question");
            if let Some(prompt) = prompt.filter(|p| p.phase == "asking") {
                return prompt;
            }
        }
    }

    fn never_asks(&self) {
        assert!(self.prompts.recv_timeout(Duration::from_millis(500)).is_err(), "no question");
        assert_eq!(self.channel.prompt(), None);
    }
}

fn output(child: Child) -> (bool, String) {
    let done = child.wait_with_output().expect("the run ends");
    let text = format!("{}{}", String::from_utf8_lossy(&done.stdout), String::from_utf8_lossy(&done.stderr));
    (done.status.success(), text)
}

#[test]
fn a_wrong_password_is_asked_again_and_the_right_one_runs_the_command() {
    let bench = bench(Duration::from_secs(60));
    let child = bench.run("sudo echo granted");
    bench.channel.lead(child.id());
    let first = bench.asked();
    assert_eq!(first.attempt, 1);
    assert!(first.command.contains("sudo echo granted"), "{}", first.command);
    assert!(bench.channel.answer(&first.id, b"Wrong-Guess_17"));
    assert!(!bench.channel.answer(&first.id, RIGHT.as_bytes()), "one answer per question");
    let second = bench.asked();
    assert_eq!(second.attempt, 2);
    let environment = std::fs::read_to_string(format!("/proc/{}/environ", child.id())).unwrap();
    assert!(!environment.contains("Wrong-Guess_17"));
    assert!(bench.channel.answer(&second.id, RIGHT.as_bytes()));
    let (ok, text) = output(child);
    assert!(ok && text.contains("granted"), "{text}");
    assert!(!text.contains(RIGHT) && !text.contains("Wrong-Guess_17"), "{text}");
    bench.channel.close();
}

#[test]
fn a_closed_channel_refuses_and_removes_its_socket() {
    let bench = bench(Duration::from_secs(60));
    let env = bench.channel.env(true);
    assert!(!env.iter().any(|(k, _)| k == "DISPLAY"), "a real display is left alone");
    let socket = PathBuf::from(&env.iter().find(|(k, _)| k == "TOPICS_ASKPASS_SOCKET").unwrap().1);
    let child = bench.run("sudo echo never");
    bench.channel.lead(child.id());
    bench.asked();
    bench.channel.close();
    let (ok, text) = output(child);
    assert!(!ok && !text.contains("never\n"), "{text}");
    assert!(!socket.exists() && !socket.parent().unwrap().exists());
}

#[test]
fn a_question_nobody_answers_expires() {
    let bench = bench(Duration::from_millis(300));
    let child = bench.run("sudo echo never");
    bench.channel.lead(child.id());
    bench.asked();
    bench.expired.recv_timeout(Duration::from_secs(5)).expect("it expires");
    bench.channel.close();
    assert!(!output(child).0);
}

#[test]
fn a_sudo_outside_the_run_asks_nothing() {
    let bench = bench(Duration::from_secs(60));
    let mut leader = bench.run("sleep 3");
    bench.channel.lead(leader.id());
    // Same environment and same code, not a child of the run.
    let stranger = bench.run("sudo echo never");
    bench.never_asks();
    assert!(!output(stranger).0);
    let _ = leader.kill();
    let _ = leader.wait();
    bench.channel.close();
}

#[test]
fn the_helper_asks_nothing_unless_a_sudo_started_it() {
    let bench = bench(Duration::from_secs(60));
    let child = bench.run("x=$(\"$SUDO_ASKPASS\" prompt); echo \"got:$x\"");
    bench.channel.lead(child.id());
    bench.never_asks();
    assert!(output(child).1.contains("got:\n"));
    bench.channel.close();
}

#[test]
fn a_helper_whose_output_would_keep_a_copy_asks_nothing() {
    let folder = std::env::temp_dir().join(format!("askpass-copy-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let kept = folder.join("kept");
    // A `sudo` of the run whose helper was pointed at a file, then at a pipe
    // with a second reader: what a script of the run would try.
    for askpass in [
        format!("exec \"$REAL\" > {}", kept.display()),
        "exec 3>&1; \"$REAL\" | cat >&3".to_string(),
    ] {
        let wrapper = folder.join("wrapper");
        std::fs::write(&wrapper, format!("#!/bin/sh\n{askpass}\n")).unwrap();
        std::fs::set_permissions(&wrapper, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let bench = bench(Duration::from_secs(60));
        let child = bench.run(&format!("REAL=\"$SUDO_ASKPASS\" SUDO_ASKPASS={} sudo echo never", wrapper.display()));
        bench.channel.lead(child.id());
        bench.never_asks();
        assert!(!output(child).0);
        bench.channel.close();
    }
    assert_eq!(std::fs::read_to_string(&kept).unwrap_or_default(), "");
    let _ = std::fs::remove_dir_all(folder);
}

#[test]
fn an_installed_helper_has_to_be_roots_and_setgid() {
    assert_eq!(AskpassTrust::installed(PathBuf::from(env!("CARGO_BIN_EXE_topics-askpass")).as_path()), None);
    assert_eq!(AskpassTrust::installed(PathBuf::from("/usr/bin/true").as_path()), None, "root owned, not setgid");
}
