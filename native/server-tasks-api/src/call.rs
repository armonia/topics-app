//! One request being answered: the values `createTasksRouter` closes over, and
//! the few JavaScript readings the handlers are written with.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use serde_json::{json, Map, Value};
use topics_server_core::js;

use crate::api::{Job, Reply, Request, TasksApi};
use crate::ports::{PortError, Ports};

/// `Ok(None)`: the router returned `null`.
pub(crate) type Routed = Result<Option<Reply>, PortError>;
pub(crate) type Params = HashMap<&'static str, String>;

pub(crate) struct Call<'a> {
    pub api: &'a TasksApi,
    pub ports: Arc<dyn Ports>,
    pub req: &'a Request,
    pub after: Vec<Job>,
    body: Option<Value>,
    constants: Arc<OnceLock<Value>>,
}

impl<'a> Call<'a> {
    pub fn new(api: &'a TasksApi, req: &'a Request) -> Self {
        Self { api, ports: api.ports.clone(), req, after: Vec::new(), body: None, constants: Arc::default() }
    }

    /// A constant of `shared/*`, by its TS name.
    pub fn constant(&self, name: &str) -> Result<Value, PortError> {
        if self.constants.get().is_none() {
            let all = self.ports.constants()?;
            let _ = self.constants.set(all);
        }
        Ok(self.constants.get().and_then(|c| c.get(name)).cloned().unwrap_or(Value::Null))
    }

    pub fn text(&self, name: &str) -> Result<String, PortError> {
        Ok(self.constant(name)?.as_str().unwrap_or_default().to_string())
    }

    /// `await readJSON(req)`: `null` for a body that is not JSON. Parsed once.
    pub fn body(&mut self) -> Value {
        self.body.get_or_insert_with(|| serde_json::from_slice(&self.req.body).unwrap_or(Value::Null)).clone()
    }

    /// The card references of the body rewritten in full (`tasks-card-refs.ts`).
    pub fn set_body(&mut self, body: Value) {
        self.body = Some(body);
    }

    pub fn has(&self, door: &str) -> Result<bool, PortError> {
        Ok(truthy(&self.ports.host_has(json!(door))?))
    }

    pub fn broadcast(&self, frame: Value) -> Result<(), PortError> {
        self.ports.broadcast(frame).map(drop)
    }

    pub fn task_updated(&self, project_id: &str, task: Value) -> Result<(), PortError> {
        self.broadcast(event("task:updated", project_id, task))
    }

    /// `svc.get(id, {projectId})`; `None` for no such card.
    pub fn get(&self, task_id: &str, project_id: Option<&str>) -> Result<Option<Value>, PortError> {
        let got = self.ports.svc_get(json!(task_id), json!(project_id))?;
        Ok((!got.is_null()).then_some(got))
    }

    /// `svc.get(...)?.task`.
    pub fn task(&self, task_id: &str, project_id: Option<&str>) -> Result<Option<Value>, PortError> {
        Ok(self.get(task_id, project_id)?.and_then(|got| got.get("task").cloned()).filter(|t| !t.is_null()))
    }

    pub fn comment(&self, input: Value) -> Result<Value, PortError> {
        self.ports.svc_add_comment(input)
    }

    /// `listProjectDirs?.() ?? []`, best effort.
    pub fn project_dirs(&self) -> Vec<String> {
        self.ports.list_project_dirs().map(|v| strings(&v)).unwrap_or_default()
    }

    pub fn project_id_for(&self, path: &str) -> Result<String, PortError> {
        Ok(string(&self.ports.project_id_for_path(json!(path))?))
    }

    /// The first known folder whose board is this one.
    pub fn dir_of_board(&self, project_id: &str) -> Result<Option<String>, PortError> {
        for dir in self.project_dirs() {
            if self.project_id_for(&dir)? == project_id {
                return Ok(Some(dir));
            }
        }
        Ok(None)
    }

    pub fn headers(&self) -> Value {
        Value::Object(self.req.headers.iter().map(|(k, _)| (k.to_ascii_lowercase(), json!(self.req.header(k)))).collect())
    }

    pub fn fail(&self, error: &PortError) -> Reply {
        crate::guards::fail_in(self, error)
    }

    /// `try { ... } catch (e) { return fail(e); }`.
    pub fn tried(&mut self, run: impl FnOnce(&mut Self) -> Routed) -> Routed {
        match run(self) {
            Ok(answer) => Ok(answer),
            Err(error) => Ok(Some(self.fail(&error))),
        }
    }

    /// A job Bun starts with `void`: runs after the reply, its failure ignored.
    pub fn later(&mut self, job: impl FnOnce(&Detached) + Send + 'static) {
        let detached = Detached { ports: self.ports.clone() };
        self.after.push(Box::new(move || job(&detached)));
    }
}

/// What a background job keeps of the router.
pub(crate) struct Detached {
    pub ports: Arc<dyn Ports>,
}

pub(crate) fn event(kind: &str, project_id: &str, task: Value) -> Value {
    let mut frame = json!({ "type": kind, "projectId": project_id });
    if !task.is_null() {
        frame["task"] = task;
    }
    frame
}

// ── Replies ──

/// `ctx.json(data, status)`.
pub(crate) fn reply(data: &Value, status: u16) -> Reply {
    reply_text(js::stringify(data), status)
}

/// [`reply`] for a body already written as JSON.
pub(crate) fn reply_text(body: String, status: u16) -> Reply {
    Reply {
        status,
        headers: vec![("Content-Type".into(), "application/json".into()), ("Cache-Control".into(), "no-store".into())],
        body: body.into_bytes(),
    }
}

/// `conditionalJson`: the answer carries the `ETag` of its body, and a caller
/// that already holds that body gets an empty 304.
pub(crate) fn revalidate(call: &Call, mut answer: Reply) -> Reply {
    let tag = topics_server_core::etag::tag(&answer.body);
    if call.req.header("if-none-match").as_deref() == Some(&tag) {
        answer.status = 304;
        answer.body.clear();
    }
    answer.headers.push(("ETag".into(), tag));
    answer.headers.push(("Access-Control-Expose-Headers".into(), "ETag".into()));
    answer
}

pub(crate) fn ok(data: Value) -> Routed {
    Ok(Some(reply(&data, 200)))
}

pub(crate) fn status(code: u16, data: Value) -> Routed {
    Ok(Some(reply(&data, code)))
}

/// `json({error, code}, status)`.
pub(crate) fn refuse(code: u16, error: &str, name: &str) -> Routed {
    status(code, json!({ "error": error, "code": name }))
}

pub(crate) fn not_found(what: &str) -> Routed {
    refuse(404, what, "not_found")
}

pub(crate) fn task_not_found() -> Routed {
    not_found("task not found")
}

// ── JavaScript readings ──

pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `value?.[key]` when it is a string.
pub(crate) fn str_of<'v>(value: &'v Value, key: &str) -> Option<&'v str> {
    value.get(key).and_then(Value::as_str)
}

pub(crate) fn string(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_string()
}

pub(crate) fn field(value: &Value, key: &str) -> String {
    str_of(value, key).unwrap_or_default().to_string()
}

pub(crate) fn flag(value: &Value, key: &str) -> Option<bool> {
    value.get(key).and_then(Value::as_bool)
}

pub(crate) fn number_of<'v>(value: &'v Value, key: &str) -> Option<&'v Value> {
    value.get(key).filter(|v| v.is_number())
}

pub(crate) fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default()
}

/// `a ?? b` over two keys of a body.
pub(crate) fn either<'v>(value: &'v Value, first: &str, second: &str) -> Option<&'v Value> {
    value.get(first).filter(|v| !v.is_null()).or_else(|| value.get(second))
}

/// An object literal where `None` is `undefined`.
pub(crate) fn object<const N: usize>(entries: [(&str, Option<Value>); N]) -> Value {
    Value::Object(entries.into_iter().filter_map(|(k, v)| Some((k.to_string(), v?))).collect::<Map<_, _>>())
}

/// `{...base, ...extra}`.
pub(crate) fn spread(base: &Value, extra: Value) -> Value {
    let mut out = base.as_object().cloned().unwrap_or_default();
    if let Value::Object(extra) = extra {
        out.extend(extra);
    }
    Value::Object(out)
}

/// `.length` of a string: UTF-16 units.
pub(crate) fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(0, n)` in UTF-16 units; a pair cut in half is dropped.
pub(crate) fn utf16_head(text: &str, n: usize) -> String {
    let mut used = 0;
    text.chars().take_while(|c| {
        used += c.len_utf16();
        used <= n
    })
    .collect()
}

/// `text.slice(-n)`.
pub(crate) fn utf16_tail(text: &str, n: usize) -> String {
    let mut skip = utf16_len(text).saturating_sub(n);
    text.chars().skip_while(|c| {
        let cut = skip > 0;
        skip = skip.saturating_sub(c.len_utf16());
        cut
    })
    .collect()
}

pub(crate) fn decode_component(text: &str) -> Result<String, PortError> {
    let bad = || PortError { name: "URIError".into(), message: "URI error".into(), ..PortError::default() };
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'%' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let hex = bytes.get(i + 1..i + 3).filter(|h| h.iter().all(u8::is_ascii_hexdigit)).ok_or_else(bad)?;
        let hex = std::str::from_utf8(hex).map_err(|_| bad())?;
        out.push(u8::from_str_radix(hex, 16).map_err(|_| bad())?);
        i += 3;
    }
    String::from_utf8(out).map_err(|_| bad())
}

pub(crate) fn encode_component(text: &str) -> String {
    text.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// `matchRoute` of `server/utils.ts`: same number of segments, `:name` decoded.
pub(crate) fn match_route(path: &str, pattern: &'static str) -> Result<Option<Params>, PortError> {
    let (parts, wanted): (Vec<&str>, Vec<&'static str>) = (path.split('/').collect(), pattern.split('/').collect());
    if parts.len() != wanted.len() {
        return Ok(None);
    }
    let mut params = Params::new();
    for (part, want) in parts.into_iter().zip(wanted) {
        match want.strip_prefix(':') {
            Some(name) => {
                params.insert(name, decode_component(part)?);
            }
            None if want != part => return Ok(None),
            None => {}
        }
    }
    Ok(Some(params))
}

/// `route!("/api/x/:id")`: the params when the path matches.
pub(crate) fn param<'p>(params: &'p Params, name: &str) -> &'p str {
    params.get(name).map(String::as_str).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_match_and_decode_as_match_route_does() {
        let found = match_route("/api/boards/a%20b/tasks", "/api/boards/:projectId/tasks").unwrap().unwrap();
        assert_eq!(param(&found, "projectId"), "a b");
        assert!(match_route("/api/boards/a/tasks/", "/api/boards/:projectId/tasks").unwrap().is_none());
        for broken in ["%zz", "%2", "%ff", "%+1"] {
            assert_eq!(decode_component(broken).unwrap_err().name, "URIError", "{broken}");
        }
        assert_eq!(encode_component("a b/é"), "a%20b%2F%C3%A9");
    }

    #[test]
    fn strings_are_cut_in_utf16_units() {
        assert_eq!(utf16_head("a😀b", 2), "a");
        assert_eq!(utf16_head("a😀b", 3), "a😀");
        assert_eq!(utf16_tail("a😀b", 2), "b");
        assert_eq!(utf16_len("a😀b"), 4);
    }
}
