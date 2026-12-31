//! An answer the agent sent with a command reaches the judge whole, or cut only to fit the room.

use super::*;

/// What the judge is shown when these commands ran after the person's message.
fn delivered_with(commands: &[String]) -> String {
    let db = world();
    let blocks: Vec<Value> = commands.iter().map(|c| serde_json::json!({"kind": "tool", "toolCall": {"name": "Bash", "args": {"command": c}}})).collect();
    say(&db, "a2", "assistant", "", Some(&serde_json::to_string(&blocks).expect("json")));
    chat_request_sources(&db, "s").expect("read").remove(0).sources.delivered
}

#[test]
fn an_answer_sent_by_a_command_is_read_whole() {
    let command = format!("send --text '{} THE-PRICES {}'", "a".repeat(2_500), "b".repeat(2_500));
    let delivered = delivered_with(&[command.clone()]);
    assert!(delivered.contains(&format!("> Bash {command}\n")));
    assert!(!delivered.contains("[...cut]"));
}

#[test]
fn many_long_commands_share_the_room_and_each_says_where_it_was_cut() {
    let commands: Vec<String> = (0..10).map(|i| format!("send {i} {} end {i}", "z".repeat(9_000))).collect();
    let delivered = delivered_with(&commands);
    assert!(delivered.len() <= 32_000);
    let lines: Vec<&str> = delivered.lines().filter(|l| l.starts_with("> Bash send")).collect();
    assert_eq!(lines.len(), 10);
    for (i, line) in lines.iter().enumerate() {
        assert!(line.len() >= 3_000, "{i}: {}", line.len());
        assert!(line.starts_with(&format!("> Bash send {i} ")) && line.ends_with(&format!(" end {i}")));
        assert_eq!(line.matches(LINE_CUT).count(), 1);
    }
}

#[test]
fn the_judge_is_told_that_a_cut_proves_nothing_missing() {
    let (_, _, shown) = run(&mut ChatRequestAudit::default(), &world(), ok());
    assert!(shown.contains("in an answer or inside a tool call: what stood there is unknown"));
}
