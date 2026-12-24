//! `gh api -i` answers: the status line and ETag, the slimmed body, and the
//! cache that makes an unchanged answer free (a 304 costs no quota).

use std::collections::VecDeque;
use std::sync::{LazyLock, Mutex};

use regex::Regex;
use serde_json::{Map, Value};
use topics_server_core::js::stringify;

use super::js;
use super::spawn::{argv, Spawn, Spawned, CALL_TIMEOUT_MS};
use crate::ports::ci::Got;

pub const ETAG_CACHE_MAX: usize = 500;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Included {
    pub status: i64,
    pub etag: Option<String>,
    pub body: String,
}

/// Splits `gh api -i` output into status, ETag and body.
pub fn split_included(out: &str) -> Included {
    static STATUS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^HTTP/\S+\s+([0-9]{3})").expect("static pattern"));
    static ETAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?im)^etag:\s*(.+)$").expect("static pattern"));
    let text = out.replace("\r\n", "\n");
    let (head, body) = text.split_once("\n\n").unwrap_or((&text, ""));
    Included {
        status: STATUS.captures(head).and_then(|m| m[1].parse().ok()).unwrap_or(0),
        etag: ETAG.captures(head).map(|m| js::trim(&m[1]).to_string()),
        body: body.to_string(),
    }
}

/// The cached copy keeps what the readers look at: nested objects of each listed
/// run or job are dropped, steps keep name, status and conclusion.
pub fn slim_body(body: &str) -> String {
    let Ok(Value::Object(mut page)) = serde_json::from_str::<Value>(body) else { return body.to_string() };
    for field in ["workflow_runs", "jobs"] {
        if let Some(Value::Array(items)) = page.get_mut(field) {
            items.iter_mut().for_each(slim_item);
        }
    }
    stringify(&Value::Object(page))
}

fn slim_item(item: &mut Value) {
    if let Value::Array(entries) = item {
        // Bun reads an array as an object with numeric keys.
        let map: Map<String, Value> = std::mem::take(entries).into_iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect();
        *item = Value::Object(map);
    }
    let Value::Object(fields) = item else { return };
    fields.retain(|name, value| !value.is_object() || (name == "steps" && value.is_array()));
    if let Some(Value::Array(steps)) = fields.get_mut("steps") {
        for step in steps {
            let kept = ["name", "status", "conclusion"].iter().filter_map(|k| Some(((*k).to_string(), step.get(*k)?.clone()))).collect();
            *step = Value::Object(kept);
        }
    }
}

struct Cached {
    path: String,
    etag: String,
    body: String,
}

/// Oldest first.
static CACHE: Mutex<VecDeque<Cached>> = Mutex::new(VecDeque::new());

/// `gh api <path>` with If-None-Match: a 304 answers the cached body.
pub async fn conditional_api(path: &str, cwd: &str, run: &dyn Spawn) -> Spawned {
    let cached = {
        let cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
        cache.iter().find(|c| c.path == path).map(|c| (c.etag.clone(), c.body.clone()))
    };
    let mut call = argv(&["gh", "api", "-i", path]);
    if let Some((etag, _)) = &cached {
        call.extend(["-H".to_string(), format!("If-None-Match: {etag}")]);
    }
    let r = run.run(&call, cwd, CALL_TIMEOUT_MS).await;
    let included = split_included(&r.out);
    if let Some((_, body)) = cached.filter(|_| included.status == 304) {
        return Spawned { code: 0, out: body, err: String::new() };
    }
    if r.code != 0 {
        return Spawned { out: included.body, ..r };
    }
    let slim = slim_body(&included.body);
    if let Some(etag) = included.etag.filter(|e| !e.is_empty()) {
        let mut cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
        cache.retain(|c| c.path != path);
        cache.push_back(Cached { path: path.to_string(), etag, body: slim.clone() });
        if cache.len() > ETAG_CACHE_MAX {
            cache.pop_front();
        }
    }
    Spawned { code: 0, out: slim, err: r.err }
}

/// The array under `field` of a GitHub answer. `gh api` can exit 0 with a body
/// that has none: that is a failed read, not an empty list.
pub fn list_field(out: &str, field: &str) -> Got<Vec<Value>> {
    match serde_json::from_str::<Value>(out).map_err(|e| e.to_string())?.get_mut(field).map(Value::take) {
        Some(Value::Array(items)) => Ok(items),
        _ => Err(format!("no \"{field}\" array in the answer")),
    }
}
