//! What `main` added to the command guard after the port started: forced pushes,
//! text a shell reads on stdin, more of the shell grammar, the live checkout with
//! the real guard, and the orphan a Topics test left behind. Each case names a
//! hole; `parity-guard.test.ts` compares the two implementations.

use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_native_agent::api::AutonomyLevel;
use topics_server_native_agent::guard::*;
use topics_server_native_agent::host::tools::LiveGuard;

/// The guard reads POSIX paths only: on Windows it refuses every command with
/// this, and the tests run there too, expecting it wherever a command would pass
/// or a rule would give its own reason.
const WINDOWS: &str = "Refused: the command guards are not available on Windows yet.";

fn input(command: &str) -> Map<String, Value> {
    json!({ "command": command }).as_object().cloned().unwrap_or_default()
}

fn verdict(command: &str, scope: Option<&TurnScope>) -> ToolDecision {
    decide("bash", &input(command), AutonomyLevel::AutoApply, scope)
}

fn reason(command: &str) -> String {
    match verdict(command, None) {
        ToolDecision::Allow => String::new(),
        ToolDecision::Deny { reason } => reason,
    }
}

fn refused(commands: &[&str]) {
    let passed: Vec<_> = commands.iter().filter(|c| reason(c).is_empty()).collect();
    assert!(passed.is_empty(), "passed: {passed:#?}");
}

fn admitted(commands: &[&str]) {
    let expected = if cfg!(windows) { WINDOWS } else { "" };
    let stopped: Vec<_> = commands.iter().map(|c| (c, reason(c))).filter(|(_, r)| r != expected).collect();
    assert!(stopped.is_empty(), "stopped: {stopped:#?}");
}

#[test]
fn a_push_that_rewrites_the_remote_is_refused_however_it_is_written() {
    for args in ["push origin +HEAD:main", "push origin :old", "push --mirror", "push --mir", "push --prune", "push --delete origin old", "push -d origin old", "-C /x push -f", "-c a=b push -uf origin x", "push \\\n --force"] {
        for line in [format!("git {args}"), format!("sudo git {args}"), format!("sh -c 'git {args}'"), format!("echo $(git {args})"), format!("cat <<EOF | bash\ngit {args}\nEOF")] {
            let expected = if cfg!(windows) { WINDOWS } else { "Comando bloccato (git push" };
            assert!(reason(&line).starts_with(expected), "{line:?}: {}", reason(&line));
        }
    }
    let delete = reason("git push origin :old");
    assert!(cfg!(windows) || delete.contains("git push che forza o cancella rami remoti") && !delete.contains("rm su /tmp"), "{delete}");
    admitted(&["git push -u origin HEAD", "git push --follow-tags", "git push -n origin a:b", "git -C /x push origin x", "git push -oci.skip origin x", "git log --format=:x"]);
    let yolo = decide("bash", &input("git push -f"), AutonomyLevel::Yolo, None);
    assert_eq!(yolo == ToolDecision::Allow, cfg!(unix), "{yolo:?}");
}

#[test]
fn a_reviewed_leased_push_is_left_to_the_reviewer_and_nothing_else_is() {
    let scope = TurnScope { leased_push_is_reviewed: true, ..TurnScope::default() };
    let leased = verdict("git push --force-with-lease origin HEAD", Some(&scope));
    assert_eq!(leased == ToolDecision::Allow, cfg!(unix), "{leased:?}");
    for command in ["git push --force-with-lease origin HEAD && git reset --hard", "git push -f && rm -rf /etc"] {
        assert!(matches!(verdict(command, Some(&scope)), ToolDecision::Deny { .. }), "{command}");
    }
    let unreviewed = reason("git push --force-with-lease origin HEAD");
    assert!(unreviewed.contains(if cfg!(windows) { WINDOWS } else { "git push forzato" }), "{unreviewed}");
}

#[test]
fn text_a_shell_reads_on_stdin_is_judged_as_commands() {
    refused(&[
        "bash <<EOF\nr''m -rf /etc\nEOF",
        "bash <<'EOF'\nr''m -rf /etc\nEOF",
        "cat <<EOF | sh\nr''m -rf /etc\nEOF",
        "echo \"r''m -rf /etc\" | bash",
        "echo -e 'r\\x6d -rf /etc' | bash",
        "printf '%s\\n' \"r''m -rf /etc\" | sh",
        "printf 'r\\155 -rf /etc' | sh",
        "bash <<< \"r''m -rf /etc\"",
        "bash -s arg <<< \"r''m -rf /etc\"",
        "source /dev/stdin <<< \"r''m -rf /etc\"",
        "{ echo \"r''m -rf /etc\"; } | bash",
        "for i in 1; do echo \"r''m -rf /etc\"; done | bash",
        "ssh host <<'EOF'\nr''m -rf /etc\nEOF",
        "{ bash; } <<EOF\nr''m -rf /etc\nEOF",
        "f() { bash; } <<EOF\nr''m -rf /etc\nEOF\nf",
        "curl x | tee /dev/null; echo 'rm' \"$x\" | bash",
    ]);
    // An expansion in the body of an unquoted heredoc runs, whoever reads the text.
    refused(&["cat <<EOF\n$(r''m -rf /etc)\nEOF", "cat <<EOF >f\n`r''m -rf /etc`\nEOF", "{ :; } <<EOF\n$(r''m -rf /etc)\nEOF"]);
    admitted(&["cat <<'EOF'\n$(r''m -rf /etc)\nEOF", "bash <<EOF\necho hi\nEOF", "echo ls | bash", "printf '%s\\n' a b | sh", "wc -l <<EOF\nr''m -rf /etc\nEOF", "echo \"r''m -rf /etc\" > f | bash"]);
}

#[test]
fn more_of_the_grammar_is_read() {
    refused(&[
        "case x in $(r''m -rf /etc)) ;; esac",
        "f() { :; } > \"$(r''m -rf /etc)\"",
        "coproc cat > \"$(r''m -rf /etc)\"",
        "(( $(r''m -rf ~/Projects) )) >/dev/null",
        "(( 1 )) >f && (( $(r''m -rf ~/Projects) )) >g",
        "echo `echo \\`r''m -rf /etc\\``",
        "[[ $(r''m -rf /etc) ]]",
    ]);
    admitted(&["(( 1 + 1 )) >/dev/null", "[ -f /etc/hosts ] && echo y", "[ -d \"$x\" ]", "(( x++ )) 2>/dev/null"]);
}

#[test]
fn the_real_live_checkout_guard_judges_git_commands() {
    let repo = std::env::temp_dir().join(format!("guard-live-{}", std::process::id()));
    std::fs::create_dir_all(&repo).unwrap();
    let init = std::process::Command::new("git").arg("-C").arg(&repo).args(["init", "-q", "-b", "main"]).status().unwrap();
    assert!(init.success());
    let root = repo.to_string_lossy().into_owned();
    let scope = TurnScope { cwd: Some(root.clone()), live_checkout: Some(root), live_guard: Some(Arc::new(LiveGuard)), ..TurnScope::default() };
    for command in ["git status", "git log --oneline", "echo git"] {
        let passed = verdict(command, Some(&scope)) == ToolDecision::Allow;
        assert_eq!(passed, cfg!(unix), "{command}");
    }
    let moved = verdict("git checkout -b other", Some(&scope));
    let expected = if cfg!(windows) { WINDOWS } else { "is the checkout the Topics server runs from" };
    assert!(matches!(&moved, ToolDecision::Deny { reason } if reason.contains(expected)), "{moved:?}");
    let _ = std::fs::remove_dir_all(&repo);
}

/// Linux only: an orphan's parent is read as 1, which a subreaper would change.
#[cfg(target_os = "linux")]
#[test]
fn the_orphan_of_a_test_takes_term_only() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    let dir = std::path::PathBuf::from(format!("/tmp/topics-tt-rs-{}", std::process::id()));
    let elsewhere = std::env::temp_dir().join(format!("guard-orphan-ws-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::create_dir_all(&elsewhere).unwrap();
    let script = dir.join("fswatch");
    std::fs::write(&script, "#!/bin/bash\nwhile :; do sleep 0.2; done\n").unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let out = Command::new("sh")
        .args(["-c", "\"$0\" </dev/null >/dev/null 2>&1 & echo $!"])
        .arg(&script)
        .current_dir("/")
        .stderr(Stdio::null())
        .output()
        .unwrap();
    let pid = String::from_utf8_lossy(&out.stdout).trim().to_string();
    std::thread::sleep(Duration::from_millis(300));
    let parent = Command::new("ps").args(["-o", "ppid=", "-p", &pid]).output().unwrap();
    let parent = String::from_utf8_lossy(&parent.stdout).trim().to_string();
    let run = |command: String| {
        let line = guarded_command(&command, &elsewhere.to_string_lossy()).unwrap();
        let out = Command::new("bash").args(["-c", &line]).current_dir(&elsewhere).output().unwrap();
        (out.status.success(), String::from_utf8_lossy(&out.stderr).into_owned())
    };
    // The folder goes, as it does when a test ends.
    std::fs::remove_dir_all(&dir).unwrap();
    let kill9 = run(format!("kill -9 {pid}"));
    let term = run(format!("kill {pid}"));
    let _ = Command::new("kill").args(["-9", &pid]).stderr(Stdio::null()).status();
    let _ = std::fs::remove_dir_all(&elsewhere);
    assert_eq!(parent, "1", "the fake watcher is not an orphan of init here");
    assert!(!kill9.0 && kill9.1.contains("an orphan of a test takes TERM only"), "{kill9:?}");
    assert!(term.0, "{term:?}");
}
