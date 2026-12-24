//! `shared/question-prose.ts`: a ```` ```question ```` fence as plain prose.

use super::js_trim;

/// `parse` is `parseQuestionBlock` of `shared/board.ts` (another crate): the
/// question and its options, `None` when the fence does not parse.
pub fn question_to_prose(content: &str, parse: impl Fn(&str) -> Option<(String, Vec<String>)>) -> String {
    const OPEN: &str = "```question";
    let Some(start) = content.find(OPEN) else { return content.to_string() };
    let Some((question, options)) = parse(content) else { return content.to_string() };
    let list = options.iter().map(|o| format!("- {o}")).collect::<Vec<_>>().join("\n");
    let prose = if list.is_empty() { question } else { format!("{question}\n\n{list}") };
    // `replace` with a string honours `$$`, `$&`, `` $` `` and `$'`.
    let Some(length) = content[start + OPEN.len()..].find("```") else { return js_trim(content).to_string() };
    let end = start + OPEN.len() + length + 3;
    let replaced = expand_replacement(&prose, &content[start..end], &content[..start], &content[end..]);
    js_trim(&format!("{}{replaced}{}", &content[..start], &content[end..])).to_string()
}

fn expand_replacement(template: &str, matched: &str, before: &str, after: &str) -> String {
    let mut out = String::new();
    let mut chars = template.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        match chars.peek() {
            Some('$') => out.push('$'),
            Some('&') => out.push_str(matched),
            Some('`') => out.push_str(before),
            Some('\'') => out.push_str(after),
            _ => {
                out.push('$');
                continue;
            }
        }
        chars.next();
    }
    out
}
