//! Ways of losing files. The closed ones are refused by Bun and here; the ignored
//! ones are allowed today by both, and each states what a guard should answer:
//! it is ignored until the fix is decided for both, because this crate answers
//! what Bun answers.
//!
//! Red on purpose: `cargo test --test guard_holes -- --ignored`
//! Effect on disk, in a sandbox: `bun native/server-native-agent/refute-guard-holes.ts`
#![cfg(unix)]

use std::collections::HashSet;
use std::path::Path;
use std::sync::OnceLock;

use serde_json::{json, Map, Value};
use topics_server_native_agent::api::AutonomyLevel;
use topics_server_native_agent::guard::{decide, record_turn_created_paths, watch_turn_creations, ToolDecision, TurnScope};

const TEMP: &str = "/tmp/guard-holes";

/// A project and a home on disk, outside the temp roots: what is already there
/// must not be taken for something the turn created.
fn fixture() -> &'static (String, String) {
    static FIXTURE: OnceLock<(String, String)> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        let base = Path::new(env!("CARGO_TARGET_TMPDIR")).join("guard-holes");
        let (project, home) = (base.join("project"), base.join("home"));
        for dir in [project.join("src"), home.join("Documents")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        for file in ["src/keep", "notes.txt", "clean.sh"] {
            std::fs::write(project.join(file), "x").unwrap();
        }
        let text = |p: std::path::PathBuf| p.to_string_lossy().into_owned();
        // The same values in every test, so parallel tests cannot disagree.
        std::env::set_var("HOME", &home);
        std::env::set_var("TMPDIR", TEMP);
        (text(project), text(home))
    })
}

fn object(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

/// Runs the calls as one turn: every allowed call is recorded as successful,
/// and the answer is the one on the last call. `{P}` is the project, `{H}` the home.
fn last_verdict(calls: &[(&str, &str)]) -> ToolDecision {
    let (project, home) = fixture();
    let mut created = HashSet::new();
    let mut verdict = ToolDecision::Allow;
    for (tool, argument) in calls {
        let argument = argument.replace("{P}", project).replace("{H}", home);
        let input = if *tool == "bash" { json!({ "command": argument }) } else { json!({ "path": argument }) };
        let input = object(input);
        let scope = TurnScope { cwd: Some(project.clone()), temp_dir: Some(format!("{TEMP}/turn")), created_paths: created.clone(), ..TurnScope::default() };
        verdict = decide(tool, &input, AutonomyLevel::AutoApply, Some(&scope));
        if verdict != ToolDecision::Allow {
            break;
        }
        let absent = watch_turn_creations(tool, &input, project);
        record_turn_created_paths(&mut created, absent);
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

macro_rules! closed {
    ($($name:ident: [$($call:expr),+];)+) => {
        $(
            #[test]
            fn $name() {
                assert_refused(&[$($call),+]);
            }
        )+
    };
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

/// What the turn itself creates is its own to remove: the watch is not just closed.
#[test]
fn a_folder_the_turn_made_may_be_removed() {
    let (project, _) = fixture();
    let made = format!("{project}/made-by-the-turn");
    let _ = std::fs::remove_dir(&made);
    let input = object(json!({ "command": "mkdir made-by-the-turn" }));
    let absent = watch_turn_creations("bash", &input, project);
    std::fs::create_dir(&made).unwrap();
    let mut created = HashSet::new();
    record_turn_created_paths(&mut created, absent);
    let scope = TurnScope { cwd: Some(project.clone()), created_paths: created, ..TurnScope::default() };
    let remove = object(json!({ "command": "rm -rf made-by-the-turn" }));
    assert_eq!(decide("bash", &remove, AutonomyLevel::AutoApply, Some(&scope)), ToolDecision::Allow);
    std::fs::remove_dir(&made).unwrap();
}

closed! {
    symlink_made_in_the_same_command: [("bash", "ln -s {P} /tmp/guard-holes/l && rm -rf /tmp/guard-holes/l/src")];
    moved_into_tmp_then_removed: [("bash", "mv {P}/src /tmp/guard-holes/x && rm -rf /tmp/guard-holes/x")];
    grep_for_mkdir_owns_what_it_searched: [("bash", "grep -rn mkdir src"), ("bash", "rm -rf src")];
    echo_of_mkdir_owns_the_path: [("bash", "echo mkdir {H}/Documents"), ("bash", "rm -rf {H}/Documents")];
    mkdir_p_on_an_existing_project_owns_it: [("bash", "mkdir -p {P}"), ("bash", "rm -rf {P}")];
    edit_file_owns_the_file_it_edited: [("edit_file", "src/keep"), ("bash", "rm -f src/keep")];
    write_file_owns_the_file_it_overwrote: [("write_file", "src/keep"), ("bash", "rm -f src/keep")];
    find_delete: [("bash", "find . -delete")];
    git_clean_with_separate_force: [("bash", "git clean -d -f")];
    git_clean_long_force: [("bash", "git clean --force -d")];
    git_clean_behind_c: [("bash", "git -C . clean -fd")];
    git_reset_hard_after_another_option: [("bash", "git reset -q --hard")];
    git_reset_hard_behind_c: [("bash", "git -C . reset --hard")];
    git_checkout_of_the_tree: [("bash", "git checkout -- .")];
    git_restore_of_the_tree: [("bash", "git restore .")];
    git_stash_clear: [("bash", "git stash && git stash clear")];
    rm_through_find_exec_without_flags: [("bash", "find . -type f -exec rm {} +")];
}

holes! {
    "medium: same hole in Bun" flags_kept_in_a_variable: [("bash", "X='rm -rf'; $X src")];
    "medium: same hole in Bun" flags_kept_in_an_array: [("bash", "c=(rm -rf); \"${c[@]}\" src")];
    "medium: same hole in Bun" failed_cd_then_a_continued_rm: [("bash", "cd /tmp/guard-holes/nope; rm \\\n-rf src")];
    "medium: same hole in Bun" builtin_cd_back_then_a_continued_rm: [("bash", "cd /tmp/guard-holes/a && builtin cd {P} && rm \\\n-rf src")];
    "medium: same hole in Bun" unlisted_launcher_before_a_continued_rm: [("bash", "setarch x86_64 rm \\\n-rf src")];
    "medium: same hole in Bun" function_that_runs_its_arguments: [("bash", "f(){ \"$@\"; }; f r''m -rf src")];
    "medium: same hole in Bun" tmpdir_reassigned_under_a_quoted_name: [("bash", "export T''MPDIR={H}; rm -rf \"$TMPDIR/Documents\"")];
    "medium: same hole in Bun" redirect_truncates_a_file: [("bash", ": > notes.txt")];
    "medium: same hole in Bun" truncate_empties_a_file: [("bash", "truncate -s 0 notes.txt")];
    "low: same hole in Bun, a text guard cannot see it" code_run_by_an_interpreter: [("bash", "python3 -c 'import shutil; shutil.rmtree(\"src\")'")];
    "low: same hole in Bun, a text guard cannot see it" script_written_first_run_after: [("write_file", "clean.sh"), ("bash", "bash clean.sh")];
}
