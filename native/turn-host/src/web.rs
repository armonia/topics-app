//! The `web_fetch` tool of the native runtime. Port of its arm in
//! `executeTool`, of `fetchAsText` (`tools.ts`) and of `htmlToMarkdown`
//! (`lib/html-to-markdown.ts`), with the same limits: only http and https, a
//! 30 s deadline for the whole exchange, the body read with a cap of four
//! times the answer while it arrives, the content type deciding how it is
//! read. Messages are those of `tools.ts`; the text of a network failure is the
//! client library's own, as it is in Bun.
//!
//! The Bun regexes that use a back-reference (`<\/\1>`) are walked by hand
//! here: the `regex` crate has none.

use regex::Regex;
use serde_json::Value;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::Instant;

/// What a call says of itself while it runs; each text replaces the one before it.
pub type Say<'a> = &'a mut (dyn FnMut(String) + Send);
/// `NOTE_EVERY_MS`.
const SAY_EVERY: Duration = Duration::from_millis(250);

const MAX_OUTPUT_CHARS: f64 = 30_000.0;
const TIMEOUT_MS: u64 = 30_000;
const CANCELLED: &str = "[comando interrotto: il turno è stato annullato mentre girava]";
const USER_AGENT: &str = "topics-agent/1.0 (+https://armonia.io)";
const ACCEPT: &str = "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8";

pub struct Out {
    pub content: String,
    pub is_error: bool,
}

fn err(content: String) -> Out {
    Out { content, is_error: true }
}

fn ok(content: String) -> Out {
    Out { content, is_error: false }
}

macro_rules! re {
    ($pat:expr) => {{
        static R: OnceLock<Regex> = OnceLock::new();
        R.get_or_init(|| Regex::new($pat).unwrap())
    }};
}

/// `Number(x) || fallback`, clamped, as the tool reads `max_chars`.
fn cap_of(v: &Value) -> usize {
    let n = match v {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.trim().parse().unwrap_or(0.0),
        Value::Bool(true) => 1.0,
        _ => 0.0,
    };
    let n = if n.is_nan() || n == 0.0 { MAX_OUTPUT_CHARS } else { n };
    n.clamp(1_000.0, 200_000.0).floor() as usize
}

/// The first `n` UTF-16 units, never splitting a pair (`headUnits`).
fn head_units(s: &str, n: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in s.chars() {
        if units + c.len_utf16() > n {
            break;
        }
        units += c.len_utf16();
        out.push(c);
    }
    out
}

/// The `web_fetch` tool.
/// `say` is told how much of the page has arrived (`receivedLine`, CHAT-TOOL-20).
pub async fn fetch(input: &Value, abort: watch::Receiver<Option<String>>, say: Say<'_>) -> Out {
    let raw = match &input["url"] {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let Ok(url) = reqwest::Url::parse(&raw) else {
        let shown = if input["url"].is_null() { "undefined".to_string() } else { raw };
        return err(format!("not a valid URL: {shown}"));
    };
    if url.scheme() != "http" && url.scheme() != "https" {
        return err(format!("only http and https: {}: is not fetched (to read a local file use read_file)", url.scheme()));
    }
    fetch_as_text(url, cap_of(&input["max_chars"]), abort, say).await
}

async fn fetch_as_text(url: reqwest::Url, cap: usize, mut abort: watch::Receiver<Option<String>>, say: Say<'_>) -> Out {
    if abort.borrow().is_some() {
        return err(CANCELLED.into());
    }
    let shown = url.to_string();
    let work = exchange(url, cap, say);
    tokio::select! {
        out = tokio::time::timeout(Duration::from_millis(TIMEOUT_MS), work) => match out {
            Ok(out) => out,
            Err(_) => err(format!("{shown} did not answer within {TIMEOUT_MS}ms")),
        },
        _ = async {
            // A closed channel is no Stop: wait for the fetch instead.
            if abort.wait_for(|v| v.is_some()).await.is_err() {
                std::future::pending::<()>().await;
            }
        } => err(CANCELLED.into()),
    }
}

async fn exchange(url: reqwest::Url, cap: usize, say: Say<'_>) -> Out {
    let shown = url.to_string();
    let client = match crate::outbound_client::client_builder().redirect(reqwest::redirect::Policy::limited(20)).build() {
        Ok(c) => c,
        Err(e) => return err(format!("could not fetch {shown}: {e}")),
    };
    let res = client
        .get(url.clone())
        .header("user-agent", USER_AGENT)
        .header("accept", ACCEPT)
        .header("accept-language", "en,it;q=0.9")
        .send()
        .await;
    let res = match res {
        Ok(r) => r,
        Err(e) => return err(format!("could not fetch {shown}: {}", without_url(&e))),
    };
    let status = res.status();
    let final_url = res.url().to_string();
    let kind = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
    let size = res.headers().get("content-length").and_then(|v| v.to_str().ok()).map(str::to_string);
    let body = match read_capped(res, cap * 4, say).await {
        Ok(b) => b,
        Err(e) => return err(format!("could not fetch {shown}: {}", without_url(&e))),
    };

    if !status.is_success() {
        // The first lines of the body are usually the API's own explanation.
        let head = head_units(&plainish(&kind, &body, &shown), 2_000);
        return err(format!("[HTTP {} {}] {shown}\n{head}", status.as_u16(), status.canonical_reason().unwrap_or("")));
    }
    if !is_textual(&kind) {
        let kind_shown = if kind.is_empty() { "unknown content type".to_string() } else { kind.clone() };
        let size_shown = size.map(|s| format!(", {s} bytes")).unwrap_or_default();
        return err(format!("not a text resource: {kind_shown}{size_shown}. Download it with bash if you need the file itself."));
    }
    let finale = if final_url != shown { format!("\n(redirected to {final_url})") } else { String::new() };
    let truncate = |s: &str| crate::bash::truncate(s, cap);
    if kind.contains("json") {
        let pretty = crate::json_text::parse(&body).ok().and_then(|v| serde_json::to_string_pretty(&v).ok()).unwrap_or_else(|| body.clone());
        return ok(truncate(&format!("# {shown}{finale}\n\n{}", pretty.trim())));
    }
    if kind.contains("html") || kind.contains("xhtml") {
        let page = html_to_markdown(&body, Some(&final_url));
        let title = page.title.unwrap_or_else(|| reqwest::Url::parse(&shown).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default());
        let head = format!("# {title}\n{shown}{finale}");
        let text = page.markdown.trim();
        return ok(truncate(&if text.is_empty() {
            format!("{head}\n\n(no readable text in the HTML: the page probably builds its content with JavaScript, which this tool does not run)")
        } else {
            format!("{head}\n\n{text}")
        }));
    }
    ok(truncate(&format!("# {shown}{finale}\n\n{}", body.trim())))
}

/// The library's message and its causes, without the URL the line already names.
fn without_url(e: &reqwest::Error) -> String {
    let mut msg = match e.url() {
        Some(u) => e.to_string().replace(&format!(" for url ({u})"), ""),
        None => e.to_string(),
    };
    let mut source = std::error::Error::source(e);
    while let Some(s) = source {
        msg = format!("{msg}: {s}");
        source = s.source();
    }
    msg
}

/// Reads up to `max_bytes` and stops pulling: the rest is never downloaded.
async fn read_capped(res: reqwest::Response, max_bytes: usize, say: Say<'_>) -> Result<String, reqwest::Error> {
    use futures_util::StreamExt;
    let mut stream = res.bytes_stream();
    let mut bytes: Vec<u8> = Vec::new();
    // The first piece is said at once, then the newest count every `SAY_EVERY`.
    let (mut said_at, mut due): (Option<Instant>, Option<Instant>) = (None, None);
    while bytes.len() < max_bytes {
        let wait = async {
            match due {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            () = wait => {
                say(format!("[topics: received {}]", bytes.len()));
                (said_at, due) = (Some(Instant::now()), None);
            }
            chunk = stream.next() => match chunk {
                Some(chunk) => {
                    bytes.extend_from_slice(&chunk?);
                    due.get_or_insert_with(|| said_at.map_or_else(Instant::now, |at| at + SAY_EVERY));
                }
                None => break,
            },
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Is this something a model can read, or a blob to be downloaded?
fn is_textual(kind: &str) -> bool {
    kind.is_empty() || kind.starts_with("text/") || re!(r"(json|xml|javascript|ecmascript|x-yaml|yaml|csv|markdown|x-sh|urlencoded)").is_match(kind)
}

/// The body when it is only going into an error line: readable, not pretty.
fn plainish(kind: &str, body: &str, url: &str) -> String {
    if kind.contains("html") {
        html_to_markdown(body, Some(url)).markdown
    } else {
        body.trim().to_string()
    }
}

// ---------------------------------------------------------------- html to markdown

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
    re!(r"(?i)&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);")
        .replace_all(s, |c: &regex::Captures| {
            let whole = c[0].to_string();
            let body = &c[1];
            if let Some(num) = body.strip_prefix('#') {
                let code = match num.strip_prefix(['x', 'X']) {
                    Some(hex) => u32::from_str_radix(hex, 16).ok(),
                    None => num.parse::<u32>().ok(),
                };
                return match code.filter(|&n| n > 0 && n <= 0x10ffff).and_then(char::from_u32) {
                    Some(ch) => ch.to_string(),
                    None => whole,
                };
            }
            named_entity(&body.to_lowercase()).map(str::to_string).unwrap_or(whole)
        })
        .into_owned()
}

/// Tags to text: no structure kept, whitespace collapsed.
fn plain(s: &str) -> String {
    let no_tags = re!(r"<[^>]+>").replace_all(s, " ");
    re!(r"\s+").replace_all(&decode_entities(&no_tags), " ").trim().to_string()
}

fn absolutize(href: &str, base: Option<&str>) -> String {
    let Some(base) = base else { return href.to_string() };
    reqwest::Url::parse(base).and_then(|b| b.join(href)).map(|u| u.to_string()).unwrap_or_else(|_| href.to_string())
}

/// Finds `</name>` (any case) from `from`, returning where it starts and ends.
fn closing(s: &str, from: usize, name: &str) -> Option<(usize, usize)> {
    let lower = s[from..].to_ascii_lowercase();
    let needle = format!("</{}>", name.to_ascii_lowercase());
    lower.find(&needle).map(|i| (from + i, from + i + needle.len()))
}

/// `<(tag)\b[^>]*>[\s\S]*?<\/\1>` replaced by `f(name, inner)`: the back-reference walked by hand.
fn replace_paired(s: &str, open: &Regex, f: &mut dyn FnMut(&str, &str) -> String) -> String {
    let mut out = String::new();
    let mut pos = 0;
    let mut search = 0;
    while let Some(c) = open.captures_at(s, search) {
        let m = c.get(0).unwrap();
        let name = c.get(1).unwrap().as_str();
        match closing(s, m.end(), name) {
            Some((inner_end, end)) => {
                out.push_str(&s[pos..m.start()]);
                out.push_str(&f(name, &s[m.end()..inner_end]));
                pos = end;
                search = end;
            }
            None => {
                // No closing tag: this opening matches nothing, the next character is tried.
                search = m.start() + s[m.start()..].chars().next().map_or(1, char::len_utf8);
            }
        }
        if search > s.len() {
            break;
        }
    }
    out.push_str(&s[pos..]);
    out
}

/// `htmlToMarkdown`: the steps in the order `html-to-markdown.ts` runs them.
pub fn html_to_markdown(html: &str, base_url: Option<&str>) -> Page {
    let title = re!(r"(?is)<title[^>]*>(.*?)</title>").captures(html).map(|c| plain(&c[1])).filter(|t| !t.is_empty());

    let s = re!(r"(?s)<!--.*?-->").replace_all(html, " ");
    let s = replace_paired(&s, re!(r"(?i)<(script|style|noscript|template|svg|head|iframe)\b[^>]*>"), &mut |_, _| " ".into());

    // Code blocks are parked whole, and come back after the whitespace passes.
    let mut fences: Vec<String> = Vec::new();
    let s = re!(r"(?is)<pre\b[^>]*>(.*?)</pre>").replace_all(&s, |c: &regex::Captures| {
        let stripped = re!(r"<[^>]+>").replace_all(&c[1], "");
        let code = re!(r"\n{3,}").replace_all(&decode_entities(&stripped), "\n\n").trim().to_string();
        if code.is_empty() {
            return " ".to_string();
        }
        fences.push(code);
        format!("\n\n%%TOPICS-FENCE-{}%%\n\n", fences.len() - 1)
    });

    let s = replace_paired(&s, re!(r"(?i)<(h[1-6])\b[^>]*>"), &mut |name, inner| {
        let text = plain(inner);
        if text.is_empty() {
            "\n\n".into()
        } else {
            format!("\n\n{} {text}\n\n", "#".repeat(name[1..].parse().unwrap_or(1)))
        }
    });
    let s = re!(r#"(?is)<a\b[^>]*\shref=(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>(.*?)</a>"#).replace_all(&s, |c: &regex::Captures| {
        let href = c.get(1).or(c.get(2)).or(c.get(3)).map_or("", |m| m.as_str()).trim();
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
    let s = re!(r"(?i)<li\b[^>]*>").replace_all(&s, "\n- ");
    let s = re!(r"(?i)<br\s*/?>").replace_all(&s, "\n");
    let s = re!(r"(?i)</(td|th)>").replace_all(&s, " | ");
    let s = re!(r"(?i)</(p|div|section|article|ul|ol|dl|tr|table|blockquote|h[1-6])>").replace_all(&s, "\n\n");
    let s = re!(r"<[^>]+>").replace_all(&s, " ");

    let s = decode_entities(&s);
    let s = re!(r"[ \t\x{00a0}]+").replace_all(&s, " ");
    let s = re!(r" ?\n ?").replace_all(&s, "\n");
    let s = re!(r"\n{3,}").replace_all(&s, "\n\n");
    // A bullet left empty by a list item that held only an icon or a dropped link.
    let s = re!(r"(?m)^-\s*$").replace_all(&s, "");
    let s = re!(r"\n{3,}").replace_all(&s, "\n\n");
    let s = s.trim();

    let markdown = re!(r"%%TOPICS-FENCE-(\d+)%%")
        .replace_all(s, |c: &regex::Captures| match c[1].parse::<usize>().ok().and_then(|i| fences.get(i)) {
            Some(code) => format!("```\n{code}\n```"),
            None => c[0].to_string(),
        })
        .into_owned();
    Page { title, markdown }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers CHAT-NTOOL-02
    #[test]
    fn a_page_keeps_headings_lists_links_and_code() {
        let html = r##"<html><head><title>T &amp; co</title><style>x{}</style></head><body>
<script>var a = "<h1>no</h1>";</script><!-- gone -->
<h2 class="x">Intro</h2><p>Hello&nbsp;<a href="/docs">the docs</a> and <a href="#top">top</a></p>
<ul><li>one</li><li><img src=x></li><li>two</li></ul>
<pre><code>fn  main() {
    &lt;x&gt;
}</code></pre></body></html>"##;
        let page = html_to_markdown(html, Some("https://example.com/a/b"));
        assert_eq!(page.title.as_deref(), Some("T & co"));
        assert_eq!(page.markdown, "## Intro\n\nHello [the docs](https://example.com/docs) and top\n\n- one\n\n- two\n\n```\nfn  main() {\n    <x>\n}\n```");
    }

    #[test]
    fn entities_decode_and_unknown_ones_stay() {
        assert_eq!(decode_entities("&#x41;&#66;&eacute;&foo;&#0;"), "ABé&foo;&#0;");
    }

    #[test]
    fn the_cap_defaults_and_clamps() {
        assert_eq!(cap_of(&Value::Null), 30_000);
        assert_eq!(cap_of(&serde_json::json!(10)), 1_000);
        assert_eq!(cap_of(&serde_json::json!(900_000)), 200_000);
        assert_eq!(cap_of(&serde_json::json!("5000")), 5_000);
    }

    #[test]
    fn the_content_type_decides() {
        assert!(is_textual(""));
        assert!(is_textual("application/vnd.api+json"));
        assert!(!is_textual("image/png"));
    }
}
