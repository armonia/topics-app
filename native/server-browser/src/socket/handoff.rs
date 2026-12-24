//! One cookie drawer between the desktop pane's WKWebView and the shared
//! session (`server/browser-session-handoff.ts`), in both directions.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::delegate::Delegates;
use crate::cdp::lock;
use crate::state::StateStore;

/// This sits before the first frame of a phone: a signed-out pane now beats a black one.
pub const HANDOFF_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, PartialEq)]
pub enum Handoff {
    Done { cookies: u64, origins: u64 },
    Skipped(&'static str, Option<String>),
}

fn cookie_key(c: &Value) -> String {
    let part = |k: &str| c[k].as_str().map(str::to_owned).unwrap_or_else(|| c[k].to_string());
    format!("{}\u{0}{}\u{0}{}", part("domain"), part("path"), part("name"))
}

/// `mergeStorageState`: fills holes, never replaces what `base` holds.
pub fn merge_storage_state(base: &Value, extra: &Value) -> Value {
    let list = |v: &Value, k: &str| v[k].as_array().cloned().unwrap_or_default();
    let mut cookies: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for c in list(base, "cookies").into_iter().chain(list(extra, "cookies")) {
        if c["name"].is_string() && seen.insert(cookie_key(&c)) {
            cookies.push(c);
        }
    }
    let mut origins: Vec<Map<String, Value>> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for o in list(base, "origins").into_iter().chain(list(extra, "origins")) {
        let (Some(origin), Some(object), Some(local)) = (o["origin"].as_str().filter(|s| !s.is_empty()), o.as_object(), o["localStorage"].as_array()) else { continue };
        let Some(&index) = at.get(origin) else {
            at.insert(origin.to_owned(), origins.len());
            origins.push(object.clone());
            continue;
        };
        let Some(prev) = origins.get_mut(index) else { continue };
        let mut merged = prev.get("localStorage").and_then(Value::as_array).cloned().unwrap_or_default();
        for kv in local {
            if kv["name"].is_string() && !merged.iter().any(|e| e["name"] == kv["name"]) {
                merged.push(kv.clone());
            }
        }
        // What is already known wins; fields only the newcomer has (IndexedDB) are kept.
        let mut next = object.clone();
        next.extend(prev.clone());
        next.insert("localStorage".into(), merged.into());
        *prev = next;
    }
    json!({ "cookies": cookies, "origins": origins })
}

async fn ask(delegates: &Delegates, context: &str, tool: &str, args: Value) -> Value {
    tokio::time::timeout(HANDOFF_TIMEOUT, delegates.delegate_op(context, tool, args)).await.unwrap_or_else(|_| json!({ "error": "handoff timeout" }))
}

fn failure(raw: &Value, other: &'static str) -> Option<Handoff> {
    let error = raw.as_object()?.get("error")?;
    let error = error.as_str().map(str::to_owned).unwrap_or_else(|| error.to_string());
    let kind = if error.to_ascii_lowercase().contains("timeout") { "timeout" } else { other };
    Some(Handoff::Skipped(kind, Some(error)))
}

/// Native -> shared, before the server's context is created.
pub async fn seed_shared_from_native(delegates: &Delegates, store: &StateStore, context: &str) -> Handoff {
    if !delegates.is_delegated(context) {
        return Handoff::Skipped("no-native-pane", None);
    }
    let raw = ask(delegates, context, "browser_save_state", json!({})).await;
    if let Some(failed) = failure(&raw, "export-failed") {
        return failed;
    }
    if !raw.is_object() {
        return Handoff::Skipped("export-failed", Some("malformed state from the native pane".into()));
    }
    let empty = |k: &str| raw[k].as_array().is_none_or(Vec::is_empty);
    // Writing emptiness over a good login would be the very logout this removes.
    if empty("cookies") && empty("origins") {
        return Handoff::Skipped("empty", None);
    }
    let base = store.load_storage_state(context).unwrap_or_else(|| json!({ "cookies": [], "origins": [] }));
    let merged = merge_storage_state(&base, &raw);
    if let Err(e) = store.save_storage_state(context, &merged) {
        return Handoff::Skipped("export-failed", Some(e.to_string()));
    }
    let count = |k: &str| merged[k].as_array().map_or(0, |a| a.len() as u64);
    Handoff::Done { cookies: count("cookies"), origins: count("origins") }
}

/// Shared -> native, cookies only, when the pane registers: never the same jar twice.
#[derive(Default)]
pub struct Laid(Mutex<HashMap<String, String>>);

pub async fn seed_native_from_shared(delegates: &Delegates, store: &StateStore, laid: &Laid, context: &str) -> Handoff {
    if !delegates.is_delegated(context) {
        return Handoff::Skipped("no-native-pane", None);
    }
    let cookies = store.load_storage_state(context).and_then(|s| s["cookies"].as_array().cloned()).unwrap_or_default();
    if cookies.is_empty() {
        return Handoff::Skipped("empty", None);
    }
    let mut rows: Vec<String> = cookies.iter().map(|c| json!([c["name"], c["domain"], c["path"], c["value"]]).to_string()).collect();
    rows.sort();
    let print = rows.join("\n");
    if lock(&laid.0).get(context) == Some(&print) {
        return Handoff::Skipped("unchanged", None);
    }
    let count = cookies.len() as u64;
    let raw = ask(delegates, context, "browser_load_state", json!({ "state": { "cookies": cookies, "origins": [] } })).await;
    // Failed: not remembered, so the next registration tries again.
    if let Some(failed) = failure(&raw, "apply-failed") {
        return failed;
    }
    lock(&laid.0).insert(context.to_owned(), print);
    Handoff::Done { cookies: raw["cookies"].as_u64().unwrap_or(count), origins: 0 }
}
