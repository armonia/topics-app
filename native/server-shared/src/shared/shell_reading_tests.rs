//! The cases of `shared/shell-reading.test.ts`, on the same commands.

use serde_json::{json, Value};

use super::read_shell;
use crate::shared::lean_tool_call::lean_tool_call_for_history;

fn reading(command: &str) -> Value {
    serde_json::to_value(read_shell(command)).expect("a reading is data")
}

fn key_of(command: &str) -> String {
    let r = reading(command);
    ["key", "what", "where"].iter().filter_map(|k| r[*k].as_str()).collect::<Vec<_>>().join(" | ")
}

#[test]
fn the_act_that_counts() {
    let cases = [
        (r#"cd /w/app && rg -n "HeatRow" client/src | head -20"#, "searchIn | HeatRow | client/src"),
        (r#"cat docs/plan.md | grep -n "phase two""#, "searchIn | phase two | plan.md"),
        (r"grep -rn 'one\|two\|three' server/lib", "searchIn | one, two… | server/lib"),
        ("sed -n 1,80p client/src/components/Chat/GoalBar.tsx", "read | GoalBar.tsx"),
        ("sed -i '' 's/a/b/' GoalBar.tsx", "edit | GoalBar.tsx"),
        (r#"git add -A && git commit -q -m "Column: one row height""#, "commit | Column: one row height"),
        ("git push -u origin HEAD:topics/column 2>&1 | tail -2", "push | topics/column"),
        ("gh pr view 5902 --repo o/r --json state", "prView | 5902"),
        ("gh api repos/o/r/actions/jobs/12/logs | grep -n Error | head", "ciLog"),
        ("npx playwright test tests/e2e/column.spec.ts --project=chromium", "test | column.spec.ts"),
        ("bun test shared/a.test.ts shared/b.test.ts", "testMore | a.test.ts"),
        ("cd client && node node_modules/typescript/bin/tsc -b", "run | tsc"),
        ("bun run typecheck", "types"),
        ("npm ci --no-audit", "installSome"),
        (r#"sqlite3 -readonly data/app.db "select count(*) from messages""#, "dbRead | messages"),
        ("curl -s http://localhost:3000/api/health", "requestLocal | 3000"),
        ("ps aux | grep node | head", "processes"),
        ("sleep 30", "wait"),
    ];
    for (command, expected) in cases {
        assert_eq!(key_of(command), expected, "{command}");
    }
}

#[test]
fn loops_wrappers_heredocs_and_variables_are_read_through() {
    assert_eq!(key_of(r#"for i in $(seq 1 20); do s=$(gh run view 1 --json status); [ "$s" = done ] && break; sleep 10; done"#), "waitFor");
    assert_eq!(key_of("remote --gpu -- bun test shared/a.test.ts"), "test | a.test.ts");
    assert_eq!(reading("ssh -o BatchMode=yes me@build-1 'journalctl -u app -n 50'"), json!({ "key": "logs", "host": "build-1" }));
    assert_eq!(key_of("python3 - <<'EOF'\np='client/Home.tsx'\ns=open(p).read()\nopen(p,'w').write(s)\nEOF"), "edit | Home.tsx");
    assert_eq!(key_of("cat > run.sh <<'E'\nrm -rf /tmp/x\nE"), "write | run.sh");
    assert_eq!(key_of("F=server/lib/tasks.ts; wc -l $F; sed -n 1,20p $F"), "read | tasks.ts");
}

#[test]
fn two_acts_are_both_said_and_the_same_file_twice_is_one_sentence() {
    let pushed = reading("bun run build && git push origin main");
    assert_eq!((&pushed["key"], &pushed["what"], &pushed["then"]["key"]), (&json!("push"), &json!("main"), &json!("build")));
    assert_eq!(reading("/tmp/poll.sh 200; gh pr view 5902"), json!({ "key": "prView", "what": "5902", "then": { "key": "run", "what": "poll.sh" } }));
    assert_eq!(
        reading(r#"git add a && git commit -m "Column: one height" && git push origin topics/column"#),
        json!({ "key": "commit", "what": "Column: one height", "then": { "key": "push", "what": "topics/column" } })
    );
    assert_eq!(reading(r#"git add a && git commit -m "Column: one height""#), json!({ "key": "commit", "what": "Column: one height" }));
    let queried = reading(r#"sqlite3 a.db "select 1 from tasks"; gh pr view 5902"#);
    assert_eq!((&queried["key"], &queried["then"]), (&json!("prView"), &json!({ "key": "dbRead", "what": "tasks" })));
    assert!(reading("gh pr checks 5902; gh pr view 5902").get("then").is_none());
    assert!(reading("git checkout -- a.json; grep -n 'x y' a.json").get("then").is_none());
    assert_eq!(key_of("cat > a.py <<'E'\nprint(1)\nE\npython3 a.py"), "writeRun | a.py");
}

#[test]
fn nothing_to_read_or_nonsense_never_panics() {
    for command in ["", "cd /x", "echo \"a", "$(", "|||", "<<EOF", "`", ">", "x='", "&&&;;", "\\", "\u{1}", "2>", "😀 'é"] {
        read_shell(command);
    }
    assert_eq!(read_shell("cd /x && echo done"), None);
    // Programs that hand the command over do not eat the stack.
    read_shell(&"xargs ".repeat(3_000));
    read_shell(&"xcrun ".repeat(3_000));
    read_shell(&"bun x ".repeat(3_000));
}

#[test]
fn a_command_cut_for_the_history_wire_travels_with_what_the_whole_of_it_does() {
    let command = format!("cd /w/app; {}git push origin topics/column", "echo step; ".repeat(80));
    let call = json!({ "name": "bash", "args": { "command": command }, "detail": { "type": "shell", "command": command } });
    assert_eq!(lean_tool_call_for_history(&call)["reading"], json!({ "key": "push", "what": "topics/column" }));
    let short = json!({ "name": "bash", "args": {}, "detail": { "type": "shell", "command": "ls" } });
    assert!(lean_tool_call_for_history(&short).get("reading").is_none());
}
