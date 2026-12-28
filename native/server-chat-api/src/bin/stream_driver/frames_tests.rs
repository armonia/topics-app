//! The frames a turn sends to the screens, one provider event at a time.

use super::*;

fn start(cfg: Value) -> (Arc<Fake>, ChatStream) {
    let fake = Arc::new(Fake { cfg, world: Mutex::new(World { now: START, ..World::default() }) });
    let input = TurnInput {
        session_key: "s".into(),
        topic: Some(json!({ "id": "t" })),
        body: json!({}),
        provider_name: "p".into(),
        has_browser_service: true,
        ..TurnInput::default()
    };
    let turn = ChatStream::start(fake.clone(), input, Windows::default());
    (fake, turn)
}

/// Every frame of this type broadcast so far, to all or to the chat.
fn sent(fake: &Fake, kind: &str) -> Vec<Value> {
    fn find(value: &Value, kind: &str, out: &mut Vec<Value>) {
        match value {
            Value::Object(map) if map.get("type").and_then(Value::as_str) == Some(kind) => out.push(value.clone()),
            Value::Object(map) => map.values().for_each(|v| find(v, kind, out)),
            Value::Array(list) => list.iter().for_each(|v| find(v, kind, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    for entry in &fake.world().log {
        if entry["c"] == "all" || entry["c"] == "topic" {
            find(&entry["a"], kind, &mut out);
        }
    }
    out
}

#[test]
fn thinking_tools_compaction_context_and_commands_reach_the_screens() {
    let (fake, mut turn) = start(json!({ "goal": true, "toolPhases": false }));
    turn.on_event(ProviderEvent::ThinkingStart);
    turn.on_event(ProviderEvent::ThinkingEnd);
    assert_eq!(sent(&fake, "stream:thinking_end").len(), 1);
    turn.on_event(ProviderEvent::ToolStart { id: "a".into(), name: "Task".into(), args: None });
    turn.on_event(ProviderEvent::SubAgentUpdate { parent_id: "a".into(), snapshot: json!({ "actions": [], "finished": false }) });
    assert_eq!(sent(&fake, "stream:tool_detail")[0]["toolCallId"], "a");
    turn.on_event(ProviderEvent::ToolUsage { id: "a".into(), usage: json!({ "inputTokens": 5, "outputTokens": 7 }) });
    assert_eq!(sent(&fake, "stream:tool_usage")[0]["tokens"], 12.0);
    turn.on_event(ProviderEvent::Compaction(json!({ "trigger": "auto", "preTokens": 900 })));
    assert_eq!(sent(&fake, "stream:compaction")[0]["markerId"], "mark-1");
    turn.on_event(ProviderEvent::ContextSize { tokens: 100.0, model: None, window: Some(1000.0) });
    assert_eq!(sent(&fake, "stream:context")[0]["usage"]["used"], 100.0);
    turn.on_event(ProviderEvent::CommandAnswer(json!({ "command": "/cost", "text": "0" })));
    assert_eq!(sent(&fake, "stream:command-answer")[0]["command"], "/cost");
    turn.on_event(ProviderEvent::Plan(json!([{ "content": "one" }])));
    assert_eq!(sent(&fake, "goal:updated")[0]["topicId"], "t");
}

#[test]
fn a_browser_tool_that_moved_the_page_opens_the_pane() {
    let (fake, mut turn) = start(json!({}));
    turn.on_browser_tool_done("b", "browser_open", &json!({}), Ok(json!({ "url": "http://x.test/" })));
    let frames = sent(&fake, "browser:navigate");
    assert_eq!((frames[0]["topicId"].as_str(), frames[0]["url"].as_str()), (Some("t"), Some("http://x.test/")));
    // A failed call moved nothing.
    turn.on_browser_tool_done("c", "browser_open", &json!({ "url": "http://y.test/" }), Err("no".into()));
    assert_eq!(sent(&fake, "browser:navigate").len(), 1);
}

#[test]
fn a_retry_and_a_slow_turn_are_said_and_then_taken_back() {
    let (fake, mut turn) = start(json!({ "alive": false }));
    turn.on_event(ProviderEvent::Retry(json!({ "attempt": 1, "maxAttempts": 3, "delayMs": 10, "reason": "x" })));
    assert_eq!(sent(&fake, "stream:retry")[0]["attempt"], 1);
    assert_eq!(sent(&fake, "stream:resumed").len(), 0);
    turn.on_event(ProviderEvent::TextDelta("back".into()));
    assert_eq!(sent(&fake, "stream:resumed").len(), 1);
    // Silence past the soft window: said, and withdrawn by the next event.
    let at = turn.next_deadline().expect("soft timer");
    fake.world().now = at;
    turn.advance(at);
    assert_eq!(sent(&fake, "stream:slow").len(), 1);
    turn.on_event(ProviderEvent::TextDelta("more".into()));
    assert_eq!(sent(&fake, "stream:resumed").len(), 2);
}
