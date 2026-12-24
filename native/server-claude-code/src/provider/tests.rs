//! Cases of Bun's tests that need no Bun; the rest is `parity-provider.test.ts`.

use serde_json::json;

use super::models::{cli_catalog, family_of, newest_of_family, scan_cli, FALLBACK_MODELS};
use super::row_turn::{fold_row_turns, row_turn, wake_mark};
use super::usage_limit::parse_claude_usage_limit;

#[test]
fn the_scan_rejects_the_near_misses_and_reads_glued_ids() {
    let file = std::env::temp_dir().join(format!("claude-scan-{}", std::process::id()));
    let blob = "\0claude-haiku-5-5claude-sonnet-5-5anthropic.\0claude-opus-4-20250514\0skills/claude-fable-5.md\0x-claude-opus-9\0";
    std::fs::write(&file, blob).unwrap();
    let scan = scan_cli(&file);
    let _ = std::fs::remove_file(&file);
    assert_eq!(scan.ids, ["claude-haiku-5-5", "claude-sonnet-5-5"]);
    // A live id joins the catalog only if the bytes contain it.
    assert_eq!(cli_catalog(&scan, &["claude-opus-9", "claude-opus-7"]), ["claude-opus-9", "claude-sonnet-5-5", "claude-haiku-5-5"]);
}

#[test]
fn the_newest_of_a_family_and_its_long_window() {
    assert_eq!(newest_of_family("opus", &FALLBACK_MODELS, true).as_deref(), Some("claude-opus-5[1m]"));
    assert_eq!(newest_of_family("haiku", &FALLBACK_MODELS, true).as_deref(), Some("claude-haiku-5-5"));
    assert_eq!(family_of("gpt-4o"), None);
}

#[test]
fn a_rows_turn_ends_on_its_own_result_and_a_wake_is_found_late() {
    let result = json!({ "type": "result", "subtype": "success", "num_turns": 1, "result": "x" });
    let mut turns = None;
    fold_row_turns(&mut turns, &json!({ "type": "topics_delivered", "mark": "R" }), 10.0);
    fold_row_turns(&mut turns, &result, 20.0);
    fold_row_turns(&mut turns, &result, 30.0);
    fold_row_turns(&mut turns, &json!({ "type": "topics_delivered", "mark": wake_mark("W", 20) }), 40.0);
    assert_eq!(row_turn(turns.as_ref(), Some("R")).and_then(|t| t.end), Some(20.0));
    assert_eq!(row_turn(turns.as_ref(), Some("W")).and_then(|t| t.end), Some(30.0));
}

#[test]
fn a_reset_hour_that_passed_is_tomorrow_and_other_errors_hold_nothing() {
    // 2026-11-25T10:00:00Z
    let now = 1_795_600_800_000;
    let held = parse_claude_usage_limit("You've hit your limit · resets 9am (UTC)", now).map(|h| h.until_ms);
    assert_eq!(held, Some(now + 23 * 3_600_000));
    assert_eq!(parse_claude_usage_limit("API Error: 400 bad request", now), None);
}
