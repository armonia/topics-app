//! The live output of the tools still running, kept where the catch-up can read
//! it (`server/lib/live-tool-tail.ts`). Memory only.

use std::collections::HashMap;

/// The last 16 KB of a running tool's output are kept, in bytes.
pub const LIVE_TOOL_TAIL_BYTES: usize = 16 * 1024;

/// The tails of one turn, by tool call id (`ActiveStream.liveToolTails`).
pub type LiveToolTails = HashMap<String, String>;

/// The tail cut to its last bytes, starting on a whole character.
pub fn cap_live_tool_tail(tail: &str) -> &str {
    if tail.len() <= LIVE_TOOL_TAIL_BYTES {
        return tail;
    }
    let mut from = tail.len() - LIVE_TOOL_TAIL_BYTES;
    while !tail.is_char_boundary(from) {
        from += 1;
    }
    &tail[from..]
}

/// Every call carries the whole current tail, so it replaces.
pub fn remember_live_tool_tail(tails: Option<&mut Option<LiveToolTails>>, tool_call_id: &str, tail: &str) {
    if let Some(tails) = tails {
        tails.get_or_insert_with(HashMap::new).insert(tool_call_id.to_string(), cap_live_tool_tail(tail).to_string());
    }
}

/// The tool has its result: its tail is no longer what the row shows.
pub fn forget_live_tool_tail(tails: Option<&mut Option<LiveToolTails>>, tool_call_id: &str) {
    if let Some(Some(tails)) = tails {
        tails.remove(tool_call_id);
    }
}

/// The part of the stream registry entry this module walks.
pub trait StreamEntry {
    fn message_id(&self) -> &str;
    /// The turn this one took the session's slot from.
    fn shadowed(&self) -> Option<&Self>;
}

/// The entry of the turn writing `row_id`: the session's one, or one it shadows.
pub fn stream_of_row<'a, S: StreamEntry>(top: Option<&'a S>, row_id: &str) -> Option<&'a S> {
    let mut entry = top;
    while let Some(found) = entry {
        if found.message_id() == row_id {
            break;
        }
        entry = found.shadowed();
    }
    entry
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Entry(&'static str, Option<Box<Entry>>);

    impl StreamEntry for Entry {
        fn message_id(&self) -> &str {
            self.0
        }
        fn shadowed(&self) -> Option<&Self> {
            self.1.as_deref()
        }
    }

    #[test]
    fn tails_are_replaced_capped_and_dropped() {
        let mut tails = None;
        remember_live_tool_tail(Some(&mut tails), "a", "one");
        remember_live_tool_tail(Some(&mut tails), "a", &"é".repeat(LIVE_TOOL_TAIL_BYTES));
        assert_eq!(tails.as_ref().map(|t| t["a"].len()), Some(LIVE_TOOL_TAIL_BYTES));
        forget_live_tool_tail(Some(&mut tails), "a");
        assert_eq!(tails, Some(HashMap::new()));
        remember_live_tool_tail(None, "a", "x");
    }

    #[test]
    fn the_stream_of_a_row_is_found_under_the_one_that_shadows_it() {
        let top = Entry("new", Some(Box::new(Entry("old", None))));
        assert_eq!(stream_of_row(Some(&top), "old").map(|e| e.0), Some("old"));
        assert!(stream_of_row(Some(&top), "other").is_none());
    }
}
