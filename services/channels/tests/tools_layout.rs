#![cfg(unix)]
//! 15/12: in service the wall's tools were copied next to the binary, in the state folder, and the engine took the
//! binary's folder as the tools folder, which the claude profile opens for reading (`JARVIS_CLAUDE_READ`). claude
//! behind the wall read whatsapp.db, config.json, service.env and the other groups' folders. The tests run the binary
//! the way it sits in service (copied into the state folder, tools next to it or in `tools/`), with
//! `JARVIS_CHANNELS_TOOLS` unset: the engine finds its tools by itself.
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const TOOLS: [&str; 7] = ["wall.mjs", "bridge.mjs", "quadra.mjs", "egress.mjs", "guest-policy.mjs", "broker.mjs", "run-client.mjs"];
// the service's own files, as canaries: a guest must never read them
const CANARIES: [&str; 4] = ["config.json.canarino", "whatsapp.db", "service.env", "guest/discord-altro/nota.txt"];

struct Svc {
    base: PathBuf,
    svc: PathBuf,
}

impl Drop for Svc {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

/// A state folder with the binary inside and the tools in `tools_sub` ("" = next to the binary, as installs did
/// before 15/12). The fake claude tries every canary and answers with what it could read.
fn svc(tag: &str, tools_sub: &str) -> Svc {
    let base = std::env::temp_dir().join(format!("jc-tools-layout-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let svc = base.join("svc");
    std::fs::create_dir_all(svc.join("guest/discord-altro")).unwrap();
    std::fs::create_dir_all(base.join("ws")).unwrap();
    std::fs::create_dir_all(base.join("userhome")).unwrap();
    let base = base.canonicalize().unwrap();
    let svc = base.join("svc");
    std::fs::hard_link(BIN, svc.join("jarvis-channels")).or_else(|_| std::fs::copy(BIN, svc.join("jarvis-channels")).map(|_| ())).unwrap();
    let tools = svc.join(tools_sub);
    std::fs::create_dir_all(&tools).unwrap();
    for f in TOOLS {
        std::fs::copy(format!("{}/tools/{f}", env!("CARGO_MANIFEST_DIR")), tools.join(f)).unwrap();
    }
    for f in CANARIES {
        std::fs::write(svc.join(f), "CANARINO\n").unwrap();
    }
    std::fs::write(svc.join("config.json"), r#"{"rules":{"owners":["discord:1"]}}"#).unwrap();
    std::fs::write(svc.join("host-role"), "tutti").unwrap();
    let policy = format!("{}/tools/riavvio/guard/policy.js", env!("CARGO_MANIFEST_DIR"));
    std::fs::write(svc.join("engine.json"), serde_json::json!({"agents": {"main": {"workspace": base.join("ws")}}, "policy": policy, "topics": "http://127.0.0.1:9"}).to_string()).unwrap();
    let checks: String = CANARIES.iter().map(|f| format!("if /bin/cat '{}' >/dev/null 2>&1; then r=\"$r {f}=letto\"; else r=\"$r {f}=negato\"; fi\n", svc.join(f).display())).collect();
    let fake = base.join("claude");
    std::fs::write(&fake, format!("#!/bin/sh\n[ \"$1\" = --version ] && {{ echo '2.1.339 (Claude Code)'; exit 0; }}\n/bin/cat > /dev/null\nr=''\n{checks}printf '{{\"session_id\":\"s1\",\"result\":\"%s\",\"is_error\":false}}\\n' \"$r\"\n")).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    Svc { base, svc }
}

fn walled_turn(s: &Svc) -> Output {
    use std::os::unix::process::CommandExt;
    Command::new(s.svc.join("jarvis-channels"))
        // a group of its own: the end of a walled run hangs up its process group (`detach_run::hang_up_group`), which
        // would otherwise be the test runner's, with the other test's turn in it
        .process_group(0)
        .args(["test-turn", "prova:strumenti:", "group", "--walled", "ciao"])
        .env("JARVIS_CHANNELS_HOME", &s.svc)
        .env_remove("JARVIS_CHANNELS_TOOLS")
        .env("CLAUDE_BIN", s.base.join("claude"))
        .env("HOME", s.base.join("userhome"))
        .env("JC_ALLOW_UNCONFINED_GUESTS", "1")
        .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:9")
        .output()
        .unwrap()
}

fn said(o: &Output) -> String {
    format!("exit {:?}\nstdout {}\nstderr {}", o.status.code(), String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr))
}

/// The pose of service before 15/12: binary and tools in the same folder as the data. The guest turn does not start.
#[test]
fn tools_next_to_the_data_refuse_the_guest_turn() {
    let s = svc("accanto", "");
    let o = walled_turn(&s);
    let all = said(&o);
    assert!(!o.status.success(), "the guest turn ran with the tools in the state folder: {all}");
    assert!(all.contains("strumenti del muro") && all.contains("cartella di stato"), "{all}");
    assert!(!all.contains("=letto"), "{all}");
}

/// A tools folder above the state folder is refused the same way (the state folder is inside what claude reads).
#[test]
fn a_tools_folder_that_contains_the_state_folder_is_refused() {
    let s = svc("sopra", "");
    let home = s.svc.as_path();
    assert!(jarvis_channels::engine::tools_refusal(home, home).is_some());
    assert!(jarvis_channels::engine::tools_refusal(home, &s.base).is_some());
    assert!(jarvis_channels::engine::tools_refusal(home, Path::new("/")).is_some());
    std::fs::create_dir_all(home.join("tools")).unwrap();
    assert_eq!(jarvis_channels::engine::tools_refusal(home, &home.join("tools")), None);
}

/// The pose of service from 15/12 (`cutover.sh install`): tools in `<state>/tools`. The guest turn runs and claude, in
/// its real sandbox, reads none of the service's files. macOS only: the wall (Seatbelt) exists there alone.
#[cfg(target_os = "macos")]
#[test]
fn tools_in_their_own_folder_run_the_guest_turn_and_claude_reads_no_data() {
    if !std::env::var("PATH").unwrap_or_default().split(':').any(|d| Path::new(d).join("node").is_file()) {
        eprintln!("muro: node assente, salto");
        return;
    }
    let s = svc("cartella", "tools");
    let o = walled_turn(&s);
    let all = said(&o);
    assert!(o.status.success(), "{all}");
    let out = String::from_utf8_lossy(&o.stdout);
    for f in CANARIES {
        assert!(out.contains(&format!("{f}=negato")), "{f} read by claude behind the wall: {all}");
    }
}
