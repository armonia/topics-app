//! RUSTSRV-14: the server without Bun is the MCP server of its own agent sessions.
//! The real binary starts a chat on a fake Claude Code or Codex CLI, which keeps
//! the launch line it was handed; that line is then run as the CLI would run it,
//! with no `bun` anywhere on `PATH`, and spoken MCP to.
//!
//! @covers RUSTSRV-14
#![cfg(unix)]

use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

mod support;
use support::{Server, WAIT};

fn path_without_bun() -> String {
    let path = std::env::var("PATH").unwrap_or_default();
    path.split(':').filter(|dir| !Path::new(dir).join("bun").exists()).collect::<Vec<_>>().join(":")
}

fn script(path: &Path, text: String) {
    std::fs::write(path, text).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn wait_for_file(server: &Server, file: &Path) -> String {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Ok(text) = std::fs::read_to_string(file) {
            return text;
        }
        assert!(Instant::now() < deadline, "the CLI was never started\n{}", server.log());
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A server with a chat on `provider` whose first message has been sent.
fn chat(server: &mut Server, provider: &str) -> String {
    server.start();
    let topic = server.api("POST", "/api/topics", json!({ "name": "Bridge" }));
    let (id, session) = (topic["id"].as_str().unwrap().to_string(), topic["sessionKey"].as_str().unwrap().to_string());
    server.api("PATCH", &format!("/api/topics/{id}"), json!({ "provider": provider }));
    let body = json!({ "sessionKey": session, "messages": [{ "role": "user", "content": "Hello." }] });
    // Read to its end by nobody: the fake CLI answers as it likes.
    let stream = server.open("POST", "/api/chat", &body);
    std::mem::forget(stream);
    session
}

struct Launch {
    command: String,
    args: Vec<String>,
}

impl Launch {
    fn with_profile(&self, profile: Option<&str>) -> Launch {
        let mut args: Vec<String> = self.args.iter().filter(|a| !a.starts_with("--profile=")).cloned().collect();
        args.extend(profile.map(|p| format!("--profile={p}")));
        Launch { command: self.command.clone(), args }
    }

    /// Runs the line, sends the requests and returns the answers in request order.
    /// `home` is empty and so is the folder: no agent profile is found.
    fn speak(&self, home: &Path, requests: &[(&str, Value)]) -> Vec<Value> {
        let mut child = Command::new(&self.command)
            .args(&self.args)
            .env_clear()
            .env("PATH", path_without_bun())
            .env("HOME", home)
            .current_dir(home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let answers = requests
            .iter()
            .enumerate()
            .map(|(id, (method, params))| {
                writeln!(input, "{}", json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).unwrap();
                let mut line = String::new();
                output.read_line(&mut line).unwrap();
                let answer: Value = serde_json::from_str(&line).unwrap_or_else(|e| panic!("{method}: {e}: {line:?}"));
                assert_eq!(answer["id"], id, "{answer}");
                answer
            })
            .collect();
        drop(input);
        assert!(child.wait().unwrap().success(), "the bridge ends with its input");
        answers
    }
}

/// The one argument the Rust board has and Bun's list does not (`catalog.rs`).
fn without_the_blocker_list(tools: &Value) -> Value {
    let mut tools = tools.clone();
    for tool in tools.as_array_mut().unwrap() {
        if matches!(tool["name"].as_str(), Some("create_task" | "update_task")) {
            let properties = tool["inputSchema"]["properties"].as_object_mut().unwrap();
            assert!(properties.shift_remove("blockedByTaskIds").is_some(), "{}", tool["name"]);
        }
    }
    tools
}

/// What a session does with its bridge: the lists of Bun, then tools that reach
/// the server as this session.
fn the_bridge_serves(server: &Server, launch: &Launch, session: &str, own_profile: Option<&str>) {
    assert_eq!(launch.command, env!("CARGO_BIN_EXE_topics-server-rs"));
    assert_eq!(launch.args[0], "--topics-mcp-bridge");
    for flag in ["--base-url=http://127.0.0.1:", "--session-key=", "--topics-home="] {
        assert!(launch.args.iter().any(|a| a.starts_with(flag)), "{flag}: {:?}", launch.args);
    }
    assert!(launch.args.contains(&format!("--session-key={session}")), "{:?}", launch.args);
    assert_eq!(launch.args.iter().find_map(|a| a.strip_prefix("--profile=")), own_profile);

    let empty = server.root.join("empty-home");
    std::fs::create_dir_all(&empty).unwrap();
    let golden: Value = serde_json::from_str(include_str!("../../server/mcp/tool-surface.golden.json")).unwrap();
    for profile in [None, Some("dispatch"), Some("codex-dispatch"), Some("global-orchestrator")] {
        let answers = launch.with_profile(profile).speak(&empty, &[("initialize", json!({})), ("tools/list", json!({}))]);
        assert_eq!(answers[0]["result"]["serverInfo"]["name"], "topics-app", "{}", answers[0]);
        // Only Windows words a tool differently: every Unix reads as `darwin` does.
        let expected = &golden["lists"][format!("{}/darwin", profile.unwrap_or("default"))];
        assert!(expected.is_array());
        assert_eq!(&without_the_blocker_list(&answers[1]["result"]["tools"]), expected, "tools/list of {profile:?}");
    }

    let goal = "Prove the bridge without Bun";
    let answers = launch.with_profile(None).speak(
        &empty,
        &[("tools/call", json!({ "name": "set_goal", "arguments": { "content": goal } })), ("tools/call", json!({ "name": "get_goal", "arguments": {} }))],
    );
    for answer in &answers {
        assert!(answer["result"]["content"][0]["text"].is_string() && answer["result"]["isError"] != true, "{answer}\n{}", server.log());
    }
    assert!(answers[1]["result"]["content"][0]["text"].as_str().unwrap().contains(goal), "{}", answers[1]);
}

#[test]
fn a_claude_code_session_is_given_the_server_program_as_its_bridge() {
    let mut server = Server::new("mcp-claude", false);
    server.env = vec![("PATH".into(), path_without_bun())];
    let seen = server.root.join("mcp-config.json");
    script(
        &server.root.join("home/.local/bin/claude"),
        format!(
            r#"#!/bin/sh
case "$1" in --version|-v) echo "2.1.280-test"; exit 0;; esac
for word in "$@"; do
  if [ "$before" = --mcp-config ]; then cp "$word" '{0}.tmp' && mv '{0}.tmp' '{0}'; fi
  before="$word"
done
exec cat >/dev/null
"#,
            seen.display()
        ),
    );
    let session = chat(&mut server, "claude-code");
    let config: Value = serde_json::from_str(&wait_for_file(&server, &seen)).unwrap();
    let spec = &config["mcpServers"]["topics"];
    let launch = Launch { command: spec["command"].as_str().unwrap().into(), args: serde_json::from_value(spec["args"].clone()).unwrap() };
    the_bridge_serves(&server, &launch, &session, None);
}

#[test]
fn a_codex_session_is_given_the_server_program_as_its_bridge() {
    let mut server = Server::new("mcp-codex", false);
    let cli: PathBuf = server.root.join("home/.local/bin/codex");
    let seen = server.root.join("codex-argv");
    script(
        &cli,
        format!(
            r#"#!/bin/sh
case "$1" in --version|-v|-V) echo "codex-cli 0.100.0"; exit 0;; esac
case "$*" in *mcp_servers.topics.command=*) printf '%s\n' "$@" > '{0}.tmp' && mv '{0}.tmp' '{0}';; esac
exit 0
"#,
            seen.display()
        ),
    );
    server.env = vec![("PATH".into(), path_without_bun()), ("CODEX_BIN".into(), cli.display().to_string()), ("CODEX_HOME".into(), server.root.join("codex-home").display().to_string())];
    let session = chat(&mut server, "codex");
    let argv = wait_for_file(&server, &seen);
    let value = |key: &str| {
        let prefix = format!("mcp_servers.topics.{key}=");
        argv.lines().find_map(|l| l.strip_prefix(&prefix)).unwrap_or_else(|| panic!("no {key} in {argv}")).to_string()
    };
    // TOML basic strings and arrays of them read as JSON here.
    let launch = Launch { command: serde_json::from_str(&value("command")).unwrap(), args: serde_json::from_str(&value("args")).unwrap() };
    the_bridge_serves(&server, &launch, &session, None);
}
