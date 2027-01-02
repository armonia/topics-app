//! The hub endpoints that used to live in the Node hub (:3360) and that the single service now answers too:
//! `/api/overview`, `/api/feedback` (GET and POST) and `/api/automations*`. Same JSON as server.mjs.
//! The feedback log, its validation and the delegation queue are hub-core's code (one copy, shared with `hub-core`).
//! What needs the automations model (the automations scheduler, launchd, cron scan) or the quota collectors is computed by the Node hub:
//! `--hub-upstream` points at it; without it the answers degrade (overview `{ok:false}`, automations 502), never 501.
use super::Sb;
use super::proxy::json_response;
use axum::body::Body;
use axum::http::{HeaderValue, Method, Response};
use bytes::Bytes;
use hub_core::{feedback, js, store, wire};
use serde_json::{Value, json};
use std::sync::Arc;

/// The queued task of a «change this automation» request when the configuration gives no text of its own.
/// `{key}`, `{note}` and `{id}` are filled in.
const DEFAULT_CHANGE_TASK: &str = "Automation «{key}»: the operator asked for a change. Their note: «{note}». Change it as asked. \
    When you are done, close the request: curl -s -X POST http://127.0.0.1:3360/api/feedback -H 'content-type: application/json' \
    -d '{\"kind\":\"resolve\",\"ref\":\"{id}\",\"commit\":\"<sha or changed file>\"}'. \
    If the automation changes id or system, also write {\"kind\":\"migration\",\"from\":\"{key}\",\"to\":\"<new key>\"}.";

/// Whether a path belongs to the hub endpoints (the origin guard and the router agree on this one list).
pub fn is_hub_path(path: &str) -> bool {
    path == "/api/overview" || path == "/api/reset-credits/use" || path.starts_with("/api/feedback") || path == "/api/automations" || path.starts_with("/api/automations/")
}

/// A browser page can POST to 127.0.0.1, but it adds its own Origin: only this machine's hub pages may write
/// (3360 as in server.mjs, plus the ports this service listens on). curl and the tray send no Origin.
pub fn origin_allowed(origin: &str, own_ports: &[u16]) -> bool {
    ["127.0.0.1", "localhost"].iter().any(|h| [3360u16].iter().chain(own_ports).any(|p| origin == format!("http://{h}:{p}")))
}

fn raw(status: u16, body: String) -> Response<Body> {
    let mut r = Response::new(Body::from(body));
    *r.status_mut() = axum::http::StatusCode::from_u16(status).unwrap_or(axum::http::StatusCode::BAD_GATEWAY);
    r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
    r
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

impl Sb {
    /// `None` = not a hub endpoint. The router in api.rs calls this before its own paths.
    pub async fn hub_api(self: &Arc<Sb>, method: &Method, path: &str, q: &str, body: &Bytes) -> Option<Response<Body>> {
        if !is_hub_path(path) {
            return None;
        }
        let url = if q.is_empty() { path.to_string() } else { format!("{path}?{q}") };
        Some(if path == "/api/overview" {
            self.overview().await
        } else if path.starts_with("/api/feedback") {
            self.feedback_api(method, &url, body).await
        } else {
            self.to_hub(method, &url, body, 30).await
        })
    }

    /// The quotas per account come from the collectors of the Node hub; a failure is a 200 `{ok:false}`, as in server.mjs.
    async fn overview(&self) -> Response<Body> {
        let Some(up) = &self.cfg.hub_upstream else { return json_response(200, json!({"ok": false, "error": "upstream non configurato"})) };
        match wire::get_raw(up, "/api/overview", 20).await {
            Ok((_, b)) => raw(200, b),
            Err(e) => json_response(200, json!({"ok": false, "error": e})),
        }
    }

    /// Whatever the service does not compute itself goes to the Node hub, status and body untouched.
    async fn to_hub(&self, method: &Method, url: &str, body: &Bytes, secs: u64) -> Response<Body> {
        let Some(up) = &self.cfg.hub_upstream else { return json_response(502, json!({"error": "upstream non configurato"})) };
        let r = if method == Method::POST { wire::post_raw(up, url, &String::from_utf8_lossy(body), secs).await } else { wire::get_raw(up, url, secs).await };
        match r {
            Ok((s, b)) => raw(s, b),
            Err(e) => json_response(502, json!({"error": e})),
        }
    }

    async fn feedback_api(&self, method: &Method, url: &str, body: &Bytes) -> Response<Body> {
        if method == Method::POST {
            let text = String::from_utf8_lossy(body).into_owned();
            let b = match js::parse_json(if text.trim().is_empty() { "{}" } else { &text }) {
                Ok(v) => v,
                Err(e) => return json_response(502, json!({"error": e.to_string()})),
            };
            let by = feedback::operator();
            let mut probe = json!({"by": by, "src": "hub"});
            if let (Some(p), Some(o)) = (probe.as_object_mut(), b.as_object()) {
                for (k, v) in o {
                    p.insert(k.clone(), v.clone());
                }
            }
            if let Some(err) = store::validate_feedback(&probe) {
                return json_response(400, json!({"error": err}));
            }
            let cambia = js::is_str(b.get("kind"), "vote") && js::is_str(b.get("v"), "cambia");
            // «cambia» also queues a change request, titled with the card of the automations model: the Node hub has it
            if cambia && self.cfg.hub_upstream.is_some() {
                return self.to_hub(method, url, body, 30).await;
            }
            let now = now_ms();
            let row = match store::append_feedback(&b, &self.cfg.feedback_dir, now, &by) {
                Ok(r) => r,
                Err(e) => return json_response(502, json!({"error": e})),
            };
            let mut queued = Value::Null;
            if cambia {
                // no model here: the title is the key, as in server.mjs when the model does not answer
                match self.change_request(&row, now) {
                    Ok(item) => queued = item,
                    Err(e) => return json_response(502, json!({"error": e})),
                }
            }
            return json_response(200, json!({"ok": true, "row": row, "queued": queued}));
        }
        // /[?&]open=1/ on the whole url, no end anchor: «open=10» matches too
        let open = url.contains("?open=1") || url.contains("&open=1");
        let items = feedback::open_items(&feedback::read_all(&self.cfg.feedback_dir));
        if open { json_response(200, Value::Array(items)) } else { json_response(200, json!({"open": items.len()})) }
    }

    /// «Da cambiare» passes to an agent: an entry in the queue with the note and how to close it (changeRequest in server.mjs).
    fn change_request(&self, row: &Value, now: f64) -> Result<Value, String> {
        let s = |k: &str| js::to_str(js::get(Some(row), k));
        let (key, note, id) = (s("key"), s("note"), s("id"));
        let cr = &self.cfg.change_request;
        let task = cr.task.as_deref().unwrap_or(DEFAULT_CHANGE_TASK).replace("{key}", &key).replace("{note}", &note).replace("{id}", &id);
        let home = &self.cfg.home;
        let dir = cr.dir_by_prefix.iter().find(|(p, _)| key.starts_with(p.as_str())).map(|(_, d)| d).or(cr.dir.as_ref())
            .map_or_else(|| home.clone(), |d| d.to_string_lossy().into_owned());
        let dir = dir.as_str();
        let env = store::EnqueueEnv { now, home, projects_dir: &self.cfg.projects_dir };
        store::enqueue(&json!({"task": task, "dir": dir, "project": "automazioni"}), &self.cfg.queue_file, &env)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sb::Config;

    #[test]
    fn hub_paths_and_origin_guard() {
        assert!(is_hub_path("/api/overview") && is_hub_path("/api/feedback") && is_hub_path("/api/automations/summary"));
        // spends a quota reset: the account port answers it too, and no foreign page may call it
        assert!(is_hub_path("/api/reset-credits/use"));
        assert!(!is_hub_path("/api/profiles") && !is_hub_path("/api/automationsx"));
        assert!(origin_allowed("http://127.0.0.1:3360", &[]) && origin_allowed("http://localhost:41000", &[41000]));
        assert!(!origin_allowed("http://evil.example", &[41000]) && !origin_allowed("http://127.0.0.1:41000", &[]));
    }

    #[tokio::test]
    async fn change_request_follows_the_configured_text_and_directory() {
        let dir = std::env::temp_dir().join(format!("hub-service-test-cr-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut cfg = Config::bench(&dir);
        let conf = hub_core::conf::Conf::with_config(&dir, json!({ "feedback": { "changeRequest": {
            "task": "change {key}: {note} ({id})", "dir": "~/work", "dirByPrefix": { "cron:": "/agents/home" } } } }));
        cfg.use_conf(&conf);
        let sb = Sb::open(cfg);
        let row = json!({"key": "cron:x", "note": "n1", "id": "i1"});
        let q = sb.change_request(&row, 0.0).unwrap();
        assert_eq!((q["task"].as_str(), q["dir"].as_str()), (Some("change cron:x: n1 (i1)"), Some("/agents/home")));
        let q = sb.change_request(&json!({"key": "job:y", "note": "n2", "id": "i2"}), 0.0).unwrap();
        assert_eq!(q["dir"].as_str(), Some(dir.join("work").to_str().unwrap()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn feedback_round_trip_and_queue_in_the_state_dir() {
        let dir = std::env::temp_dir().join(format!("hub-service-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sb = Sb::open(Config::bench(&dir));
        let body = |s: &str| Bytes::from(s.to_string());
        let json_of = |r: Response<Body>| async move { serde_json::from_slice::<Value>(&axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap()).unwrap() };
        let r = sb.hub_api(&Method::POST, "/api/feedback", "", &body(r#"{"kind":"vote","key":"cron:x","v":"cambia","note":"n"}"#)).await.unwrap();
        assert_eq!(r.status(), 200);
        let v = json_of(r).await;
        assert_eq!(v["queued"]["project"], "automazioni");
        assert!(dir.join("queue.json").exists());
        let open = json_of(sb.hub_api(&Method::GET, "/api/feedback", "open=1", &body("")).await.unwrap()).await;
        assert_eq!(open.as_array().map(Vec::len), Some(1));
        let bad = sb.hub_api(&Method::POST, "/api/feedback", "", &body(r#"{"kind":"nope"}"#)).await.unwrap();
        assert_eq!(bad.status(), 400);
        assert!(sb.hub_api(&Method::GET, "/api/profiles", "", &body("")).await.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
