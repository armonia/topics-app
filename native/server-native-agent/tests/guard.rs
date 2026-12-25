//! The Bun tests' cases that matter without Bun; `parity-guard.test.ts` compares
//! the two implementations case by case.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_native_agent::api::AutonomyLevel;
use topics_server_native_agent::guard::*;
use topics_server_native_agent::ports::{ChatCheckouts, LiveCheckout};

/// The guard reads POSIX paths only, so on Windows it lets no command through.
/// The tests run there too: every "allowed" below is then expected refused.
const POSIX: bool = cfg!(unix);

fn input(command: &str) -> Map<String, Value> {
    json!({ "command": command }).as_object().cloned().unwrap_or_default()
}

fn allowed(command: &str, level: AutonomyLevel, scope: Option<&TurnScope>) -> bool {
    decide("bash", &input(command), level, scope) == ToolDecision::Allow
}

fn auto(command: &str) -> bool {
    allowed(command, AutonomyLevel::AutoApply, None)
}

#[test]
fn levels() {
    assert_eq!(DEFAULT_AUTONOMY, AutonomyLevel::AutoApply);
    assert_eq!(level_for(Some("banana")), AutonomyLevel::AutoApply);
    assert_eq!(level_for(None), AutonomyLevel::AutoApply);
    assert_eq!(level_for(Some("yolo")), AutonomyLevel::Yolo);
    for tool in ["read_file", "grep", "glob", "todo_write", "web_fetch", "tool_search"] {
        assert_eq!(decide(tool, &Map::new(), AutonomyLevel::Ask, None), ToolDecision::Allow);
    }
    for tool in ["write_file", "edit_file", "bash", "mcp__a__b"] {
        assert!(matches!(decide(tool, &input("ls"), AutonomyLevel::Ask, None), ToolDecision::Deny { .. }));
    }
}

#[test]
fn what_cannot_be_undone_is_refused() {
    // Unset on a bare Linux runner, and then `$TMPDIR` is rightly a path nobody can name.
    if std::env::var_os("TMPDIR").is_none() {
        std::env::set_var("TMPDIR", "/tmp");
    }
    for command in [
        "rm -rf build", "rm -fr /home/x", "git reset --hard HEAD~3", "git clean -fd", "git push --force origin main", "git push -f", "git branch -D main",
        "chmod -R 777 .", "dd if=/dev/zero of=/dev/disk2", "rm -rf /", "rm -rf ~", "rm -rf $HOME", "echo 'rm -rf /' > note.md", "bash -c 'rm -rf /'",
        "echo $(rm -rf /etc)", "cd /tmp && rm -rf x /etc", "r''m -rf /etc", "$'\\x72m' -rf /etc", "echo rm -rf /etc | sh", "$(echo rm) -rf /etc",
    ] {
        assert!(!auto(command), "{command}");
    }
    for command in ["git reset HEAD~1", "git push origin main", "npm run format", "grep -rf pattern .", "echo 'rm -rf' >> note.md", "rm nota.txt", "bun test", "rm -rf /tmp/anything", "rm -rf $TMPDIR/scratch"] {
        assert_eq!(auto(command), POSIX, "{command}");
    }
}

#[test]
fn the_turn_owns_its_folder_and_what_it_created() {
    let scope = TurnScope { temp_dir: Some("/tmp/topics-turn-xyz".into()), cwd: Some("/tmp/topics-turn-xyz".into()), ..TurnScope::default() };
    assert_eq!(allowed("rm -rf scratch", AutonomyLevel::AutoApply, Some(&scope)), POSIX);
    let project = TurnScope { cwd: Some("/home/x/project".into()), created_paths: ["/home/x/project/s.tmp".to_string()].into(), ..TurnScope::default() };
    assert_eq!(allowed("rm -f s.tmp", AutonomyLevel::AutoApply, Some(&project)), POSIX);
    assert!(!allowed("rm -f other.tmp", AutonomyLevel::AutoApply, Some(&project)));
    assert_eq!(paths_created_by("mkdir -p sub/dir", "/work"), ["/work/sub/dir"]);
    assert_eq!(paths_created_by("git worktree add ../scratch feature-x", "/work"), ["/scratch"]);
}

#[test]
fn kill_guard_holds_at_every_level() {
    for command in ["pkill -f foo -P 1", "sudo pkill foo -P 1", "echo hi && killall node -u 1", "echo $(pgrep -f x -P 1)"] {
        assert!(kill_guard_reason(command).is_some(), "{command}");
        assert!(!allowed(command, AutonomyLevel::Yolo, None), "{command}");
    }
    for command in ["pkill -P 1 -f foo", "pkill -9 -u 1000 node", "pgrep -fl -P 1 sleep", "killall -q node", "echo pkill foo -P 1", "grep pkill file -n"] {
        assert_eq!(kill_guard_reason(command), None, "{command}");
    }
}

#[test]
fn input_no_parser_should_follow_is_refused_without_crashing() {
    for command in ["$(".repeat(100_000), "(".repeat(100_000), "sudo ".repeat(100_000) + "rm x", "ssh h ".repeat(60) + "ls", "f() ".repeat(100_000), format!("rm -rf /tmp/{}", "{a,b}".repeat(60))] {
        assert!(!auto(&command), "{}", command.get(..40).unwrap_or(&command));
    }
}

#[derive(Debug)]
struct Live;

impl LiveCheckout for Live {
    fn refusal(&self, command: &str, _: &str, _: &str) -> Option<String> {
        command.contains("checkout").then(|| "Refused.".to_string())
    }
}

#[test]
fn a_live_checkout_keeps_its_head() {
    let mut scope = TurnScope { cwd: Some("/prod".into()), live_checkout: Some("/prod".into()), live_guard: Some(Arc::new(Live)), ..TurnScope::default() };
    assert!(!allowed("git checkout x", AutonomyLevel::Yolo, Some(&scope)));
    assert_eq!(allowed("git log", AutonomyLevel::Yolo, Some(&scope)), POSIX);
    // Not wired: nothing that says git runs.
    scope.live_guard = None;
    assert!(!allowed("git log", AutonomyLevel::Yolo, Some(&scope)));
}

/// Git that always fails, no other chat.
struct NoCheckout(String);

#[async_trait::async_trait]
impl ChatCheckouts for NoCheckout {
    fn ensure_scratch_dir(&self, _: &str, _: Option<&str>) -> String {
        self.0.clone()
    }
    fn scratch_id(&self, _: &str) -> String {
        "id".into()
    }
    async fn git(&self, _: &str, _: &[&str]) -> (i32, String) {
        (128, "boom\n".into())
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
        None
    }
    fn worktree_repo_of(&self, _: &str) -> Option<String> {
        None
    }
}

#[tokio::test]
async fn a_checkout_that_cannot_be_made_never_falls_back_to_production() {
    let here = env!("CARGO_MANIFEST_DIR");
    let ports = NoCheckout("/nonexistent-scratch".into());
    let error = ensure_isolated_workspace(Some(here), "topic:x", Some(here), None, &ports).await.expect_err("no checkout");
    assert!(error.ends_with("boom"), "{error}");
    assert_eq!(session_workspace(Some(here), "topic:x", Some(here), None, &ports).as_deref(), Some("/nonexistent-scratch/id"));
    assert_eq!(ensure_isolated_workspace(Some("/"), "topic:x", Some(here), None, &ports).await, Ok(Some("/".into())));
}

#[test]
fn write_roots_of_a_missing_file_are_none() {
    assert!(load_write_roots("/w", "/nonexistent.json").is_empty());
    assert!(inside_any_root("/a/b", &["/a".into()]));
    assert!(!inside_any_root("/ab", &["/a".into()]));
}
