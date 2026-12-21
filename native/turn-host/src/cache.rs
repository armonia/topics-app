//! Prompt-cache breakpoints: port of `applyPromptCache` (`prompt-cache.ts`)
//! and `stripMessageCacheMarks` (`agent-loop.ts`) in conversation mode, the
//! only mode a host turn runs in (the spec carries no `cacheMode`; one-shot
//! calls never leave the server). Three marks, all `{"type":"ephemeral","ttl":"1h"}`:
//! the last loaded tool, the last system block, the last message.
//!
//! The marks are set IN PLACE, as the Bun host does: on the spec's tool
//! entries and on the turn's history. So `end` (history, `warm.tools`) carries
//! them as the Bun host's does, and the next round's overhead estimate counts
//! the tool mark the previous round left, as `overheadCharsFor` does there.

use serde_json::{json, Value};

/// The tool lists of a spec, in the order the request sends them.
const TOOL_LISTS: [&str; 2] = ["tools", "mcpTools"];

pub fn mark() -> Value {
    json!({"type":"ephemeral","ttl":"1h"})
}

/// `delete b.cache_control`: the other keys keep their order.
fn strip(block: &mut Value) {
    if let Some(o) = block.as_object_mut() {
        o.shift_remove("cache_control");
    }
}

/// `markLastTool`: takes every older mark off the spec's tools, then marks the
/// last one the request offers that is not deferred (the API refuses a mark on a
/// deferred tool with a 400).
pub fn mark_tools(spec: &mut Value) {
    let mut last = None;
    for (k, key) in TOOL_LISTS.iter().enumerate() {
        for (i, t) in spec[key].as_array().into_iter().flatten().enumerate() {
            // The filter of `mcp::offered_tools`: a tool the profile hides is not sent.
            let offered = t["name"].as_str().is_none_or(|n| crate::mcp::tool_allowed(spec, n));
            if offered && t.is_object() && t["defer_loading"] != true {
                last = Some((k, i));
            }
        }
    }
    for key in TOOL_LISTS {
        if let Some(list) = spec.get_mut(key).and_then(Value::as_array_mut) {
            list.iter_mut().for_each(strip);
        }
    }
    if let Some((k, i)) = last {
        spec[TOOL_LISTS[k]][i]["cache_control"] = mark();
    }
}

/// `markSystem`: the last block of the system array.
pub fn mark_system(system: &mut [Value]) {
    if let Some(b) = system.last_mut().filter(|b| b.is_object()) {
        b["cache_control"] = mark();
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_loaded_offered_tool_carries_the_only_tool_mark() {
        let mut spec = json!({
            "tools":[{"name":"a","cache_control":mark()},{"name":"b"}],
            "mcpTools":[{"name":"mcp__x__c"},{"name":"mcp__x__d","defer_loading":true}],
        });
        mark_tools(&mut spec);
        assert!(spec["tools"][0].get("cache_control").is_none());
        assert_eq!(spec["mcpTools"][0]["cache_control"], mark());
        assert!(spec["mcpTools"][1].get("cache_control").is_none());
        // The mark is the last key, as a JavaScript assignment puts it.
        assert_eq!(spec["mcpTools"][0].as_object().unwrap().keys().last().unwrap(), "cache_control");
    }

    #[test]
    fn no_tools_no_mark_and_no_list_invented() {
        let mut spec = json!({"tools":[]});
        mark_tools(&mut spec);
        assert_eq!(spec, json!({"tools":[]}));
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
