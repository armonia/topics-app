//! One-shot commands that build a prompt (here `test-turn --walled`) must use the owner name from
//! config.json, not the generic "il proprietario": the long-lived service did, one-shot processes did not.

use std::os::unix::fs::PermissionsExt;
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

#[test]
fn test_turn_prompt_uses_the_configured_owner_name() {
    let dir = std::env::temp_dir().join(format!("owner-name-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // minimal wall: a fake policy and fake wall/bridge scripts, same as tests/compat.rs
    let policy = dir.join("policy.js");
    std::fs::write(&policy, "export function seatbeltProfile(dirs) { return 'profilo:' + dirs.join(','); }\n").unwrap();
    let tools = dir.join("tools");
    std::fs::create_dir_all(&tools).unwrap();
    std::fs::write(tools.join("wall.mjs"), "// fake\n").unwrap();
    // the bridge writes claude's sandbox profile (here: everything allowed, the claude is fake) and prints its addresses
    std::fs::write(tools.join("bridge.mjs"), "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.JARVIS_CLAUDE_PROFILE, '(version 1)\\n(allow default)\\n');\nconsole.log('http://127.0.0.1:9/ http://127.0.0.1:8');\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n").unwrap();
    std::fs::write(dir.join("engine.json"), format!(r#"{{"agents":{{"main":{{"workspace":"{0}"}}}},"policy":"{0}/policy.js"}}"#, dir.display())).unwrap();
    std::fs::write(dir.join("config.json"), r#"{"rules":{"owner_name":"Ada","owners":["whatsapp:+390000"]}}"#).unwrap();
    std::fs::write(dir.join("host-role"), "tutti").unwrap();
    // fake claude: saves its arguments and stdin, then fails so no model is ever reached
    let shim = dir.join("claude");
    let cap = dir.join("captured.txt");
    std::fs::write(&shim, format!("#!/bin/bash\n[ \"$1\" = --version ] && {{ echo '2.1.339 (Claude Code)'; exit 0; }}\n{{ printf '%s\\n' \"$@\"; cat; }} >> '{}'\nexit 1\n", cap.display())).unwrap();
    std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();
    let o = Command::new(BIN)
        .args(["test-turn", "whatsapp:guest", "group", "--walled", "ciao"])
        .env("JARVIS_CHANNELS_HOME", &dir)
        .env("CLAUDE_BIN", &shim)
        .env("JC_ALLOW_UNCONFINED_GUESTS", "1")
        .env("JARVIS_CHANNELS_TOOLS", &tools)
        .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:9")
        .env("HOME", &dir)
        .output()
        .unwrap();
    let seen = std::fs::read_to_string(&cap).unwrap_or_default();
    assert!(seen.contains("PER ADA:"), "prompt must name the owner; stderr {}, seen {seen}", String::from_utf8_lossy(&o.stderr));
    assert!(!seen.contains("PER IL PROPRIETARIO:"), "generic owner label leaked: {seen}");
    let _ = std::fs::remove_dir_all(&dir);
}
