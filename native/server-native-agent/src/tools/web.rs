//! The `web_fetch` arm of `executeTool` and `fetchAsText`: only http and https,
//! a deadline for the whole exchange, the body read with a cap while it arrives,
//! the content type deciding how it is read. The text of a network failure is
//! the client library's own, as it is in Bun.

use std::sync::OnceLock;
use std::time::Duration;

use futures_util::StreamExt;
use regex::Regex;
use serde_json::{Map, Value};

use super::markdown::html_to_markdown;
use super::js;
use crate::api::{AbortSignal, OnOutput, ToolContext, ToolResult};
use crate::running_note::{received_line, RunningNote};

const MAX_OUTPUT_CHARS: f64 = 30_000.0;
const TIMEOUT: Duration = Duration::from_millis(30_000);
const CANCELLED: &str = "[comando interrotto: il turno è stato annullato mentre girava]"; // allow-italian: text the model reads
const USER_AGENT: &str = "topics-agent/1.0 (+https://armonia.io)";
const ACCEPT: &str = "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8";

pub(super) async fn web_fetch(input: &Map<String, Value>, ctx: &ToolContext) -> ToolResult {
    let raw = js::string_or_empty(input.get("url"));
    let Ok(url) = reqwest::Url::parse(&raw) else {
        return ToolResult::error(format!("not a valid URL: {}", js::string(input.get("url"))));
    };
    if !matches!(url.scheme(), "http" | "https") {
        return ToolResult::error(format!("only http and https: {}: is not fetched (to read a local file use read_file)", url.scheme()));
    }
    let asked = js::number(input.get("max_chars"));
    let cap = if asked.is_nan() || asked == 0.0 { MAX_OUTPUT_CHARS } else { asked }.clamp(1_000.0, 200_000.0);
    fetch_as_text(url, cap, ctx.signal.as_ref(), ctx.on_output.as_ref()).await
}

async fn fetch_as_text(url: reqwest::Url, cap: f64, signal: Option<&AbortSignal>, on_output: Option<&OnOutput>) -> ToolResult {
    if signal.is_some_and(AbortSignal::aborted) {
        return ToolResult::error(CANCELLED);
    }
    let shown = url.to_string();
    let stopped = async {
        match signal {
            Some(signal) => signal.cancelled().await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        answered = tokio::time::timeout(TIMEOUT, exchange(url, cap, on_output)) => {
            answered.unwrap_or_else(|_| ToolResult::error(format!("{shown} did not answer within {}ms", TIMEOUT.as_millis())))
        }
        _ = stopped => ToolResult::error(CANCELLED),
    }
}

/// The library's message and its causes, without the URL the line already names.
fn cause_of(error: &reqwest::Error) -> String {
    let mut message = match error.url() {
        Some(url) => error.to_string().replace(&format!(" for url ({url})"), ""),
        None => error.to_string(),
    };
    let mut source = std::error::Error::source(error);
    while let Some(inner) = source {
        message = format!("{message}: {inner}");
        source = inner.source();
    }
    message
}

async fn exchange(url: reqwest::Url, cap: f64, on_output: Option<&OnOutput>) -> ToolResult {
    let shown = url.to_string();
    let failed = |e: reqwest::Error| ToolResult::error(format!("could not fetch {shown}: {}", cause_of(&e)));
    let client = match crate::outbound_client::client_builder().redirect(reqwest::redirect::Policy::limited(20)).build() {
        Ok(client) => client,
        Err(e) => return failed(e),
    };
    let request = client
        .get(url.clone())
        .header("user-agent", USER_AGENT)
        .header("accept", ACCEPT)
        .header("accept-language", "en,it;q=0.9");
    let response = match request.send().await {
        Ok(response) => response,
        Err(e) => return failed(e),
    };
    let status = response.status();
    // The server's own reason phrase when it is not the usual one.
    let reason = response
        .extensions()
        .get::<hyper::ext::ReasonPhrase>()
        .map(|r| String::from_utf8_lossy(r.as_bytes()).into_owned())
        .unwrap_or_else(|| status.canonical_reason().unwrap_or("").to_string());
    // Bun's `res.url` keeps the fragment asked for when nothing redirected; this client's drops it.
    let mut unfragmented = url.clone();
    unfragmented.set_fragment(None);
    let final_url = if *response.url() == unfragmented || *response.url() == url { shown.clone() } else { response.url().to_string() };
    // `Headers.get` joins repeated headers.
    let header = |name: &str| {
        let all: Vec<_> = response.headers().get_all(name).iter().map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).collect();
        (!all.is_empty()).then(|| all.join(", "))
    };
    let kind = header("content-type").unwrap_or_default().to_lowercase();
    let size = header("content-length");
    let max_bytes = (cap * 4.0) as usize;
    let mut stream = response.bytes_stream();
    let mut bytes: Vec<u8> = Vec::new();
    let mut note = RunningNote::default();
    while bytes.len() < max_bytes {
        tokio::select! {
            biased;
            () = note.due() => note.send(on_output),
            chunk = stream.next() => match chunk {
                Some(Ok(chunk)) => {
                    bytes.extend_from_slice(&chunk);
                    note.say(received_line(bytes.len()), on_output);
                }
                Some(Err(e)) => return failed(e),
                None => break,
            },
        }
    }
    // `TextDecoder` drops a leading byte-order mark.
    let body = String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).into_owned();

    if !status.is_success() {
        // The first lines of the body are usually the API's own explanation.
        let plain: Vec<u16> = if kind.contains("html") {
            html_to_markdown(&body, Some(&shown)).markdown.encode_utf16().collect()
        } else {
            js::trim(&body).encode_utf16().collect()
        };
        let head = String::from_utf16_lossy(js::head_units(&plain, 2_000));
        return ToolResult::error(format!("[HTTP {} {reason}] {shown}\n{head}", status.as_u16()));
    }
    if !is_textual(&kind) {
        let kind = if kind.is_empty() { "unknown content type" } else { &kind };
        let size = size.filter(|s| !s.is_empty()).map(|s| format!(", {s} bytes")).unwrap_or_default();
        return ToolResult::error(format!("not a text resource: {kind}{size}. Download it with bash if you need the file itself."));
    }
    let finale = if !final_url.is_empty() && final_url != shown { format!("\n(redirected to {final_url})") } else { String::new() };
    if kind.contains("json") {
        let pretty = serde_json::from_str::<Value>(&body).map(|v| js::pretty(&v)).unwrap_or_else(|_| body.clone());
        return ToolResult::ok(js::truncate(&format!("# {shown}{finale}\n\n{}", js::trim(&pretty)), cap));
    }
    if kind.contains("html") {
        let page = html_to_markdown(&body, Some(&final_url));
        let title = page.title.unwrap_or_else(|| url.host_str().unwrap_or_default().to_string());
        let head = format!("# {title}\n{shown}{finale}");
        let text = js::trim(&page.markdown);
        let text = if text.is_empty() {
            "(no readable text in the HTML: the page probably builds its content with JavaScript, which this tool does not run)"
        } else {
            text
        };
        return ToolResult::ok(js::truncate(&format!("{head}\n\n{text}"), cap));
    }
    ToolResult::ok(js::truncate(&format!("# {shown}{finale}\n\n{}", js::trim(&body)), cap))
}

/// Is this something a model can read, or a blob to be downloaded?
fn is_textual(kind: &str) -> bool {
    static TEXTUAL: OnceLock<Option<Regex>> = OnceLock::new();
    let textual = TEXTUAL.get_or_init(|| Regex::new(r"(json|xml|javascript|ecmascript|x-yaml|yaml|csv|markdown|x-sh|urlencoded)").ok());
    kind.is_empty() || kind.starts_with("text/") || textual.as_ref().is_some_and(|re| re.is_match(kind))
}
