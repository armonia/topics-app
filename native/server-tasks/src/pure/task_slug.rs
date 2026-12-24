//! `shared/task-slug.ts`: the card id at the end of a link segment. Writing the
//! segment (`taskLinkSegment`, the slug) is the client's business.

use std::sync::LazyLock;

use regex::Regex;

use super::js_text::pattern;

pub fn task_id_from_segment(segment: &str) -> &str {
    static TRAILING: LazyLock<Regex> =
        LazyLock::new(|| pattern("(?:^|-)([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$"));
    TRAILING.captures(segment).and_then(|m| m.get(1)).map_or(segment, |g| g.as_str())
}
