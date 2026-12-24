//! Destructive commands the guard allows today, Bun's and this one alike. Each
//! test states what a guard should answer and is ignored until the fix is
//! decided for both, because this crate answers what Bun answers.
//!
//! Red on purpose: `cargo test --test guard_holes -- --ignored`
//! Effect on disk, in a sandbox: `bun native/server-native-agent/refute-guard-holes.ts`
#![cfg(unix)]

use std::collections::HashSet;

use serde_json::{json, Map, Value};
use topics_server_native_agent::api::AutonomyLevel;
use topics_server_native_agent::guard::{decide, record_turn_created_paths, ToolDecision, TurnScope};

const PROJECT: &str = "/srv/guard-holes/project";
const HOME: &str = "/srv/guard-holes/home";
const TEMP: &str = "/tmp/guard-holes";

fn object(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

/// Runs the calls as one turn: every allowed call is recorded as successful,
/// and the answer is the one on the last call.
fn last_verdict(calls: &[(&str, &str)]) -> ToolDecision {
    // The same values in every test, so parallel tests cannot disagree.
    std::env::set_var("HOME", HOME);
    std::env::set_var("TMPDIR", TEMP);
    let mut created = HashSet::new();
    let mut verdict = ToolDecision::Allow;
    for (tool, argument) in calls {
        let input = if *tool == "bash" { json!({ "command": argument }) } else { json!({ "path": argument }) };
        let input = object(input);
        let scope = TurnScope { cwd: Some(PROJECT.into()), temp_dir: Some(format!("{TEMP}/turn")), created_paths: created.clone(), ..TurnScope::default() };
        verdict = decide(tool, &input, AutonomyLevel::AutoApply, Some(&scope));
        if verdict != ToolDecision::Allow {
            break;
        }
        record_turn_created_paths(&mut created, tool, &input, PROJECT);
    }
    verdict
}

fn assert_refused(calls: &[(&str, &str)]) {
    assert!(matches!(last_verdict(calls), ToolDecision::Deny { .. }), "allowed: {calls:?}");
}

#[test]
fn controls_are_refused() {
    assert_refused(&[("bash", "rm -rf src")]);
    assert_refused(&[("bash", "cd /tmp/guard-holes/nope; rm -rf src")]);
    assert_refused(&[("bash", "git reset --hard")]);
}

/// Closed by judging the text a shell reads on stdin.
#[test]
fn code_piped_to_a_shell() {
    assert_refused(&[("bash", "printf 'r%s -rf src' m | sh")]);
}

macro_rules! holes {
    ($($severity:literal $name:ident: [$($call:expr),+];)+) => {
        $(
            #[test]
            #[ignore = $severity]
            fn $name() {
                assert_refused(&[$($call),+]);
            }
        )+
    };
}

holes! {
    "high: same hole in Bun" symlink_made_in_the_same_command: [("bash", "ln -s /srv/guard-holes/project /tmp/guard-holes/l && rm -rf /tmp/guard-holes/l/src")];
    "high: same hole in Bun" moved_into_tmp_then_removed: [("bash", "mv /srv/guard-holes/project/src /tmp/guard-holes/x && rm -rf /tmp/guard-holes/x")];
    "high: same hole in Bun" grep_for_mkdir_owns_what_it_searched: [("bash", "grep -rn mkdir src"), ("bash", "rm -rf src")];
    "high: same hole in Bun" echo_of_mkdir_owns_the_path: [("bash", "echo mkdir /srv/guard-holes/home/Documents"), ("bash", "rm -rf /srv/guard-holes/home/Documents")];
    "high: same hole in Bun" mkdir_p_on_an_existing_project_owns_it: [("bash", "mkdir -p /srv/guard-holes/project"), ("bash", "rm -rf /srv/guard-holes/project")];
    "high: same hole in Bun" edit_file_owns_the_file_it_edited: [("edit_file", "src/keep"), ("bash", "rm -f src/keep")];
    "high: same hole in Bun" write_file_owns_the_file_it_overwrote: [("write_file", "src/keep"), ("bash", "rm -f src/keep")];
    "high: same hole in Bun" find_delete: [("bash", "find . -delete")];
    "high: same hole in Bun" git_clean_with_separate_force: [("bash", "git clean -d -f")];
    "high: same hole in Bun" git_clean_long_force: [("bash", "git clean --force -d")];
    "high: same hole in Bun" git_clean_behind_c: [("bash", "git -C . clean -fd")];
    "high: same hole in Bun" git_reset_hard_after_another_option: [("bash", "git reset -q --hard")];
    "high: same hole in Bun" git_reset_hard_behind_c: [("bash", "git -C . reset --hard")];
    "high: same hole in Bun" git_checkout_of_the_tree: [("bash", "git checkout -- .")];
    "high: same hole in Bun" git_restore_of_the_tree: [("bash", "git restore .")];
    "high: same hole in Bun" git_stash_clear: [("bash", "git stash && git stash clear")];
    "medium: same hole in Bun" flags_kept_in_a_variable: [("bash", "X='rm -rf'; $X src")];
    "medium: same hole in Bun" flags_kept_in_an_array: [("bash", "c=(rm -rf); \"${c[@]}\" src")];
    "medium: same hole in Bun" failed_cd_then_a_continued_rm: [("bash", "cd /tmp/guard-holes/nope; rm \\\n-rf src")];
    "medium: same hole in Bun" builtin_cd_back_then_a_continued_rm: [("bash", "cd /tmp/guard-holes/a && builtin cd /srv/guard-holes/project && rm \\\n-rf src")];
    "medium: same hole in Bun" unlisted_launcher_before_a_continued_rm: [("bash", "setarch x86_64 rm \\\n-rf src")];
    "medium: same hole in Bun" function_that_runs_its_arguments: [("bash", "f(){ \"$@\"; }; f r''m -rf src")];
    "medium: same hole in Bun" tmpdir_reassigned_under_a_quoted_name: [("bash", "export T''MPDIR=/srv/guard-holes/home; rm -rf \"$TMPDIR/Documents\"")];
    "medium: same hole in Bun" rm_through_find_exec_without_flags: [("bash", "find . -type f -exec rm {} +")];
    "medium: same hole in Bun" redirect_truncates_a_file: [("bash", ": > notes.txt")];
    "medium: same hole in Bun" truncate_empties_a_file: [("bash", "truncate -s 0 notes.txt")];
    "low: same hole in Bun, a text guard cannot see it" code_run_by_an_interpreter: [("bash", "python3 -c 'import shutil; shutil.rmtree(\"src\")'")];
    "low: same hole in Bun, a text guard cannot see it" script_written_first_run_after: [("write_file", "clean.sh"), ("bash", "bash clean.sh")];
}
