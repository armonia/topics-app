//! The live checkout guard of a dispatched session without Bun. The rules are
//! the Rust port of `live-checkout-branch-guard.ts` in `server-worktrees`; the
//! `PreToolUse` hook is a shell line that asks this server and, when no verdict
//! comes back, refuses every command that names git and every file write.

use std::path::{Path, PathBuf};

use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use topics_server_system_around::security::small::{bearer_matches, is_loopback_host};
use topics_server_worktrees::git::live_checkout_guard_hook;

/// Under the hook prefix: the same doors as the hooks (loopback and their token).
pub(super) const PATH: &str = "/api/claude-hooks/live-checkout-guard";

/// The `HOME` of the hook's process: `~` must mean there what it means here.
const HOME_HEADER: &str = "x-topics-hook-home";

/// The token as a header file: in an argument every user of the machine could read it.
pub(super) fn header_path(topics_home: &Path) -> PathBuf {
    topics_home.join("claude-hooks").join("guard-header")
}

pub(super) fn write_header(topics_home: &Path, token: &str) -> std::io::Result<()> {
    use std::io::Write;
    let path = header_path(topics_home);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let staged = path.with_extension(format!("tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&staged);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&staged)?.write_all(format!("Authorization: Bearer {token}\n").as_bytes())?;
    std::fs::rename(&staged, path)
}

fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// The hook settings. `base` is this server on the loopback.
pub(super) fn hooks(base: &str, header_file: &Path) -> Value {
    let (header, url) = (quoted(&header_file.to_string_lossy()), quoted(&format!("{base}{PATH}")));
    let command = format!(
        "( p=$(cat); a=$(printf '%s' \"$p\" | curl --silent --insecure --noproxy '*' --max-time 10 --header @{header} \
         --header 'Content-Type: application/json' --header \"{HOME_HEADER}: $HOME\" --data-binary @- {url} 2>/dev/null); \
         case \"$a\" in ALLOW) exit 0;; 'REFUSE '*) printf '%s\\n' \"${{a#REFUSE }}\" >&2; exit 2;; esac; \
         case \"$p\" in *git*|*'\"file_path\"'*|*'\"notebook_path\"'*) echo 'Refused: the live checkout guard got no verdict from the server, so git commands and file writes are refused to board agents. Try again in a few seconds.' >&2; exit 2;; esac; exit 0 ); \
         s=$?; case $s in 0|2) exit $s;; esac; echo 'Refused: the live checkout guard did not run, so this call is refused to board agents.' >&2; exit 2"
    );
    json!({ "PreToolUse": [{ "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit", "hooks": [{ "type": "command", "command": command }] }] })
}

/// `ALLOW` or `REFUSE <why>`. Anything else makes the hook refuse git.
pub(super) fn answer(headers: &HeaderMap, body: &[u8], token: Option<&str>, live_root: Option<&str>) -> Response {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    if !is_loopback_host(header("host")) {
        return (StatusCode::FORBIDDEN, "localhost only").into_response();
    }
    if !bearer_matches(header("authorization"), token) {
        return (StatusCode::UNAUTHORIZED, "invalid hook token").into_response();
    }
    let Ok(text) = std::str::from_utf8(body) else { return (StatusCode::BAD_REQUEST, "not text").into_response() };
    let Ok(request) = serde_json::from_str::<Value>(text) else { return (StatusCode::BAD_REQUEST, "not JSON").into_response() };
    let input = &request["tool_input"];
    let named = ["command", "file_path", "notebook_path"].into_iter().filter_map(|key| input[key].as_str()).collect::<Vec<_>>().join("\n");
    // Without a folder, or with another `~`, the rules would judge the wrong place.
    if !request["cwd"].is_string() {
        return "REFUSE Refused: the live checkout guard was not told the folder of this call.".into_response();
    }
    let names_home = named.contains('~') || named.contains("HOME");
    let theirs = headers.get(HOME_HEADER).map(|v| v.as_bytes().to_vec());
    let ours = std::env::var_os("HOME").map(|v| v.into_encoded_bytes());
    if names_home && theirs != ours {
        return "REFUSE Refused: your HOME is not the server's, so the live checkout guard cannot follow `~`. Name the folder by its full path.".into_response();
    }
    match live_checkout_guard_hook(text, "", live_root) {
        Ok(None) => "ALLOW".into_response(),
        Ok(Some(why)) => format!("REFUSE {why}").into_response(),
        Err(error) => (StatusCode::BAD_REQUEST, error).into_response(),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::Write;
    use std::process::{Command, Stdio};

    fn command_of(hooks: &Value) -> String {
        hooks["PreToolUse"][0]["hooks"][0]["command"].as_str().unwrap_or_default().to_owned()
    }

    /// The exit code of the hook handed `tool_input.command` run in `cwd`.
    fn run(hook: &str, cwd: &Path, command: &str) -> Option<i32> {
        let mut child = Command::new("sh").args(["-c", hook]).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().ok()?;
        let input = json!({ "tool_input": { "command": command }, "cwd": cwd }).to_string();
        child.stdin.take()?.write_all(input.as_bytes()).ok()?;
        child.wait().ok()?.code()
    }

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("live guard's {name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(std::fs::create_dir_all(&dir).is_ok());
        dir
    }

    async fn serve(token: &'static str) -> String {
        let route = axum::routing::post(move |headers: HeaderMap, body: axum::body::Bytes| async move { answer(&headers, &body, Some(token), None) });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("address"));
        let router: axum::Router = axum::Router::new().route(PATH, route);
        tokio::spawn(async move { axum::serve(listener, router).await });
        base
    }

    #[test]
    fn without_a_server_every_git_command_is_refused() {
        let hook = command_of(&hooks("http://127.0.0.1:1", Path::new("/nonexistent/header")));
        let here = std::env::temp_dir();
        assert_eq!(run(&hook, &here, "git checkout -b x"), Some(2));
        assert_eq!(run(&hook, &here, "x=$(git stash)"), Some(2));
        assert_eq!(run(&hook, &here, "ls -la"), Some(0));
        let input = json!({ "tool_input": { "command": "git stash" }, "cwd": here }).to_string();
        assert!(said(&hook, &input).contains("Try again in a few seconds."));
    }

    /// What the hook writes to standard error.
    fn said(hook: &str, input: &str) -> String {
        let child = Command::new("sh").args(["-c", hook]).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn();
        let out = child.and_then(|mut c| {
            if let Some(mut pipe) = c.stdin.take() {
                pipe.write_all(input.as_bytes())?;
            }
            c.wait_with_output()
        });
        out.map(|o| String::from_utf8_lossy(&o.stderr).into_owned()).unwrap_or_default()
    }

    /// The raw hook input, for a tool that is no `Bash`.
    fn run_raw(hook: &str, input: &str) -> Option<i32> {
        let mut child = Command::new("sh").args(["-c", hook]).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().ok()?;
        child.stdin.take()?.write_all(input.as_bytes()).ok()?;
        child.wait().ok()?.code()
    }

    #[test]
    fn without_a_server_no_file_is_written_and_any_failure_refuses() {
        let hook = command_of(&hooks("http://127.0.0.1:1", Path::new("/nonexistent/header")));
        for key in ["file_path", "notebook_path"] {
            let input = json!({ "tool_name": "Write", "tool_input": { key: "a.ts" }, "cwd": "/" }).to_string();
            assert_eq!(run_raw(&hook, &input), Some(2), "{key}");
        }
        // Whatever stops the hook before its verdict is a refusal too.
        assert_eq!(run_raw(&hook.replacen("p=$(cat);", "p=$(cat); exit 127;", 1), "{}"), Some(2));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_server_judges_and_a_wrong_token_refuses_git() {
        let (home, repo) = (folder("home"), folder("repo"));
        assert!(Command::new("git").args(["init", "-q"]).arg(&repo).status().is_ok_and(|s| s.success()));
        assert!(write_header(&home, "right").is_ok());
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(header_path(&home)).expect("header").permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let header = header_path(&home);
        for (token, status, linked) in [("right", Some(0), Some(2)), ("other", Some(2), Some(2))] {
            let hook = command_of(&hooks(&serve(token).await, &header));
            let repo = repo.clone();
            let got = tokio::task::spawn_blocking(move || (run(&hook, &repo, "git status"), run(&hook, &repo, "git checkout -b x"), run(&hook, &repo, "ls")))
                .await
                .expect("ran");
            assert_eq!(got, (status, linked, Some(0)), "token {token}");
        }
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&repo);
    }
}
