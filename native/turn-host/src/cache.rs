//! Prompt-cache breakpoints: port of `applyPromptCache` (`prompt-cache.ts`)
//! and `stripMessageCacheMarks` (`agent-loop.ts`). A turn of a conversation
//! carries three marks, all `{"type":"ephemeral","ttl":"1h"}`: the last loaded
//! tool, the last system block, the last message. A history with images carries a
//! fourth, before the oldest one (`mark_before`): the API refuses a fifth. A spec with
//! `cacheMode: "oneShot"` is sent once and never continued: tools and system
//! only, for five minutes, since an hour costs twice and nobody reads it back.
//!
//! The marks are set IN PLACE, as the server's loop (`agent-loop.ts`) does: on the spec's tool
//! entries (the tools the deferral of MCP schemas makes for a round carry
//! theirs only in the body, `deferral.rs`) and on the turn's history. So `end` (history, `warm.tools`) carries
//! them as the server's loop does, and the next round's overhead estimate counts
//! the tool mark the previous round left, as `overheadCharsFor` does there.

use serde_json::{json, Value};

pub fn mark() -> Value {
    json!({"type":"ephemeral","ttl":"1h"})
}

/// Whether the turn is sent once and never continued.
pub fn one_shot(spec: &Value) -> bool {
    spec["cacheMode"] == "oneShot"
}

/// The mark of this turn's tools and system.
pub fn mark_for(spec: &Value) -> Value {
    if one_shot(spec) {
        json!({"type":"ephemeral","ttl":"5m"})
    } else {
        mark()
    }
}

/// `delete b.cache_control`: the other keys keep their order.
fn strip(block: &mut Value) {
    if let Some(o) = block.as_object_mut() {
        o.shift_remove("cache_control");
    }
}

/// `markLastTool` reads a tool as loaded when it is an object not deferred
/// (the API refuses a mark on a deferred tool with a 400).
fn loaded(t: &Value) -> bool {
    t.is_object() && t["defer_loading"] != true
}

/// `markLastTool` on the request's own list: every older mark off, then the
/// last loaded tool marked.
pub fn mark_list(tools: &mut [Value], mark: Value) {
    tools.iter_mut().for_each(strip);
    if let Some(t) = tools.iter_mut().filter(|t| loaded(t)).last() {
        t["cache_control"] = mark;
    }
}

/// The same marks kept on the spec's tools, as the server's loop leaves them on its
/// shared tool objects: the spec tools this round offers lose their mark, and
/// the last loaded one gets it back when it is a spec tool and not one the
/// deferral made for the round (`tool_search`, a deferred copy, a stub).
pub fn mark_tools(spec: &mut Value, history: &[Value]) {
    let slots = crate::deferral::slots(spec, history);
    let last = slots.iter().rposition(|s| loaded(crate::deferral::value(spec, s)));
    for (n, s) in slots.iter().enumerate() {
        if let Some(t) = crate::deferral::spec_tool_mut(spec, s) {
            strip(t);
            if Some(n) == last {
                t["cache_control"] = mark();
            }
        }
    }
}

/// `markSystem`: the last block of the system array.
pub fn mark_system(system: &mut [Value], mark: Value) {
    if let Some(b) = system.last_mut().filter(|b| b.is_object()) {
        b["cache_control"] = mark;
    }
}

/// `stripMessageCacheMarks` then `markLastMessage`: the history keeps one mark,
/// on the last block of its last message. A string content becomes one text
/// block, the only shape that can carry the mark.
pub fn mark_history(history: &mut [Value]) {
    for m in history.iter_mut() {
        if let Some(blocks) = m.get_mut("content").and_then(Value::as_array_mut) {
            blocks.iter_mut().for_each(strip);
        }
    }
    let Some(last) = history.last_mut() else { return };
    if let Some(text) = last["content"].as_str().filter(|s| !s.is_empty()).map(str::to_string) {
        last["content"] = json!([{"type":"text","text":text,"cache_control":mark()}]);
    } else if let Some(b) = last["content"].as_array_mut().and_then(|c| c.last_mut()).filter(|b| b.is_object()) {
        b["cache_control"] = mark();
    }
}

/// The mark a prune of old images reads back from. The API looks for a cached
/// prefix only 20 blocks behind a mark, and a prune edits the history much
/// further back than that: with the last message alone marked, the whole
/// conversation is written again. `image_at` is the message of the oldest live
/// image, taken BEFORE the prune. The mark goes on the last user message ahead
/// of it, where an earlier round already ended and wrote its entry; never on an
/// assistant one, whose thinking blocks the API refuses to mark.
/// Call it after `mark_history`, which takes every older mark off.
pub fn mark_before(history: &mut [Value], image_at: Option<usize>) {
    let ahead = image_at.and_then(|at| history.get_mut(..at)).unwrap_or_default();
    let blocks = ahead.iter_mut().rev().filter(|m| m["role"] == "user").find_map(|m| m["content"].as_array_mut());
    if let Some(b) = blocks.and_then(|c| c.last_mut()).filter(|b| b.is_object() && b["text"] != "") {
        b["cache_control"] = mark();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_mark_before_an_image_skips_the_assistant_and_never_adds_a_fifth() {
        let mut h = vec![
            json!({"role":"user","content":[{"type":"text","text":"go"}]}),
            json!({"role":"assistant","content":[{"type":"thinking","thinking":"x","signature":"s"}]}),
            json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":[]}]}),
        ];
        for _ in 0..3 {
            mark_history(&mut h);
            mark_before(&mut h, Some(2));
            assert_eq!(json!(h).to_string().matches("cache_control").count(), 2, "with tools and system, four");
        }
        assert_eq!(h[0]["content"][0]["cache_control"], mark());
        assert!(h[1]["content"][0].get("cache_control").is_none());
        for none in [None, Some(0), Some(99)] {
            mark_history(&mut h);
            mark_before(&mut h, none);
            assert_eq!(json!(h).to_string().matches("cache_control").count(), 1, "{none:?}");
        }
    }

    #[test]
    fn the_last_loaded_offered_tool_carries_the_only_tool_mark() {
        let mut spec = json!({
            "tools":[{"name":"a","cache_control":mark()},{"name":"b"}],
            "mcpTools":[{"name":"mcp__x__c"},{"name":"mcp__x__d","defer_loading":true}],
        });
        // Both MCP tools called and never referenced: sent loaded, nothing deferred.
        let history = [json!({"role":"assistant","content":[{"type":"tool_use","name":"mcp__x__c"},{"type":"tool_use","name":"mcp__x__d"}]})];
        mark_tools(&mut spec, &history);
        assert!(spec["tools"][0].get("cache_control").is_none());
        assert_eq!(spec["mcpTools"][0]["cache_control"], mark());
        assert!(spec["mcpTools"][1].get("cache_control").is_none());
        // The mark is the last key, as a JavaScript assignment puts it.
        assert_eq!(spec["mcpTools"][0].as_object().unwrap().keys().last().unwrap(), "cache_control");
    }

    #[test]
    fn no_tools_no_mark_and_no_list_invented() {
        let mut spec = json!({"tools":[]});
        mark_tools(&mut spec, &[]);
        assert_eq!(spec, json!({"tools":[]}));
    }

    #[test]
    fn with_deferred_schemas_tool_search_carries_the_mark_and_the_spec_keeps_none() {
        let mut spec = json!({"tools":[{"name":"a","cache_control":mark()}],"mcpTools":[{"name":"mcp__x__c"}]});
        mark_tools(&mut spec, &[]);
        assert!(spec["tools"][0].get("cache_control").is_none());
        let mut tools = crate::deferral::offer(&spec, &[]);
        mark_list(&mut tools, mark());
        let marked: Vec<&str> = tools.iter().filter(|t| t.get("cache_control").is_some()).map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(marked, ["tool_search"]);
    }

    #[test]
    fn a_string_message_becomes_one_marked_block_and_older_marks_go() {
        let mut h = vec![
            json!({"role":"user","content":[{"type":"text","text":"old","cache_control":mark()}]}),
            json!({"role":"assistant","content":[{"type":"text","text":"ok"}]}),
            json!({"role":"user","content":"again"}),
        ];
        mark_history(&mut h);
        assert_eq!(h[0]["content"][0], json!({"type":"text","text":"old"}));
        assert_eq!(h[2]["content"], json!([{"type":"text","text":"again","cache_control":mark()}]));
    }

    #[test]
    fn an_empty_last_message_is_left_alone() {
        let mut h = vec![json!({"role":"user","content":""})];
        mark_history(&mut h);
        assert_eq!(h[0]["content"], "");
        let mut h = vec![json!({"role":"user","content":[]})];
        mark_history(&mut h);
        assert_eq!(h[0]["content"], json!([]));
    }
}
