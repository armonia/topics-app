//! Whose file is this: attributing media to a turn (`server/lib/media-ownership.ts`).
//! A file is the turn's when one of its tool calls named it.

use serde_json::Value;
use topics_server_core::js::stringify;

use crate::tool_output_store::text::{truthy, utf16_len};

/// What one tool call says, for attribution.
#[derive(Debug, Clone, Default)]
pub struct TurnToolTrace {
    pub name: Option<String>,
    pub args: Option<Value>,
    pub result: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct MediaAttribution {
    /// Files this turn named.
    pub own: Vec<String>,
    /// Candidates the turn never names.
    pub others: Vec<String>,
}

/// Below this a bare file name is no proof: only the whole path counts.
const MINIMUM_NAME: usize = 8;

/// `path.basename` of node.
fn basename(path: &str) -> &str {
    let separators: &[char] = if cfg!(windows) { &['/', '\\'] } else { &['/'] };
    let trimmed = path.trim_end_matches(separators);
    trimmed.rsplit(separators).next().unwrap_or(trimmed)
}

pub fn attribute_media(candidates: &[String], tools: &[TurnToolTrace]) -> MediaAttribution {
    if candidates.is_empty() {
        return MediaAttribution::default();
    }
    if tools.is_empty() {
        return MediaAttribution { own: Vec::new(), others: candidates.to_vec() };
    }
    let haystack = tools
        .iter()
        .map(|t| {
            let args = t.args.as_ref().filter(|a| truthy(Some(a))).map(stringify).unwrap_or_default();
            format!("{}\n{}\n{}", t.name.as_deref().unwrap_or(""), args, t.result.as_deref().unwrap_or(""))
        })
        .collect::<Vec<_>>()
        .join("\n");
    let (own, others) = candidates.iter().cloned().partition(|c| {
        let name = basename(c);
        haystack.contains(c.as_str()) || (utf16_len(name) >= MINIMUM_NAME && haystack.contains(name))
    });
    MediaAttribution { own, others }
}
