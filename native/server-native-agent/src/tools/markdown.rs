//! `lib/html-to-markdown.ts`: a page reduced to what a model can read. Its
//! back-references (`<\/\1>`) are walked by hand: the `regex` crate has none.
//! `/i` there folds ASCII only, hence the `(?i-u:...)` around names with `s` or `k`.

use std::sync::OnceLock;

use regex::Regex;

use super::js;

macro_rules! re {
    ($pat:expr) => {{
        static R: OnceLock<Option<Regex>> = OnceLock::new();
        R.get_or_init(|| Regex::new(&spaces($pat)).ok())
    }};
}

/// `\s` is JavaScript's and `\b` ASCII, as in the source expressions.
fn spaces(pattern: &str) -> String {
    pattern
        .replace(r"[^\s>]", &format!("[^{}>]", js::SPACE_CLASS))
        .replace(r"\s", &format!("[{}]", js::SPACE_CLASS))
        .replace(r"\b", r"(?-u:\b)")
}

fn replace<R: regex::Replacer>(re: &Option<Regex>, text: &str, with: R) -> String {
    re.as_ref().map_or_else(|| text.to_string(), |re| re.replace_all(text, with).into_owned())
}


pub struct Page {
    pub title: Option<String>,
    pub markdown: String,
}

fn named_entity(name: &str) -> Option<&'static str> {
    Some(match name {
        "nbsp" => " ",
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "hellip" => "...",
        "mdash" | "ndash" | "minus" => "-",
        "lsquo" | "rsquo" => "'",
        "ldquo" | "rdquo" => "\"",
        "laquo" => "<<",
        "raquo" => ">>",
        "middot" | "bull" => "\u{00b7}",
        "copy" => "\u{00a9}",
        "reg" => "\u{00ae}",
        "trade" => "\u{2122}",
        "deg" => "\u{00b0}",
        "euro" => "\u{20ac}",
        "agrave" => "\u{00e0}",
        "egrave" => "\u{00e8}",
        "eacute" => "\u{00e9}",
        "igrave" => "\u{00ec}",
        "ograve" => "\u{00f2}",
        "ugrave" => "\u{00f9}",
        _ => return None,
    })
}

/// `decodeEntities`: an unknown entity is left as it stands.
pub fn decode_entities(s: &str) -> String {
    replace(re!(r"&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);"), s, |c: &regex::Captures| {
        let whole = c[0].to_string();
        let body = &c[1];
        if let Some(number) = body.strip_prefix('#') {
            let code = match number.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok(),
                None => number.parse::<u32>().ok(),
            };
            return match code.filter(|n| *n > 0 && *n <= 0x10ffff) {
                // A lone surrogate is written out as the replacement character.
                Some(n) => char::from_u32(n).unwrap_or('\u{fffd}').to_string(),
                None => whole,
            };
        }
        named_entity(&body.to_lowercase()).map_or(whole, str::to_string)
    })
}

/// Tags to text: no structure kept, whitespace collapsed.
fn plain(s: &str) -> String {
    let no_tags = replace(re!(r"<[^>]+>"), s, " ");
    js::trim(&replace(re!(r"\s+"), &decode_entities(&no_tags), " ")).to_string()
}

fn absolutize(href: &str, base: Option<&str>) -> String {
    let Some(base) = base else { return href.to_string() };
    reqwest::Url::parse(base).and_then(|b| b.join(href)).map(|u| u.to_string()).unwrap_or_else(|_| href.to_string())
}

/// `<(tag)\b[^>]*>[\s\S]*?<\/\1>` replaced by `f(name, inner)`.
fn replace_paired(s: &str, open: &Option<Regex>, f: &mut dyn FnMut(&str, &str) -> String) -> String {
    let Some(open) = open else { return s.to_string() };
    // Lowered once: ASCII folding keeps every byte position.
    let lower = s.to_ascii_lowercase();
    let mut out = String::new();
    let mut pos = 0;
    let mut search = 0;
    while search <= s.len() {
        let Some(c) = open.captures_at(s, search) else { break };
        let (Some(whole), Some(name)) = (c.get(0), c.get(1)) else { break };
        let needle = format!("</{}>", name.as_str().to_ascii_lowercase());
        match lower.get(whole.end()..).and_then(|rest| rest.find(&needle)) {
            Some(found) => {
                let inner_end = whole.end() + found;
                let end = inner_end + needle.len();
                out.push_str(s.get(pos..whole.start()).unwrap_or_default());
                out.push_str(&f(name.as_str(), s.get(whole.end()..inner_end).unwrap_or_default()));
                pos = end;
                search = end;
            }
            // No closing tag: this opening matches nothing, the next character is tried.
            None => search = whole.start() + 1,
        }
    }
    out.push_str(s.get(pos..).unwrap_or_default());
    out
}

/// `htmlToMarkdown`: the steps in the order the TypeScript runs them.
pub fn html_to_markdown(html: &str, base_url: Option<&str>) -> Page {
    let title = re!(r"(?is)<title[^>]*>(.*?)</title>")
        .as_ref()
        .and_then(|re| re.captures(html))
        .map(|c| plain(&c[1]))
        .filter(|t| !t.is_empty());

    let s = replace(re!(r"(?s)<!--.*?-->"), html, " ");
    let s = replace_paired(&s, re!(r"(?i)<((?i-u:script|style|noscript|template|svg|head|iframe))\b[^>]*>"), &mut |_, _| " ".into());

    // Code blocks are parked whole, and come back after the whitespace passes.
    let mut fences: Vec<String> = Vec::new();
    let s = replace(re!(r"(?is)<pre\b[^>]*>(.*?)</pre>"), &s, |c: &regex::Captures| {
        let stripped = replace(re!(r"<[^>]+>"), &c[1], "");
        let code = replace(re!(r"\n{3,}"), &decode_entities(&stripped), "\n\n");
        let code = js::trim(&code);
        if code.is_empty() {
            return " ".to_string();
        }
        fences.push(code.to_string());
        format!("\n\n%%TOPICS-FENCE-{}%%\n\n", fences.len() - 1)
    });

    let s = replace_paired(&s, re!(r"(?i)<(h[1-6])\b[^>]*>"), &mut |name, inner| {
        let text = plain(inner);
        if text.is_empty() {
            "\n\n".into()
        } else {
            let level = name.get(1..).and_then(|n| n.parse().ok()).unwrap_or(1);
            format!("\n\n{} {text}\n\n", "#".repeat(level))
        }
    });
    let s = replace(re!(r#"(?is)<a\b[^>]*\shref=(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>(.*?)</a>"#), &s, |c: &regex::Captures| {
        let href = js::trim(c.get(1).or(c.get(2)).or(c.get(3)).map_or("", |m| m.as_str()));
        let text = plain(&c[4]);
        if text.is_empty() {
            return " ".to_string();
        }
        if href.is_empty() || href.to_ascii_lowercase().starts_with("javascript:") || href.starts_with('#') {
            return format!(" {text} ");
        }
        let url = absolutize(&decode_entities(href), base_url);
        if text == url {
            format!(" {url} ")
        } else {
            format!(" [{text}]({url}) ")
        }
    });
    let s = replace(re!(r"(?i)<li\b[^>]*>"), &s, "\n- ");
    let s = replace(re!(r"(?i)<br\s*/?>"), &s, "\n");
    let s = replace(re!(r"(?i)</(td|th)>"), &s, " | ");
    let s = replace(re!(r"(?i)</((?i-u:p|div|section|article|ul|ol|dl|tr|table|blockquote|h[1-6]))>"), &s, "\n\n");
    let s = replace(re!(r"<[^>]+>"), &s, " ");

    let s = decode_entities(&s);
    let s = replace(re!(r"[ \t\x{00a0}]+"), &s, " ");
    let s = replace(re!(r" ?\n ?"), &s, "\n");
    let s = replace(re!(r"\n{3,}"), &s, "\n\n");
    // A bullet left empty by a list item that held only an icon or a dropped link.
    let s = replace(re!(r"(?m)^-\s*$"), &s, "");
    let s = replace(re!(r"\n{3,}"), &s, "\n\n");
    let s = js::trim(&s);

    let markdown = replace(re!(r"%%TOPICS-FENCE-([0-9]+)%%"), s, |c: &regex::Captures| {
        match c[1].parse::<usize>().ok().and_then(|i| fences.get(i)) {
            Some(code) => format!("```\n{code}\n```"),
            None => c[0].to_string(),
        }
    });
    Page { title, markdown }
}
