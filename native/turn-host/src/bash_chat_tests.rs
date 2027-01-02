//! What a command leaves behind is recorded, and the same chat may stop it later.

use super::*;

/// One `bash` call of `session`, with the events it journalled.
fn call(session: &str, owned: Value, command: &str) -> (String, Vec<Value>) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let base = std::env::temp_dir().join(format!("topics-chat-procs-ws-{}", std::process::id()));
    std::fs::create_dir_all(&base).unwrap();
    let (_abort_tx, abort) = watch::channel(None);
    let (_ctl_tx, ctl) = mpsc::unbounded_channel();
    let spec = json!({"sessionKey": session, "processes": {"serverPid": 0, "owned": owned}});
    let mut events = Vec::new();
    let out = rt.block_on(run("call", &json!({"command": command}), &base, &base, &spec, abort, ctl, &mut |e: Value| events.push(e)));
    (out.content, events)
}

/// @covers WORKTREE-STD-04
#[test]
fn a_command_builds_with_what_the_server_says_of_its_chat() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let base = std::env::temp_dir();
    let asked = |processes: Value| {
        let (_abort_tx, abort) = watch::channel(None);
        let (_ctl_tx, ctl) = mpsc::unbounded_channel();
        let spec = json!({"sessionKey": "topic:rs-build", "processes": processes});
        rt.block_on(run("call", &json!({"command": "echo \"[$CARGO_TARGET_DIR]\""}), &base, &base, &spec, abort, ctl, &mut |_: Value| {})).content
    };
    let said = asked(json!({"serverPid": 0, "owned": [], "env": [["CARGO_TARGET_DIR", "/shared/app"]]}));
    assert_eq!(said.trim(), "[/shared/app]");
    assert_eq!(asked(json!({"serverPid": 0, "owned": []})).trim(), "[]");
}

fn alive(pid: u32) -> bool {
    crate::chat_procs::started_of(pid).is_some()
}

#[test]
fn a_chat_stops_what_an_earlier_command_left_and_another_chat_cannot() {
    let (said, events) = call("topic:rs-owner", json!([]), "cd / && { nohup sleep 300 >/dev/null 2>&1 & echo $!; }");
    let pid: u32 = said.trim().parse().unwrap();
    let started: Vec<&Value> = events.iter().filter(|e| e["e"] == "procs_started").collect();
    assert_eq!(started.len(), 1, "{events:?}");
    let entry = &started[0]["list"][0];
    assert_eq!(entry["pid"], pid);
    let key = format!("{pid}:{}", entry["started"].as_str().unwrap());

    let (said, _) = call("topic:rs-stranger", json!([]), &format!("kill {pid}"));
    assert!(said.contains("topics signal guard: refused"), "{said}");
    let (said, _) = call("topic:rs-reused", json!([format!("{pid}:another")]), &format!("kill {pid}"));
    assert!(said.contains("topics signal guard: refused"), "{said}");
    assert!(alive(pid));

    // A restarted server and host: only the list the server read from the database.
    let (said, _) = call("topic:rs-restarted", json!([key]), &format!("kill {pid}"));
    assert!(!said.contains("refused"), "{said}");
    for _ in 0..80 {
        if !alive(pid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("{pid} still runs");
}

/// The shell of the call is gone when the script signals: what the script started is still its own.
#[test]
fn a_detached_script_stops_its_own_child_and_no_foreign_process() {
    let dir = std::env::temp_dir().join(format!("topics-chat-procs-detached-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (script, report) = (dir.join("detached.sh"), dir.join("report"));
    let mut foreign = std::process::Command::new("sleep").arg("300").current_dir("/").spawn().unwrap();
    // `cd /` keeps the workspace rule out; the sleep lets the shell of the call exit.
    let body = format!(
        "cd /\nsleep 300 & own=$!\nsleep 1\nkill $own; a=$?\nkill {}; b=$?\n\
         sleep 300 & other=$!\nsleep 300 & server=$!\nsleep 1\n\
         before=$TOPICS_SIGNAL_GUARD_PROTECT\nexport TOPICS_SIGNAL_GUARD_PROTECT=$server\nkill $other; c=$?\n\
         export TOPICS_SIGNAL_GUARD_PROTECT=$before\nkill $other $server\necho \"$a $b $own $c\" > '{report}.tmp'; mv '{report}.tmp' '{report}'\n",
        foreign.id(),
        report = report.display(),
    );
    std::fs::write(&script, body).unwrap();
    call("topic:rs-detached", json!([]), &format!("(nohup bash '{}' >/dev/null 2>&1 &)", script.display()));
    for _ in 0..300 {
        if report.exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let said = std::fs::read_to_string(&report).unwrap();
    let spared = foreign.try_wait().unwrap().is_none();
    let _ = foreign.kill();
    let _ = foreign.wait();
    let _ = std::fs::remove_dir_all(&dir);
    let mut said = said.split_whitespace();
    assert_eq!((said.next(), said.next()), (Some("0"), Some("1")), "own kill, foreign kill");
    assert!(spared, "the foreign process took the signal");
    let own: u32 = said.next().unwrap().parse().unwrap();
    // A parent that runs the server is above every chat (`systemd --user` takes the orphans).
    assert_eq!(said.next(), Some("1"), "a caller that runs the server vouches for nothing");
    for _ in 0..80 {
        if !alive(own) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("{own} still runs");
}

#[test]
fn a_later_command_of_the_same_turn_already_knows_it() {
    let (said, _) = call("topic:rs-turn", json!([]), "cd / && { nohup sleep 300 >/dev/null 2>&1 & echo $!; }");
    let pid: u32 = said.trim().parse().unwrap();
    let (said, _) = call("topic:rs-turn", json!([]), &format!("kill {pid}"));
    assert!(!said.contains("refused"), "{said}");
}

/// Scripts ask in loops whether a process is there, and every `bash` below an agent
/// runs the preamble: hundreds of programs a second on a busy computer.
/// @covers CHAT-NTOOL-09
#[test]
fn asking_whether_a_process_lives_starts_no_other_program() {
    let base = std::env::temp_dir().join(format!("topics-cheap-guard-{}", std::process::id()));
    let (bin, log) = (base.join("bin"), base.join("started"));
    std::fs::create_dir_all(&bin).unwrap();
    for name in ["ps", "awk", "basename", "dirname", "tr", "grep", "paste"] {
        let file = bin.join(name);
        std::fs::write(&file, format!("#!/bin/sh\necho {name} >> '{}'\n", log.display())).unwrap();
        std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    }
    let started = |command: &str| {
        let _ = std::fs::remove_file(&log);
        let (said, _) = call("topic:rs-cheap", json!([]), &format!("export PATH='{}':$PATH; {command}", bin.display()));
        (said.trim().to_string(), std::fs::read_to_string(&log).unwrap_or_default())
    };
    let asked = started("kill -0 $$; echo $?; bash -c 'kill -0 $$; echo $?'; kill -0 999999999 2>/dev/null; echo $?");
    let looked_into = started("kill 1");
    let _ = std::fs::remove_dir_all(&base);
    assert_eq!(asked, ("0\n0\n1".to_string(), String::new()));
    assert!(looked_into.1.contains("ps"), "a real signal is still looked into: {looked_into:?}");
}

/// A temporary folder written with `//` or `/./`: the guard did not know itself in PATH,
/// took itself for the real `kill` and called itself for ever.
/// @covers CHAT-NTOOL-09
#[test]
fn a_guard_reached_by_an_untidy_path_still_sends_the_signal() {
    use std::os::unix::process::CommandExt;
    let base = std::env::temp_dir().canonicalize().unwrap();
    let name = format!("topics-signal-guard-untidy-{}", std::process::id());
    let dir = base.join(&name);
    write_guard(&dir, GUARD).unwrap();
    for between in ["//", "/./"] {
        let preamble = format!("{}{between}{name}/preamble.sh", base.display());
        let line = format!("source '{preamble}' /; /bin/sleep 60 & kill $!; wait $!; echo $?");
        let mut shell = std::process::Command::new("/bin/bash")
            .args(["-c", &line])
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .stdout(std::process::Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let ended = (0..150).any(|_| {
            std::thread::sleep(Duration::from_millis(100));
            shell.try_wait().unwrap().is_some()
        });
        if !ended {
            // SAFETY: the group this test started, still led by the shell it holds.
            unsafe { libc::killpg(shell.id() as libc::pid_t, libc::SIGKILL) };
        }
        let said = shell.wait_with_output().unwrap().stdout;
        assert!(ended, "{between}: the guard never ended");
        assert_eq!(String::from_utf8_lossy(&said).trim(), "143", "{between}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// Two versions of the guard in PATH (a server update under a running chat): each took
/// the other for the real `kill`, and a signal bounced between them for ever.
/// @covers CHAT-NTOOL-09
#[test]
fn two_guards_in_the_path_still_send_the_signal() {
    use std::os::unix::process::CommandExt;
    let base = std::env::temp_dir().canonicalize().unwrap();
    let dirs: Vec<_> = ["old", "new"].iter().map(|v| base.join(format!("topics-signal-guard-two-{v}-{}", std::process::id()))).collect();
    for dir in &dirs {
        write_guard(dir, GUARD).unwrap();
    }
    let (old, new) = (dirs[0].display(), dirs[1].display());
    let line = format!("source '{new}/preamble.sh' /; /bin/sleep 60 & kill $!; wait $!; echo $?; command kill -l 15");
    let mut shell = std::process::Command::new("/bin/bash")
        .args(["-c", &line])
        .env_clear()
        .env("PATH", format!("{old}:/usr/bin:/bin:/usr/sbin:/sbin"))
        .stdout(std::process::Stdio::piped())
        .process_group(0)
        .spawn()
        .unwrap();
    let ended = (0..150).any(|_| {
        std::thread::sleep(Duration::from_millis(100));
        shell.try_wait().unwrap().is_some()
    });
    if !ended {
        // SAFETY: the group this test started, still led by the shell it holds.
        unsafe { libc::killpg(shell.id() as libc::pid_t, libc::SIGKILL) };
    }
    let said = shell.wait_with_output().unwrap().stdout;
    assert!(ended, "the two guards passed the signal to each other");
    assert_eq!(String::from_utf8_lossy(&said).split_whitespace().collect::<Vec<_>>(), ["143", "TERM"]);
    for dir in &dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[test]
fn calls_that_start_together_never_run_a_half_written_guard() {
    for round in 0..40 {
        let dir = std::env::temp_dir().join(format!("topics-chat-procs-guard-{}-{round}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    write_guard(&dir, "#!/bin/bash\nexit 0\n").unwrap();
                    let status = std::process::Command::new(dir.join("kill")).status().map_err(|e| e.to_string());
                    assert!(status.as_ref().is_ok_and(|s| s.success()), "{status:?}");
                });
            }
        });
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Read right after the shell ends, a program just launched is still in `exec`.
#[cfg(target_os = "linux")]
#[test]
fn a_program_still_starting_when_its_command_ends_is_not_missed() {
    for _ in 0..100 {
        let mark = crate::chat_procs::new_mark();
        let line = "cd /; nohup sleep 300 >/dev/null 2>&1 &";
        assert!(std::process::Command::new("/bin/bash").args(["-c", line]).env(crate::chat_procs::MARK_ENV, &mark).status().unwrap().success());
        let found = crate::chat_procs::scan(&mark);
        assert_eq!(found.len(), 1);
        // SAFETY: a plain signal to the sleep this test started.
        unsafe { libc::kill(found[0].pid as libc::pid_t, libc::SIGKILL) };
    }
}

/// Where the system hides a program's environment (macOS), only the command's
/// process group says it is the chat's. `env -i` shows the same blindness here.
#[test]
fn a_program_whose_environment_shows_nothing_is_still_the_chats() {
    let start = "cd / && { nohup env -i /bin/sleep 300 >/dev/null 2>&1 & echo $!; }";
    let (said, events) = call("topic:rs-bare", json!([]), start);
    let pid: u32 = said.trim().parse().unwrap();
    let listed = |events: &[Value]| events.iter().filter(|e| e["e"] == "procs_started").flat_map(|e| e["list"].as_array().cloned().unwrap_or_default()).collect::<Vec<_>>();
    assert!(listed(&events).iter().any(|p| p["pid"] == pid && p["keep"] == false), "{events:?}");
    assert!(!call("topic:rs-bare", json!([]), &format!("kill {pid}")).0.contains("refused"));

    // Declared on the command line, it is a service even when it cannot be read.
    let (said, events) = call("topic:rs-bare", json!([]), &format!("TOPICS_KEEP=1; {start}"));
    let service: u32 = said.trim().parse().unwrap();
    assert!(listed(&events).iter().any(|p| p["pid"] == service && p["keep"] == true), "{events:?}");
    assert!(!call("topic:rs-bare", json!([]), &format!("kill {service}")).0.contains("refused"));
}
