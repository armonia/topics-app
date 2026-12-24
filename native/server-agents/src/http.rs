//! The headers Bun puts around an answer: JSON, the desktop shell's CORS
//! (`server/boot/http.ts`) and compression towards another machine
//! (`server/lib/compress-json.ts`).

use std::io::Write;

use serde_json::Value;

use crate::js;

const MIN_COMPRESS_BYTES: usize = 1400;
const DESKTOP_SHELL_ORIGINS: [&str; 3] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];

#[derive(Debug, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    /// `json(data, status)`.
    pub fn json(status: u16, value: &Value) -> Self {
        let headers = vec![("content-type", "application/json".into()), ("cache-control", "no-store".into())];
        Self { status, headers, body: js::stringify(value).into_bytes() }
    }

    /// `errorResponse(status, message)`.
    pub fn error(status: u16, message: &str) -> Self {
        let body = js::stringify(&serde_json::json!({ "error": message })).into_bytes();
        Self { status, headers: vec![("content-type", "application/json".into())], body }
    }

    /// What the server does to every API answer before it leaves. `remote`: the
    /// peer is not this machine.
    pub fn finish(mut self, origin: Option<&str>, accept_encoding: Option<&str>, remote: bool) -> Self {
        let desktop = origin.filter(|o| DESKTOP_SHELL_ORIGINS.contains(o));
        if let Some(origin) = desktop {
            self.headers.push(("access-control-allow-origin", origin.to_string()));
        }
        let mut vary = desktop.map(|_| "Origin".to_string());
        let encoding = accept_encoding.filter(|_| remote && self.body.len() >= MIN_COMPRESS_BYTES).and_then(pick_encoding);
        if let Some((encoding, compressed)) = encoding.and_then(|e| Some((e, compress(e, &self.body)?))) {
            self.body = compressed;
            self.headers.push(("content-encoding", encoding.to_string()));
            vary = Some(vary.map_or_else(|| "Accept-Encoding".into(), |v| format!("{v}, Accept-Encoding")));
        }
        if let Some(vary) = vary {
            self.headers.push(("vary", vary));
        }
        self
    }
}

/// `br` before `gzip`; a weight of zero or an unreadable one is a refusal.
fn pick_encoding(accept: &str) -> Option<&'static str> {
    let mut weights: Vec<(String, f64)> = Vec::new();
    for part in accept.split(',') {
        let mut pieces = part.split(';');
        let token = js::trim(pieces.next().unwrap_or("")).to_lowercase();
        if token.is_empty() {
            continue;
        }
        let mut weight = 1.0;
        for param in pieces {
            let Some((name, value)) = param.split_once('=') else { continue };
            if !js::trim(name).eq_ignore_ascii_case("q") || js::trim(value).contains(char::is_whitespace) {
                continue;
            }
            let value = js::trim(value);
            let read = js::parse_number(value);
            weight = if !value.is_empty() && read.is_finite() { read } else { 0.0 };
        }
        weights.push((token, weight));
    }
    let weight = |name: &str| weights.iter().rev().find(|(t, _)| t == name).map(|(_, w)| *w);
    ["br", "gzip"].into_iter().find(|encoding| weight(encoding).or_else(|| weight("*")).is_some_and(|w| w > 0.0))
}

fn compress(encoding: &str, raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    if encoding == "br" {
        let params = brotli::enc::BrotliEncoderParams { quality: 4, size_hint: raw.len(), ..Default::default() };
        brotli::BrotliCompress(&mut &raw[..], &mut out, &params).ok()?;
    } else {
        let mut gzip = flate2::write::GzEncoder::new(&mut out, flate2::Compression::new(6));
        gzip.write_all(raw).ok()?;
        gzip.finish().ok()?;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn header<'a>(reply: &'a Reply, name: &str) -> Option<&'a str> {
        reply.headers.iter().find(|(n, _)| *n == name).map(|(_, v)| v.as_str())
    }

    #[test]
    fn compresses_only_towards_another_machine_and_above_a_packet() {
        let big = json!({ "a": "x".repeat(2000) });
        assert_eq!(header(&Reply::json(200, &big).finish(None, Some("gzip, br"), true), "content-encoding"), Some("br"));
        assert_eq!(header(&Reply::json(200, &big).finish(None, Some("br;q=0, gzip"), true), "content-encoding"), Some("gzip"));
        assert_eq!(header(&Reply::json(200, &big).finish(None, Some("br"), false), "content-encoding"), None);
        assert_eq!(header(&Reply::json(200, &json!({})).finish(None, Some("br"), true), "content-encoding"), None);
        let desktop = Reply::json(200, &big).finish(Some("tauri://localhost"), Some("br"), true);
        assert_eq!(header(&desktop, "vary"), Some("Origin, Accept-Encoding"));
    }
}
