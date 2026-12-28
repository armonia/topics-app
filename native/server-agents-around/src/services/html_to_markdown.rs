//! A web page reduced to the part a model can read
//! (`server/lib/html-to-markdown.ts`).

use std::sync::OnceLock;

use regex::{Captures, Regex};
use url::Url;

use super::js;

fn named(name: &str) -> Option<&'static str> {
    Some(match name {
        "nbsp" => " ", "amp" => "&", "lt" => "<", "gt" => ">", "quot" => "\"", "apos" => "'",
        "hellip" => "...", "mdash" | "ndash" | "minus" => "-",
        "lsquo" | "rsquo" => "'", "ldquo" | "rdquo" => "\"",
        "laquo" => "<<", "raquo" => ">>", "middot" | "bull" => "\u{b7}",
        "copy" => "\u{a9}", "reg" => "\u{ae}", "trade" => "\u{2122}", "deg" => "\u{b0}", "euro" => "\u{20ac}",
        "agrave" => "\u{e0}", "egrave" => "\u{e8}", "eacute" => "\u{e9}", "igrave" => "\u{ec}",
        "ograve" => "\u{f2}", "ugrave" => "\u{f9}",
        // The table is a plain object in the TypeScript: this key finds its prototype's.
        "constructor" => "function Object() { [native code] }",
        _ => return None,
    })
}

struct Patterns {
    entity: Regex,
    tag: Regex,
    spaces: Regex,
    title: Regex,
    comment: Regex,
    dead: Regex,
    pre: Regex,
    breaks3: Regex,
    heading: Regex,
    anchor: Regex,
    item: Regex,
    br: Regex,
    cell: Regex,
    block: Regex,
    blanks: Regex,
    around_newline: Regex,
    fence: Regex,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let ws = js::WS;
        let re = |p: String| Regex::new(&p).expect("a fixed pattern");
        Patterns {
            entity: re(r"&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);".into()),
            tag: re(r"<[^>]+>".into()),
            spaces: re(format!("[{ws}]+")),
            title: re(r"<(?i-u:title)[^>]*>([\s\S]*?)</(?i-u:title)>".into()),
            comment: re(r"<!--[\s\S]*?-->".into()),
            dead: re(r"<((?i-u:script|style|noscript|template|svg|head|iframe))(?-u:\b)[^>]*>".into()),
            pre: re(r"<(?i-u:pre)(?-u:\b)[^>]*>([\s\S]*?)</(?i-u:pre)>".into()),
            breaks3: re(r"\n{3,}".into()),
            heading: re(r"<(?i-u:h)([1-6])(?-u:\b)[^>]*>".into()),
            anchor: re(format!(
                r#"<(?i-u:a)(?-u:\b)[^>]*[{ws}](?i-u:href)=(?:"([^"]*)"|'([^']*)'|([^{ws}>]+))[^>]*>([\s\S]*?)</(?i-u:a)>"#
            )),
            item: re(r"<(?i-u:li)(?-u:\b)[^>]*>".into()),
            br: re(format!(r"<(?i-u:br)[{ws}]*/?>")),
            cell: re(r"</(?i-u:td|th)>".into()),
            block: re(r"</(?i-u:p|div|section|article|ul|ol|dl|tr|table|blockquote|h[1-6])>".into()),
            blanks: re(r"[ \t\x{a0}]+".into()),
            around_newline: re(r" ?\n ?".into()),
            fence: re(r"%%TOPICS-FENCE-([0-9]+)%%".into()),
        }
    })
}

/// `&amp;` and friends back to their characters; an unknown entity stays as it is.
pub fn decode_entities(s: &str) -> String {
    patterns()
        .entity
        .replace_all(s, |c: &Captures| {
            let (whole, body) = (&c[0], &c[1]);
            let Some(number) = body.strip_prefix('#') else {
                return named(&body.to_lowercase()).unwrap_or(whole).to_owned();
            };
            let (digits, radix) = match number.strip_prefix(['x', 'X']) {
                Some(hex) => (hex, 16),
                None => (number, 10),
            };
            match u32::from_str_radix(digits, radix) {
                // A lone surrogate cannot live in a Rust string: it becomes U+FFFD, as it would on the wire.
                Ok(code) if code > 0 && code <= 0x10ffff => char::from_u32(code).unwrap_or('\u{fffd}').to_string(),
                _ => whole.to_owned(),
            }
        })
        .into_owned()
}

/// Tags to text, whitespace collapsed: for inline runs.
fn plain(s: &str) -> String {
    let p = patterns();
    let text = decode_entities(&p.tag.replace_all(s, " "));
    js::trim(&p.spaces.replace_all(&text, " ")).to_owned()
}

fn absolutize(href: &str, base_url: Option<&str>) -> String {
    match base_url.filter(|b| !b.is_empty()) {
        Some(base) => Url::parse(base).and_then(|b| b.join(href)).map_or_else(|_| href.to_owned(), String::from),
        None => href.to_owned(),
    }
}

fn find_ignore_ascii_case(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    let (h, n) = (haystack.as_bytes(), needle.as_bytes());
    (from..(h.len() + 1).saturating_sub(n.len())).find(|&i| h[i..i + n.len()].eq_ignore_ascii_case(n))
}

/// Replace `<x ...>inner</x>` pairs, where the closing name is the one the
/// opening matched (the regex backreference of the TypeScript).
fn replace_pairs(s: &str, open: &Regex, close: impl Fn(&str) -> String, mut with: impl FnMut(&str, &str) -> String) -> String {
    let mut out = String::with_capacity(s.len());
    let (mut copied, mut search) = (0, 0);
    // Names whose closing tag does not appear further on: not searched again.
    let mut unclosed: Vec<String> = Vec::new();
    while let Some(c) = open.captures_at(s, search) {
        let (Some(whole), Some(name)) = (c.get(0), c.get(1)) else { break };
        let closing = close(name.as_str());
        let key = closing.to_ascii_lowercase();
        let found = if unclosed.contains(&key) { None } else { find_ignore_ascii_case(s, &closing, whole.end()) };
        match found {
            Some(at) => {
                out.push_str(&s[copied..whole.start()]);
                out.push_str(&with(name.as_str(), &s[whole.end()..at]));
                copied = at + closing.len();
                search = copied;
            }
            None => {
                unclosed.push(key);
                search = whole.start() + 1;
            }
        }
    }
    out.push_str(&s[copied..]);
    out
}

fn is_line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `.replace(/^-\s*$/gm, "")`, with the line terminators of JavaScript.
fn drop_empty_bullets(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut at = 0;
    let mut at_line_start = true;
    while let Some(c) = s[at..].chars().next() {
        if at_line_start && c == '-' {
            // The longest run of spaces after the dash that ends where a line ends.
            let mut end = None;
            let mut i = at + 1;
            loop {
                let next = s[i..].chars().next();
                if next.is_none_or(is_line_end) {
                    end = Some(i);
                }
                match next.filter(|c| js::is_space(*c)) {
                    Some(space) => i += space.len_utf8(),
                    None => break,
                }
            }
            if let Some(end) = end {
                at_line_start = s[..end].chars().next_back().is_some_and(is_line_end);
                at = end;
                continue;
            }
        }
        out.push(c);
        at += c.len_utf8();
        at_line_start = is_line_end(c);
    }
    out
}

#[derive(Debug, PartialEq)]
pub struct ExtractedPage {
    pub title: Option<String>,
    pub markdown: String,
}

pub fn html_to_markdown(html: &str, base_url: Option<&str>) -> ExtractedPage {
    let p = patterns();
    let title = p.title.captures(html).and_then(|c| c.get(1)).filter(|m| !m.is_empty()).map(|m| plain(m.as_str()));

    let s = p.comment.replace_all(html, " ");
    let s = replace_pairs(&s, &p.dead, |name| format!("</{name}>"), |_, _| " ".into());

    // Code blocks are parked whole, out of reach of the whitespace passes.
    let mut fences: Vec<String> = Vec::new();
    let s = p.pre.replace_all(&s, |c: &Captures| {
        let code = decode_entities(&p.tag.replace_all(&c[1], ""));
        let code = js::trim(&p.breaks3.replace_all(&code, "\n\n")).to_owned();
        if code.is_empty() {
            return " ".to_owned();
        }
        fences.push(code);
        format!("\n\n%%TOPICS-FENCE-{}%%\n\n", fences.len() - 1)
    });

    let s = replace_pairs(&s, &p.heading, |level| format!("</h{level}>"), |level, inner| {
        let text = plain(inner);
        if text.is_empty() {
            return "\n\n".into();
        }
        format!("\n\n{} {text}\n\n", "#".repeat(level.parse().unwrap_or(1)))
    });
    let s = p.anchor.replace_all(&s, |c: &Captures| {
        let href = js::trim(c.get(1).or(c.get(2)).or(c.get(3)).map_or("", |m| m.as_str()));
        let text = plain(&c[4]);
        if text.is_empty() {
            return " ".to_owned();
        }
        if href.is_empty() || href.to_ascii_lowercase().starts_with("javascript:") || href.starts_with('#') {
            return format!(" {text} ");
        }
        let url = absolutize(&decode_entities(href), base_url);
        if text == url { format!(" {url} ") } else { format!(" [{text}]({url}) ") }
    });
    let s = p.item.replace_all(&s, "\n- ");
    let s = p.br.replace_all(&s, "\n");
    let s = p.cell.replace_all(&s, " | ");
    let s = p.block.replace_all(&s, "\n\n");
    let s = p.tag.replace_all(&s, " ");

    let s = decode_entities(&s);
    let s = p.blanks.replace_all(&s, " ");
    let s = p.around_newline.replace_all(&s, "\n");
    let s = p.breaks3.replace_all(&s, "\n\n");
    let s = drop_empty_bullets(&s);
    let s = p.breaks3.replace_all(&s, "\n\n");
    let markdown = p
        .fence
        .replace_all(js::trim(&s), |c: &Captures| {
            match c[1].parse::<usize>().ok().and_then(|i| fences.get(i)) {
                Some(code) => format!("```\n{code}\n```"),
                None => c[0].to_owned(),
            }
        })
        .into_owned();

    ExtractedPage { title: title.filter(|t| !t.is_empty()), markdown }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_shape_of_a_page() {
        let html = "<head><title>A &amp; B</title></head><h2>Head</h2><ul><li><a href='/x'>Doc</a></li><li></li></ul>\
                    <pre>  a\n    b</pre><script>var s='<p>no</p>'</script>";
        let page = html_to_markdown(html, Some("https://e.it/d/"));
        assert_eq!(page.title.as_deref(), Some("A & B"));
        assert_eq!(page.markdown, "## Head\n\n- [Doc](https://e.it/x)\n\n```\na\n    b\n```");
    }

    #[test]
    fn entities_and_unclosed_sections() {
        assert_eq!(decode_entities("&foo; &#65; &#x41; &#0; &AMP;"), "&foo; A A &#0; &");
        assert_eq!(html_to_markdown("<style>a <b>c</b>", None).markdown, "a c");
    }
}
