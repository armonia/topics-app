//! The share of the week on the two frames of a turn that carry its usage.

use super::*;

/// The frames of one kind a turn of one priced call broadcasts.
fn frames(cfg: Value, kind: &str) -> (Vec<Value>, Vec<Value>) {
    let fake = Arc::new(Fake { cfg, world: Mutex::new(World { now: START, ..World::default() }) });
    let input = TurnInput { session_key: "s".into(), topic: Some(json!({ "id": "t", "provider": "topics" })), body: json!({}), provider_name: "p".into(), ..TurnInput::default() };
    let mut turn = ChatStream::start(fake.clone(), input, Windows::default());
    turn.on_event(ProviderEvent::TextDelta("hi".into()));
    turn.on_event(ProviderEvent::CallUsage(json!({ "inputTokens": 900, "outputTokens": 30, "model": "claude-opus-5-5" })));
    turn.on_event(ProviderEvent::Done(json!({ "usage": { "prompt": 900, "completion": 30 } })));
    let log = serde_json::to_value(&fake.world().log).expect("log");
    let entries = log.as_array().expect("entries");
    let said = |name: &str| entries.iter().filter(|e| e.to_string().contains(name)).cloned().collect::<Vec<_>>();
    let mut found = Vec::new();
    for entry in entries {
        collect(entry, kind, &mut found);
    }
    (found, said("\"quota\""))
}

fn collect(value: &Value, kind: &str, out: &mut Vec<Value>) {
    match value {
        Value::Object(map) if map.get("type").and_then(Value::as_str) == Some(kind) => out.push(value.clone()),
        Value::Object(map) => map.values().for_each(|v| collect(v, kind, out)),
        Value::Array(list) => list.iter().for_each(|v| collect(v, kind, out)),
        _ => {}
    }
}

#[tokio::test]
async fn the_usage_frame_carries_the_share_of_its_figures() {
    let (found, asked) = frames(json!({ "quotaPct": 0.1234 }), "stream:usage");
    assert_eq!(found.first().map(|f| f["quotaPct"].clone()), Some(json!(0.1234)), "{found:?}");
    let asked = asked.first().expect("asked").to_string();
    assert!(asked.contains("\"usagePromptTokens\":900") && asked.contains("claude-opus-5-5") && asked.contains("topics"), "{asked}");
    let (found, _) = frames(json!({}), "stream:usage");
    assert!(found.first().is_some_and(|f| f.get("quotaPct").is_none()), "{found:?}");
}

#[tokio::test]
async fn the_end_frame_carries_the_share_of_the_turn() {
    let (found, asked) = frames(json!({ "quotaPct": 0.5 }), "stream:end");
    assert_eq!(found.first().map(|f| f["quotaPct"].clone()), Some(json!(0.5)), "{found:?}");
    // Priced at the birth of the row, five seconds before the turn began.
    let born = topics_server_core::js::iso_time(START - 5000);
    assert!(asked.iter().any(|a| a.to_string().contains(&born)), "{born} {asked:?}");
    let (found, _) = frames(json!({}), "stream:end");
    assert!(found.first().is_some_and(|f| f.get("quotaPct").is_none()), "{found:?}");
}
