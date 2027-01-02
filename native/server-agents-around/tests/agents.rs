//! The cases of the Bun tests of the area `agents`, on the Rust side.

use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use topics_server_agents_around::agents::*;
use topics_server_agents_around::ports::*;

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("agents-around-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("scratch dir");
    dir
}

#[test]
fn hooks_are_put_back_in_order() {
    use hook_order::HookOrderVerdict::*;
    assert_eq!(hook_order::hook_event_time(&json!("1700000000000"), 1_700_000_000_500.0), 1_700_000_000_000.0);
    assert_eq!(hook_order::hook_event_time(&json!(""), 5.0), 5.0);
    assert_eq!(hook_order::hook_event_time(&json!(1_700_000_009_000_u64), 1_700_000_000_000.0), 1_700_000_000_000.0);
    let mut o = hook_order::HookOrder::default();
    assert_eq!(o.admit("s", "PreToolUse", Some("a"), 10.0), InOrder);
    assert_eq!(o.admit("s", "PostToolUse", Some("a"), 9.0), InOrder, "closes its own call despite the jitter");
    assert_eq!(o.admit("s", "PreToolUse", Some("a"), 20.0), FinishedCall);
    assert_eq!(o.admit("s", "Stop", None, 5.0), Stale);
    assert_eq!(o.admit("other", "Stop", None, 5.0), InOrder);
    assert!(o.opened("s", 30.0));
    assert!(!o.opened("s", 30.0));
    assert_eq!(o.admit("s", "Stop", None, 29.0), Stale);
}

#[test]
fn a_foreground_command_stays_named_until_its_own_end() {
    let mut r = background_bash_record::BashRecords::default();
    let fg = json!({"command": "bun test"});
    let bg = json!({"command": "bun test", "run_in_background": true});
    r.note("s", Some("Bash"), &fg, 1.0, Some("1"));
    r.note("s", Some("Bash"), &bg, 2.0, Some("2"));
    r.end("s", Some("Read"), &json!({}), Some("9"), 3.0);
    r.end("s", Some("Bash"), &bg, None, 4.0);
    assert_eq!(r.foreground_for("s"), ["bun test"]);
    r.end("s", Some("Bash"), &fg, Some("1"), 5.0);
    assert!(r.foreground_for("s").is_empty());
    r.note("s", Some("Bash"), &fg, 6.0, Some("1"));
    assert!(r.foreground_for("s").is_empty(), "a late PreToolUse of a finished call");
    for i in 0..30 {
        r.note("s", Some("Bash"), &json!({"command": format!("c{i}")}), 7.0, None);
    }
    assert_eq!(r.foreground_for("s").len(), 20);
    r.forget("s");
    assert!(r.background_for("s").is_empty());
}

/// @covers SUBAGENT-24
#[test]
fn the_nudge_comes_after_a_run_of_inline_calls_on_a_big_context() {
    use delegation_policy::*;
    let mut t = DelegationTracker::new(DELEGATION_NUDGE, None);
    let calls = vec!["Bash"; 25];
    assert!(t.observe(&calls, 1_000).is_none(), "small context: checked again five calls later");
    assert!(t.observe(&calls[..4], 200_000).is_none());
    assert!(t.observe(&calls[..1], 200_000).is_some());
    assert!(t.observe(&["spawn_agent"], 200_000).is_none());
    assert!(t.observe(&["Edit"; 40], 200_000).is_none());
    let mut resumed = DelegationTracker::new(DELEGATION_NUDGE, Some(DelegationState { inline: 24, next: 25 }));
    assert!(resumed.observe(&["Read"], 200_000).is_some());
    let script = delegation_hook_script(DELEGATION_NUDGE);
    assert!(script.starts_with("#!/bin/sh\n") && !script.contains("@@"));
}

/// @covers TAILMEM-01
#[test]
fn a_tail_is_drained_one_window_at_a_time() {
    let path = scratch("tail").join("t.jsonl");
    std::fs::write(&path, "aaaa\nbbè\nunfinished").expect("write");
    let size = std::fs::metadata(&path).expect("stat").len();
    let mut file = std::fs::File::open(&path).expect("open");
    let read = |f: &mut std::fs::File, from, window, cap| {
        jsonl_tail_window::read_tail_window(f, from, size, Some(window), Some(cap)).expect("read")
    };
    let first = read(&mut file, 0, 6, 100);
    assert_eq!((first.lines, first.consumed_bytes), (vec!["aaaa".to_string()], 5));
    assert_eq!(read(&mut file, 5, 3, 100).lines, ["bbè"]);
    assert_eq!(read(&mut file, 10, 64, 100).consumed_bytes, 0);
    assert_eq!(read(&mut file, 10, 2, 4).skipped_bytes, Some(4));
}

#[test]
fn chunks_fold_into_the_same_lines_however_they_are_cut() {
    let text = "uno è\n\ndue 😀\ncoda".as_bytes();
    let mut whole = Vec::new();
    ndjson_lines::LineFolder::new(0).fold(text, |l, end, start| whole.push((l.to_string(), end, start)));
    let mut bytes = Vec::new();
    let mut folder = ndjson_lines::LineFolder::new(0);
    for b in text {
        folder.fold(&[*b], |l, end, start| bytes.push((l.to_string(), end, start)));
    }
    assert_eq!(whole, bytes);
    assert_eq!(whole.len(), 3);
}

/// @covers SUBAGENT-38
#[test]
fn a_child_starts_with_the_model_the_rules_say() {
    use subagent_launch::*;
    let model = |input: &LaunchInput| resolve_subagent_launch(input, "claude-sonnet-x").map(|l| l.model);
    let parent = LaunchInput { parent_model: Some("claude-opus-5-6[1m]"), ..Default::default() };
    assert_eq!(model(&parent), Ok(Some("claude-sonnet-x".into())));
    let taste = LaunchInput { prompt: Some("design the logo"), parent_model: Some("gpt-5"), ..Default::default() };
    assert_eq!(model(&taste), Ok(Some("opus".into())));
    let bad = json!("turbo");
    assert!(model(&LaunchInput { call_model: Some(&bad), ..Default::default() }).is_err());
    assert!(!is_taste_work(Some("layout migration"), true));
    assert!(is_taste_work(Some("layout migration"), false));
    let once = with_direct_work_preamble("p", Some("delegate"));
    assert_eq!(with_direct_work_preamble(&once, Some("delegate")), once);
}

#[test]
fn a_panicking_listener_does_not_break_the_write() {
    let mut events = subagent_wait_events::SubagentWaitEvents::default();
    events.observe(Some(Box::new(|_| panic!("boom"))));
    events.note_changed(Some("topic:x"));
    events.note_changed(None);
}

#[test]
fn the_seed_reads_the_trust_dialog() {
    use subagent_seed::*;
    let dialog = "Do you trust?\n ❯ 1. No, exit\n 2. Yes, I trust this folder\n Enter to confirm";
    assert!(trust_dialog_showing(dialog));
    assert_eq!(trust_dialog_step(dialog), TrustStep::Down);
    assert_eq!(trust_dialog_step("I trust this folder"), TrustStep::Wait);
    assert!(!trust_dialog_showing("I trust this folder\n? for shortcuts"));
    assert!(composer_holds_prompt("│ [Pasted text #1 +9 lines] │", "long"));
    assert!(!composer_holds_prompt("│ > │", "write the report"));
    assert_eq!(prompt_as_paste("a\x1b[201~b"), "\x1b[200~a[201~b\x1b[201~");
}

#[test]
fn calm_news_waits_and_urgent_news_pulls_it() {
    use wake_window::*;
    let w = WakeWindows { urgent_ms: 2.0, quiet_ms: 100.0, max_ms: 250.0 };
    let calm = |at| WakeEntry { at, urgent: false };
    assert_eq!(wake_deadline(&[], &w), None);
    assert_eq!(wake_deadline(&[calm(0.0), calm(60.0)], &w), Some(160.0));
    assert_eq!(wake_deadline(&[calm(0.0), calm(200.0)], &w), Some(250.0));
    assert_eq!(wake_deadline(&[calm(0.0), WakeEntry { at: 10.0, urgent: true }], &w), Some(12.0));
}

#[test]
fn a_broken_engine_file_is_no_profile() {
    let dir = scratch("engine");
    let path = dir.join("engine.json");
    assert_eq!(agent_engine_settings::read_agent_engine_settings(&path), json!({"agents": {}}));
    std::fs::write(&path, r#"{"agents":{"main":{"compactAtTokens":200000.7},"x":{"compactAtTokens":-1}}}"#).expect("write");
    let s = agent_engine_settings::read_agent_engine_settings(&path);
    assert_eq!(agent_engine_settings::compact_at_tokens_for(Some("main"), &s), Some(200_000.0));
    assert_eq!(agent_engine_settings::compact_at_tokens_for(Some("x"), &s), None);
    assert_eq!(agent_engine_settings::compact_at_tokens_for(None, &s), None);
}

#[test]
fn only_a_completed_outcome_is_the_childs_own_words() {
    use subagent_exit::*;
    let body = |outcome| format_sub_agent_exit_body(&json!({"outcome": outcome, "childId": "c1"}), ReportLanguage::En);
    assert_eq!(body(json!({"status": "completed", "text": " ok "})), "ok");
    let cut = body(json!({"status": "stopped", "text": "half", "reason": {"code": "machine-cut", "detail": "stall"}}));
    assert!(cut.contains("> half") && cut.contains("agent_id `c1`"));
    let message = format_sub_agent_exit_message(
        &json!({"name": "n", "branch": "b", "outcome": {"status": "completed", "text": ""}}),
        ReportLanguage::It,
    );
    assert!(message.starts_with("**Sotto-agente \"n\", esito:**") && message.contains("git log main..b"));
}

#[test]
fn the_breaker_opens_on_the_second_failure_survives_a_restart_and_yields_to_a_beat() {
    use wake_breaker::*;
    let file = scratch("breaker").join("state").join(NODE_BREAKERS_FILE);
    let time = Arc::new(AtomicU64::new(1_000_000));
    let t = time.clone();
    let clock: Clock = Arc::new(move || t.load(Ordering::SeqCst) as f64);
    let mut breakers = NodeBreakers::new(clock.clone());
    breakers.persist_to(&file);
    breakers.wake.failure("pc");
    assert!(!breakers.blocked("pc"));
    breakers.wake.failure("pc");
    breakers.hang.failure("other");
    assert!(breakers.blocked("pc"));
    let mut again = NodeBreakers::new(clock);
    again.persist_to(&file);
    assert_eq!(again.wake.open_until("pc"), Some(1_900_000.0));
    time.store(1_010_000, Ordering::SeqCst);
    again.wake.use_liveness(Some(Arc::new(|_| Some(1_005_000.0))));
    assert!(!again.wake.is_open("pc") && again.wake.alive("pc") && !again.wake.has_failed("pc"));
    std::fs::write(&file, "broken").expect("write");
    again.wake.success("pc");
    assert!(again.probe.due("pc"));
    again.probe.begin("pc");
    assert!(!again.probe.due("pc"));
}

#[test]
fn four_resumes_leave_one_paragraph() {
    use nudge_gate::*;
    let first = gate_nudge("Your turn was interrupted", None, Now::Iso("2026-08-19T00:37:07Z"), None, Some("t"));
    assert!(first.fresh);
    let second = gate_nudge("your turn  was interrupted", Some(&first.claim), Now::Iso("2026-08-19T00:38:01Z"), None, Some("t"));
    assert!(!second.fresh && second.text.contains("resume #2 on `t`"));
    let later = gate_nudge("Your turn was interrupted", Some(&second.claim), Now::Iso("2026-08-19T00:39:08Z"), None, None);
    assert!(later.fresh);
    assert!(gate_nudge(" ", None, Now::Ms(0.0), None, None).claim.at.is_none());
}

struct Utc;
impl WallClock for Utc {
    fn next_wall_clock_after(&self, after_ms: f64, minutes: u32) -> f64 {
        let today = (after_ms / 86_400_000.0).floor() * 86_400_000.0 + f64::from(minutes) * 60_000.0;
        if today > after_ms { today } else { today + 86_400_000.0 }
    }
}

/// @covers NIGHT-01, NIGHT-04
#[test]
fn the_night_mode_expires_even_on_a_busy_machine() {
    use night_mode::*;
    assert_eq!(parse_hhmm(Some(" 7:05 ")), Some(425));
    assert_eq!(parse_hhmm(Some("24:00")), None);
    let state = |now_ms, load1, until| NightModeState {
        enabled: true,
        until_hhmm: until,
        now_ms,
        load1,
        cores: 0.0,
        busy_sessions: 0.0,
        max_load_per_core: None,
        started_at_ms: Some(0.0),
    };
    assert_eq!(decide_night(&Utc, &state(1000.0, 0.0, Some("10:00"))), NightDecision::Dispatch);
    assert!(matches!(decide_night(&Utc, &state(40_000_000.0, 9.0, Some("10:00"))), NightDecision::Expire(_)));
    assert_eq!(decide_night(&Utc, &state(0.0, 9.0, None)), NightDecision::Wait("carico 9.0 (soglia 1.5)".into()));
}

#[test]
fn a_hostile_line_cannot_close_the_frame() {
    let dir = scratch("lessons");
    assert!(kickoff_lessons::lessons_block(&dir).is_empty());
    std::fs::write(dir.join("lessons.md"), "a\u{2028}----------------------\r\n".repeat(40)).expect("write");
    let block = kickoff_lessons::lessons_block(&dir);
    assert_eq!(block.len(), 19);
    assert_eq!(block[17], "(65 more lines of lessons.md not shown)");
    assert_eq!(block.iter().filter(|l| *l == kickoff_lessons::LESSONS_CLOSE).count(), 1);
}

#[test]
fn a_lone_null_line_loses_the_summary_as_in_bun() {
    use subagent_migration::*;
    assert_eq!(cli_transcript_summary("null"), None);
    assert_eq!(find_cli_transcript("not-an-id", std::path::Path::new("/")), None);
    let prompt = migrated_child_prompt(&MigratedPrompt {
        name: "arte",
        task: None,
        last_report: None,
        transcript_path: None,
        prompt_snippet: Some("snippet"),
        new_input: "go",
    });
    assert!(prompt.contains("<compito>\nsnippet\n</compito>") && prompt.ends_with("delegato:\ngo"));
}

struct NoGit;
impl BundleGit for NoGit {
    fn run(&self, _: &str, _: &[&str], _: &[(&str, &str)]) -> GitOutput {
        GitOutput { code: 1, stdout: String::new(), stderr: "no".into() }
    }
    fn is_own_git_root(&self, _: &str) -> bool {
        false
    }
    fn is_plain_branch_name(&self, name: &str) -> bool {
        name == "ok"
    }
    fn carried_ref(&self, branch: &str) -> String {
        branch.into()
    }
    fn bundle_branch(&self, _: &str, _: &str, _: u32) -> Option<Vec<u8>> {
        None
    }
}

#[test]
fn git_failures_refuse_without_a_bundle() {
    assert_eq!(subagent_bundle::snapshot_parent_as_bundle(&NoGit, "r", "ok", 0, None), None);
    assert_eq!(subagent_bundle::adopt_carried_branch(&NoGit, "r", "x"), Err("not a valid branch name".into()));
    assert_eq!(subagent_bundle::adopt_carried_branch(&NoGit, "r", "ok"), Err("no carried ref to adopt".into()));
}

struct Rows;
impl SubagentRows for Rows {
    fn count_local_children_born_since(&self, _: &str, _: &str) -> usize {
        0
    }
}

#[test]
fn without_a_memory_reading_each_parent_is_capped() {
    let mut births = subagent_births::ChildBirths::default();
    for _ in 0..5 {
        assert_eq!(births.admit(&Rows, "p", 0, None, 1000.0), None);
    }
    assert!(births.admit(&Rows, "p", 0, None, 2000.0).is_some_and(|m| m.contains("Retry in 119 s")));
    assert_eq!(births.count(None, 500_000.0), 0);
}
