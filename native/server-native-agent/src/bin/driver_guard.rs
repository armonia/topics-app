//! Talks to `driver-guard.ts`: one JSON request per line, one JSON reply per line.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_native_agent::api::AutonomyLevel;
use topics_server_native_agent::guard::review;
use topics_server_native_agent::guard::*;
use topics_server_native_agent::ports::{ChatCheckouts, HostFacts, LiveCheckout, ProtectedRoots};
use topics_server_native_agent::shell;

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn opt(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_string)
}

fn list(v: &Value, key: &str) -> Vec<String> {
    v.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(|x| x.as_str().map(str::to_string)).collect()
}

fn object(v: &Value, key: &str) -> Map<String, Value> {
    v.get(key).and_then(Value::as_object).cloned().unwrap_or_default()
}

/// The live checkout guard answers what the test computed with the Bun one.
#[derive(Debug)]
struct FixedLive(Option<String>);

impl LiveCheckout for FixedLive {
    fn refusal(&self, _: &str, _: &str, _: &str) -> Option<String> {
        self.0.clone()
    }
}

fn scope(v: &Value) -> Option<TurnScope> {
    let s = v.get("scope").filter(|s| s.is_object())?;
    Some(TurnScope {
        temp_dir: opt(s, "tempDir"),
        created_paths: list(s, "createdPaths").into_iter().collect::<HashSet<_>>(),
        cwd: opt(s, "cwd"),
        live_checkout: opt(s, "productionRoot"),
        worktree_root: opt(s, "worktreeRoot"),
        deletable_folders: list(s, "deletableFolders"),
        live_guard: Some(Arc::new(FixedLive(opt(v, "liveReason")))),
        leased_push_is_reviewed: s.get("leasedPushIsReviewed").and_then(Value::as_bool).unwrap_or(false),
        ..TurnScope::default()
    })
}

struct Facts<'a>(&'a Value);

impl HostFacts for Facts<'_> {
    fn production_root(&self) -> Option<String> {
        opt(self.0, "productionRoot")
    }
    fn worktree_root(&self) -> String {
        text(self.0, "worktreeRoot").to_string()
    }
    fn deletable_folders_setting(&self) -> Option<String> {
        opt(self.0, "setting")
    }
    fn app_data_dir(&self) -> String {
        text(self.0, "appData").to_string()
    }
}

struct Protected(HashSet<String>);

impl ProtectedRoots for Protected {
    fn is_protected_root(&self, root: &str, _: &str, _: &str) -> bool {
        self.0.contains(root)
    }
}

/// Real git, no other chat alive.
struct Checkouts {
    scratch: String,
    id: String,
    repo: Option<String>,
    keep: Option<String>,
}

#[async_trait::async_trait]
impl ChatCheckouts for Checkouts {
    fn ensure_scratch_dir(&self, _: &str, _: Option<&str>) -> String {
        let _ = std::fs::create_dir_all(&self.scratch);
        self.scratch.clone()
    }
    fn scratch_id(&self, _: &str) -> String {
        self.id.clone()
    }
    async fn git(&self, cwd: &str, args: &[&str]) -> (i32, String) {
        match tokio::process::Command::new("git").arg("-C").arg(cwd).args(args).output().await {
            Ok(out) => (out.status.code().unwrap_or(1), String::from_utf8_lossy(&out.stderr).into_owned()),
            Err(error) => (1, error.to_string()),
        }
    }
    fn is_live(&self, _: &str) -> bool {
        false
    }
    fn last_claim(&self, _: &str) -> i64 {
        0
    }
    fn claim(&self, _: &str) {}
    async fn lock(&self, _: &str) -> Box<dyn Send> {
        Box::new(())
    }
    async fn reason_to_keep(&self, _: &str, _: i64, _: &str, _: &mut HashMap<String, bool>) -> Option<String> {
        self.keep.clone()
    }
    fn worktree_repo_of(&self, _: &str) -> Option<String> {
        self.repo.clone()
    }
}

fn level(v: &Value) -> AutonomyLevel {
    level_for(v.get("level").and_then(Value::as_str))
}

fn handle(request: &Value, runtime: &tokio::runtime::Runtime) -> String {
    // The guards read HOME, TMPDIR and TMP when they decide.
    if let Some(env) = request.get("env").and_then(Value::as_object) {
        for (name, value) in env {
            match value.as_str() {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }
    let reply = match text(request, "op") {
        "parse" => {
            let source = shell::u(text(request, "source"));
            return shell::with_parser_stack(|| {
                let dump = shell::dump_script(&shell::parse(&source));
                if shell::blown() {
                    json!({ "blown": true }).to_string()
                } else {
                    dump
                }
            })
            .unwrap_or_else(|| json!({ "panic": true }).to_string());
        }
        "decide" => match decide(text(request, "tool"), &object(request, "input"), level(request), scope(request).as_ref()) {
            ToolDecision::Allow => json!({ "allow": true }),
            ToolDecision::Deny { reason } => json!({ "allow": false, "reason": reason }),
        },
        "rm" => {
            let scope = scope(request);
            let command = text(request, "command");
            json!({ "reason": rm_guard_refusal(command, scope.as_ref()), "blown": false })
        }
        "kill" => json!({ "reason": kill_guard_reason(text(request, "command")) }),
        "created" => json!(paths_created_by(text(request, "command"), text(request, "cwd"))),
        "record" => {
            let mut created = HashSet::new();
            let input = object(request, "input");
            // The call is taken as done: what was missing and is there now was created by it.
            let absent = watch_turn_creations(text(request, "tool"), &input, text(request, "workspace"));
            record_turn_created_paths(&mut created, absent);
            let mut created: Vec<_> = created.into_iter().collect();
            created.sort();
            json!(created)
        }
        "watch" => json!(watch_turn_creations(text(request, "tool"), &object(request, "input"), text(request, "workspace"))),
        "level" => json!(level(request)),
        "linesToJudge" => json!(review::lines_to_judge(text(request, "command"))),
        "inlineScripts" => json!(review::inline_scripts(&list(request, "argv"))),
        "withInlineCode" => json!(review::with_inline_code(text(request, "command"))),
        "powershell" => json!(review::powershell_as_shell(text(request, "command"))),
        "fixedRefusal" => {
            let asked = review::ReviewRequest {
                tool_name: text(request, "tool").to_string(),
                input: json!({ "command": text(request, "command") }),
                cwd: opt(request, "cwd"),
                production_root: opt(request, "productionRoot"),
                ..review::ReviewRequest::default()
            };
            let flag = |key: &str| request.get(key).and_then(Value::as_bool).unwrap_or(false);
            json!(review::fixed_refusal(&asked, review::Chat { free: flag("free"), reviewed: flag("reviewed") }))
        }
        "scheduledRefusal" => json!(review::scheduled_command_refusal(&list(request, "argv"), opt(request, "stdin").as_deref(), text(request, "cwd"), opt(request, "productionRoot").as_deref())),
        "turnTempDir" => json!(turn_temp_dir(text(request, "id"))),
        "writeRoots" => json!(load_write_roots(text(request, "workspace"), text(request, "file"))),
        "insideAnyRoot" => json!(inside_any_root(text(request, "abs"), &list(request, "roots"))),
        "searchRoot" => {
            let protected = Protected(list(request, "protected").into_iter().collect());
            match resolve_search_root(text(request, "workspace"), text(request, "root"), &protected) {
                SearchRoot::Ok { root, home } => json!({ "ok": true, "root": root, "home": home }),
                SearchRoot::Refused { reason, missing: true } => json!({ "ok": false, "reason": reason, "missing": true }),
                SearchRoot::Refused { reason, .. } => json!({ "ok": false, "reason": reason }),
            }
        }
        "signal" => match (guarded_command(text(request, "command"), text(request, "workspace")), signal_guard_dir()) {
            (Ok(command), Ok(dir)) => json!({ "command": command, "dir": dir }),
            _ => json!({ "error": true }),
        },
        "hostGuards" => json!(host_guards(&Facts(request))),
        "isolate" => {
            let ports = Checkouts { scratch: text(request, "scratch").to_string(), id: text(request, "id").to_string(), repo: opt(request, "repo"), keep: opt(request, "keep") };
            let workspace = opt(request, "workspace");
            let production = opt(request, "productionRoot");
            let made = runtime.block_on(ensure_isolated_workspace(workspace.as_deref(), "key", production.as_deref(), None, &ports));
            let session = session_workspace(workspace.as_deref(), "key", production.as_deref(), None, &ports);
            let isolated = isolated_path_for(workspace.as_deref(), "key", production.as_deref(), None, &ports);
            match made {
                Ok(path) => json!({ "path": path, "session": session, "isolated": isolated }),
                Err(error) => json!({ "error": error, "session": session, "isolated": isolated }),
            }
        }
        other => json!({ "unknown": other }),
    };
    reply.to_string()
}

fn main() {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(request) => handle(&request, &runtime),
            Err(error) => json!({ "bad": error.to_string() }).to_string(),
        };
        // Line readers split on these too.
        let reply = reply.replace('\u{2028}', "\\u2028").replace('\u{2029}', "\\u2029");
        let mut out = stdout.lock();
        if writeln!(out, "{reply}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
