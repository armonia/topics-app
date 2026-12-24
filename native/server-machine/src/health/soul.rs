//! `planSoulSplit` (`server/agents/soul-sections.ts`) and the content lines of
//! `server/lib/no-line-loss.ts`: only the question the health report asks.

use std::collections::HashMap;

use crate::js;

/// The white space of a JavaScript `\s`.
fn space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `^##\s+`: the rest of a section heading.
fn heading(line: &str) -> Option<&str> {
    line.strip_prefix("##").filter(|rest| rest.starts_with(space))
}

/// `(heading, text)` of the preamble and of every `## ` section that is not blank.
fn sections(soul: &str) -> Vec<(String, String)> {
    let mut out = vec![(String::new(), String::new())];
    for line in soul.split('\n') {
        if let Some(rest) = heading(line) {
            out.push((js::trim(rest).to_lowercase(), String::new()));
        }
        if let Some((_, text)) = out.last_mut() {
            text.push_str(line);
            text.push('\n');
        }
    }
    out.retain(|(_, text)| !js::trim(text).is_empty());
    out
}

/// Without the list marker, white space collapsed.
fn normalize(line: &str) -> String {
    let start = line.trim_start_matches(space);
    let after_marker = start.strip_prefix(['-', '*', '+']).or_else(|| {
        let rest = start.trim_start_matches(|c: char| c.is_ascii_digit());
        (rest.len() < start.len()).then(|| rest.strip_prefix(['.', ')'])).flatten()
    });
    let body = after_marker.filter(|rest| rest.starts_with(space)).unwrap_or(line);
    body.split(space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
}

/// Non-empty normalized lines, without the document's level-1 title.
fn content_lines(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let (mut seen_first, mut in_fence) = (false, false);
    for line in text.split('\n') {
        let first = !seen_first && !js::trim(line).is_empty();
        seen_first |= first;
        let opening = line.trim_start_matches(space);
        if opening.starts_with("```") || opening.starts_with("~~~") {
            in_fence = !in_fence;
        } else if first && !in_fence && js::trim(line).strip_prefix('#').is_some_and(|rest| rest.starts_with(space)) {
            continue;
        }
        let normalized = normalize(line);
        if !normalized.is_empty() {
            out.push(normalized);
        }
    }
    out
}

/// The soul holds a section whose text the base lacks (`plan.moved` is not empty).
pub fn holds_rules(soul: &str, base: &str) -> bool {
    let base: HashMap<String, String> = sections(base).into_iter().map(|(h, text)| (h, content_lines(&text).join("\n"))).collect();
    sections(soul).into_iter().any(|(h, text)| {
        let lines = content_lines(&text);
        !lines.is_empty() && base.get(&h) != Some(&lines.join("\n"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "# Base\n\n## Tone\n- be short\n";

    #[test]
    fn only_text_the_base_lacks_counts() {
        assert!(!holds_rules("# Mine\n## Tone\n*   be    short\n", BASE));
        assert!(!holds_rules("# Mine\n\n## Empty\n", "## Empty\n"));
        assert!(holds_rules("## Tone\n1. be long\n", BASE));
        assert!(holds_rules("# Mine\nalways sign\n## Tone\nbe short\n", BASE));
    }

    #[test]
    fn a_comment_in_a_fence_is_content() {
        assert!(holds_rules("```\n# run this\n```\n", ""));
        assert_eq!(normalize("-dash"), "-dash");
        assert_eq!(normalize("  2)\ttwo  words "), "two words");
    }
}
