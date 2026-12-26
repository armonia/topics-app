//! The fixed layer of «Approva per me» and the guard's reading of text on stdin.
//! Compared case by case with the Bun rules when they were ported.

use serde_json::json;
use topics_server_native_agent::api::AutonomyLevel;
use topics_server_native_agent::guard::review::{self, Chat, NewShellIn, ReviewRequest, Source, Verdict};
use topics_server_native_agent::guard::{decide, ToolDecision, TurnScope};

/// The guard reads POSIX paths only, so on Windows it lets no command through.
/// The tests run there too: every "allowed" below is then expected refused.
const POSIX: bool = cfg!(unix);

fn refused(command: &str, scope: Option<&TurnScope>) -> bool {
    decide("bash", json!({ "command": command }).as_object().unwrap(), AutonomyLevel::AutoApply, scope) != ToolDecision::Allow
}

#[test]
fn text_a_shell_reads_from_stdin_is_judged_as_commands() {
    for command in [
        "sh <<'EOF'\nrm -rf /etc\nEOF",
        "bash -s -- a <<EOF\nrm -rf /etc\nEOF",
        "sh <<< 'rm -rf /etc'",
        "echo 'rm -rf /etc' | sh",
        "printf '%s\\n' 'rm -rf /etc' | cat | bash",
        "{ echo 'rm -rf /etc'; } | sh",
        "ssh host <<EOF\nrm -rf /etc\nEOF",
        "source /dev/stdin <<< 'rm -rf /etc'",
        "cat <<EOF > out\n$(rm -rf /etc)\nEOF",
        "case x in $(rm -rf /etc)) ;; esac",
        "f() { sh; } <<EOF\nrm -rf /etc\nEOF",
    ] {
        assert!(refused(command, None), "{command}");
    }
    for command in ["cat <<'EOF' | sh\nls\nEOF", "echo ls | sh", "[ -f x ] && ls"] {
        assert_eq!(refused(command, None), !POSIX, "{command}");
    }
}

#[test]
fn a_push_that_rewrites_the_remote_is_refused_unless_a_reviewer_judges_the_lease() {
    for command in ["git push origin +main", "git push --mirror", "git push origin :topics/x", "git -C /repo push -fv", "sh -c 'git push --delete origin x'"] {
        assert!(refused(command, None), "{command}");
    }
    assert_eq!(refused("git push origin main", None), !POSIX);
    let reviewed = TurnScope { leased_push_is_reviewed: true, ..TurnScope::default() };
    assert!(refused("git push --force-with-lease origin topics/a", None));
    assert_eq!(refused("git push --force-with-lease origin topics/a", Some(&reviewed)), !POSIX);
}

fn bash(command: &str, cwd: Option<&str>) -> ReviewRequest {
    ReviewRequest { tool_name: "Bash".into(), input: json!({ "command": command }), cwd: cwd.map(str::to_string), ..ReviewRequest::default() }
}

#[tokio::test]
async fn nothing_the_model_says_overrules_a_fixed_rule_and_no_answer_is_never_an_allow() {
    let folder = std::env::temp_dir().join(format!("guard-review-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join(".env"), "k").unwrap();
    std::fs::write(folder.join("a.ts"), "x").unwrap();
    let cwd = folder.to_str().unwrap();
    let allow = |_: String| async { Ok::<_, String>("ALLOW\nfine".to_string()) };
    let fail = |_: String| async { Err::<String, _>("down".to_string()) };

    let denied = review::review_permission(&bash("rm -rf /etc", Some(cwd)), allow).await;
    assert_eq!((denied.verdict, denied.source), (Verdict::Deny, Source::Fixed));
    let unanswered = review::review_permission(&bash("bun test", Some(cwd)), fail).await;
    let expected = if POSIX { (Verdict::Flag, Source::Fallback) } else { (Verdict::Deny, Source::Fixed) };
    assert_eq!((unanswered.verdict, unanswered.source), expected);
    // A listed read of an own file passes without the model; a secret never does.
    let read = review::fixed_verdict(&bash(&format!("cd {cwd} && cat a.ts"), Some(cwd))).unwrap();
    assert_eq!(read.verdict, if POSIX { Verdict::Allow } else { Verdict::Deny });
    let secret = review::fixed_verdict(&bash(&format!("cd {cwd} && cat .env"), Some(cwd)));
    assert!(if POSIX { secret.is_none() } else { secret.is_some_and(|r| r.verdict == Verdict::Deny) });
    // A `run_command` started elsewhere is not a read of the agent's folder.
    let elsewhere = ReviewRequest { new_shell_in: Some(NewShellIn::Elsewhere), ..bash("cat a.ts", Some(cwd)) };
    let elsewhere = review::fixed_verdict(&elsewhere);
    assert!(if POSIX { elsewhere.is_none() } else { elsewhere.is_some_and(|r| r.verdict == Verdict::Deny) });
    // A free chat keeps only what holds at every level.
    let free = Chat { free: true, reviewed: false };
    assert_eq!(review::fixed_refusal(&bash("rm -rf /etc", None), free).is_none(), POSIX);
    assert!(review::fixed_refusal(&bash("pkill -f foo -P 1", None), free).is_some());
    let _ = std::fs::remove_dir_all(&folder);
}
