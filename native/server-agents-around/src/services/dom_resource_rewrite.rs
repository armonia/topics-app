//! Resource URLs in the DOM co-browse mirror that the VIEWER cannot reach
//! (`server/lib/dom-resource-rewrite.ts`).

use std::sync::OnceLock;

use base64::Engine;
use hmac::{Hmac, Mac};
use regex::Regex;
use serde_json::{Map, Value};
use sha2::Sha256;
use url::Url;

use super::js;

const SOURCE_TAGS: [&str; 7] = ["img", "source", "video", "audio", "track", "input", "image"];

fn token_key() -> &'static [u8; 32] {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut key = [0u8; 32];
        // No randomness means no token anyone could be given.
        getrandom::fill(&mut key).expect("the system random source");
        key
    })
}

pub fn dom_resource_token(ctx_id: &str) -> String {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(token_key()).expect("HMAC takes any key length");
    mac.update(ctx_id.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

pub fn has_dom_resource_token(ctx_id: &str, token: Option<&str>) -> bool {
    let Some(token) = token.filter(|t| !t.is_empty()) else { return false };
    crate::services::mac_bridge::same_secret(dom_resource_token(ctx_id).as_bytes(), token.as_bytes())
}

/// True for hosts that only resolve on this machine or its LAN.
pub fn is_viewer_unreachable_host(host: &str) -> bool {
    let h = host.strip_prefix('[').unwrap_or(host);
    let h = h.strip_suffix(']').unwrap_or(h).to_lowercase();
    if h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h == "::1" || h == "0.0.0.0" {
        return true;
    }
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() != 4 || !parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    let a: f64 = parts[0].parse().unwrap_or(f64::NAN);
    let b: f64 = parts[1].parse().unwrap_or(f64::NAN);
    a == 127.0 || a == 10.0 || (a == 192.0 && b == 168.0) || (a == 172.0 && (16.0..=31.0).contains(&b))
}

pub fn routed_resource_url(ctx_id: &str, url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    if !is_viewer_unreachable_host(parsed.host_str().unwrap_or_default()) {
        return None;
    }
    Some(format!(
        "/api/browser/resource?ctx={}&u={}&token={}",
        js::encode_uri_component(ctx_id),
        js::encode_uri_component(url),
        js::encode_uri_component(&dom_resource_token(ctx_id)),
    ))
}

fn rewrite_one(ctx_id: &str, url: &str) -> String {
    routed_resource_url(ctx_id, js::trim(url)).unwrap_or_else(|| url.to_owned())
}

fn rewrite_source_set(ctx_id: &str, value: &str) -> String {
    let parts: Vec<String> = value
        .split(',')
        .map(|part| {
            let mut words = js::trim(part).split(js::is_space).filter(|w| !w.is_empty());
            match words.next() {
                Some(u) => std::iter::once(rewrite_one(ctx_id, u)).chain(words.map(str::to_owned)).collect::<Vec<_>>().join(" "),
                None => part.to_owned(),
            }
        })
        .collect();
    parts.join(", ")
}

fn rewrite_css_urls(ctx_id: &str, css: &str) -> String {
    static URLS: OnceLock<Regex> = OnceLock::new();
    let re = URLS.get_or_init(|| {
        let ws = js::WS;
        Regex::new(&format!(r#"url\([{ws}]*(?:'([^'")]+)'|"([^'")]+)"|([^'")]+))[{ws}]*\)"#)).expect("a fixed pattern")
    });
    re.replace_all(css, |c: &regex::Captures| {
        let (quote, url) = match (c.get(1), c.get(2), c.get(3)) {
            (Some(u), _, _) => ("'", u.as_str()),
            (_, Some(u), _) => ("\"", u.as_str()),
            (_, _, u) => ("", u.map_or("", |u| u.as_str())),
        };
        match routed_resource_url(ctx_id, url) {
            Some(next) => format!("url({quote}{next}{quote})"),
            None => c[0].to_owned(),
        }
    })
    .into_owned()
}

/// `String(value ?? "")`.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.as_f64().map(js::number_text).unwrap_or_default(),
        Some(Value::Array(a)) => a.iter().map(|v| js_string(Some(v))).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

fn loads_url(tag: Option<&str>, name: &str, attrs: &Map<String, Value>) -> bool {
    let Some(tag) = tag else { return matches!(name, "src" | "poster" | "href") };
    match name {
        "src" => SOURCE_TAGS.contains(&tag),
        "poster" => tag == "video",
        "href" => {
            tag == "image"
                || (tag == "link"
                    && js_string(attrs.get("rel"))
                        .to_ascii_lowercase()
                        .split(js::is_space)
                        .any(|w| matches!(w, "icon" | "apple-touch-icon" | "stylesheet")))
        }
        _ => false,
    }
}

fn rewrite_attributes(ctx_id: &str, tag: Option<&str>, attrs: &mut Map<String, Value>) {
    let names: Vec<String> = attrs.keys().cloned().collect();
    for name in names {
        let Some(value) = attrs.get(&name).and_then(Value::as_str) else { continue };
        let next = if loads_url(tag, &name, attrs) {
            rewrite_one(ctx_id, value)
        } else if name == "srcset" {
            rewrite_source_set(ctx_id, value)
        } else if name == "style" || name == "_cssText" {
            rewrite_css_urls(ctx_id, value)
        } else {
            continue;
        };
        attrs.insert(name, Value::String(next));
    }
}

fn walk(ctx_id: &str, node: Option<&mut Value>, parent_tag: Option<&str>) {
    let Some(node) = node.and_then(Value::as_object_mut) else { return };
    let kind = node.get("type").and_then(Value::as_f64);
    let tag = node.get("tagName").and_then(Value::as_str).map(str::to_owned);
    if kind == Some(2.0) {
        if let Some(attrs) = node.get_mut("attributes").and_then(Value::as_object_mut) {
            rewrite_attributes(ctx_id, tag.as_deref(), attrs);
        }
    }
    if kind == Some(3.0) && parent_tag == Some("style") {
        if let Some(Value::String(text)) = node.get_mut("textContent") {
            *text = rewrite_css_urls(ctx_id, text);
        }
    }
    if let Some(children) = node.get_mut("childNodes").and_then(Value::as_array_mut) {
        for child in children {
            walk(ctx_id, Some(child), tag.as_deref());
        }
    }
}

/// Rewrite one rrweb event in place.
pub fn rewrite_dom_event_resources(ctx_id: &str, event: &mut Value) {
    let kind = event.get("type").and_then(Value::as_f64);
    let Some(data) = event.get_mut("data") else { return };
    if kind == Some(2.0) {
        walk(ctx_id, data.get_mut("node"), None);
    } else if kind == Some(3.0) && data.get("source").and_then(Value::as_f64) == Some(0.0) {
        if let Some(adds) = data.get_mut("adds").and_then(Value::as_array_mut) {
            for add in adds {
                walk(ctx_id, add.get_mut("node"), None);
            }
        }
        if let Some(changes) = data.get_mut("attributes").and_then(Value::as_array_mut) {
            for change in changes {
                if let Some(attrs) = change.get_mut("attributes").and_then(Value::as_object_mut) {
                    rewrite_attributes(ctx_id, None, attrs);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_unreachable_hosts_are_routed() {
        assert!(routed_resource_url("c", "http://localhost:3535/a.png").is_some_and(|u| u.contains("&u=http%3A%2F%2Flocalhost")));
        assert!(routed_resource_url("c", "https://example.com/a.png").is_none());
        assert!(has_dom_resource_token("c", Some(&dom_resource_token("c"))));
        assert!(!has_dom_resource_token("d", Some(&dom_resource_token("c"))));
    }

    #[test]
    fn a_snapshot_is_rewritten_where_the_mirror_loads() {
        let mut event = json!({"type":2,"data":{"node":{"type":2,"tagName":"div","childNodes":[
            {"type":2,"tagName":"img","attributes":{"src":"http://10.0.0.1/a.png","srcset":"http://10.0.0.1/a 2x, https://x.it/b 1x"}},
            {"type":2,"tagName":"script","attributes":{"src":"http://10.0.0.1/s.js"}},
            {"type":2,"tagName":"style","childNodes":[{"type":3,"textContent":"a{b:url('http://10.0.0.1/c')}"}]}]}}});
        rewrite_dom_event_resources("c", &mut event);
        let kids = &event["data"]["node"]["childNodes"];
        assert!(kids[0]["attributes"]["src"].as_str().is_some_and(|s| s.starts_with("/api/browser/resource?")));
        assert!(kids[0]["attributes"]["srcset"].as_str().is_some_and(|s| s.ends_with(", https://x.it/b 1x")));
        assert_eq!(kids[1]["attributes"]["src"], "http://10.0.0.1/s.js");
        assert!(kids[2]["childNodes"][0]["textContent"].as_str().is_some_and(|s| s.starts_with("a{b:url('/api/")));
    }
}
