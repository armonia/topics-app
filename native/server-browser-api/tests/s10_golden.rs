//! Every case of `tests/contract/slices/s10.ts` against the golden recorded from
//! Bun, with a browser that cannot start and the fake Mac panes of the contract.
//! `s10-cases.json` is the dump of those cases.

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_browser_api::engine::{Ariasnapshot, ForgetResult, Result, ShotOptions};
use topics_server_browser_api::snapshot::Snapshot;
use topics_server_browser_api::{handle_stateful, stateless, BrowserEngine, Deps, DomResources, FramingProbe, NativePanes, Reply, Request, Resource, ToolCaches, Vision};

const HOSTED: &str = "contract-host";
const SILENT: &str = "contract-host-silent";
const DELEGATED: &str = "task-contract";

/// The stub Chromium that exits at once. Saved sessions are files, as in the service.
struct NoBrowser {
    states: std::path::PathBuf,
}

fn down<T>() -> Result<T> {
    Err("browser cannot start".into())
}

fn silo(text: &str) -> String {
    let host = url::Url::parse(text).ok().and_then(|u| u.host_str().map(str::to_string));
    host.unwrap_or_else(|| text.trim_start_matches('.').to_string())
}

impl NoBrowser {
    fn state(&self, id: &str) -> Value {
        std::fs::read(self.states.join(id).join("storage.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
    }
}

#[async_trait]
impl BrowserEngine for NoBrowser {
    fn is_launched(&self) -> bool {
        false
    }
    fn list_contexts(&self) -> Vec<Value> {
        Vec::new()
    }
    fn engine_info(&self) -> Value {
        json!({ "enabled": true })
    }
    fn url_of(&self, _: &str) -> Option<Value> {
        None
    }
    fn console_messages(&self, _: &str) -> Value {
        json!([])
    }
    fn network_entries(&self, _: &str) -> Vec<Value> {
        Vec::new()
    }
    fn last_dialog(&self, _: &str) -> Option<Value> {
        None
    }
    fn broadcast_agent_active(&self, _: &str, _: bool) {}
    fn set_agent_action(&self, _: &str, _: &str) {}
    fn release_engine(&self, _: &str) {}
    async fn navigate(&self, _: &str, target: &str) -> Result<Value> {
        let scheme = url::Url::parse(target).map(|u| format!("{}:", u.scheme())).unwrap_or_default();
        if !["http:", "https:", "about:", "data:"].contains(&scheme.as_str()) {
            return Err(format!("navigate: scheme \"{scheme}\" not allowed (http, https, about, data)"));
        }
        down()
    }
    async fn go_back(&self, _: &str) -> Result<Value> {
        down()
    }
    async fn go_forward(&self, _: &str) -> Result<Value> {
        down()
    }
    async fn reload(&self, _: &str) -> Result<()> {
        down()
    }
    async fn click(&self, _: &str, _: &Value, _: &Value, _: &Value, _: &Value) -> Result<()> {
        down()
    }
    async fn click_selector(&self, _: &str, _: &Value, _: &Value) -> Result<()> {
        down()
    }
    async fn fill_selector(&self, _: &str, _: &Value, _: &Value) -> Result<()> {
        down()
    }
    async fn type_text(&self, _: &str, _: &Value) -> Result<()> {
        down()
    }
    async fn keypress(&self, _: &str, _: &Value) -> Result<()> {
        down()
    }
    async fn scroll(&self, _: &str, _: &Value, _: &Value, _: &Value, _: &Value) -> Result<()> {
        down()
    }
    async fn hover(&self, _: &str, _: &Value, _: &Value) -> Result<()> {
        down()
    }
    async fn resize(&self, _: &str, _: &Value, _: &Value) -> Result<()> {
        down()
    }
    async fn evaluate(&self, _: &str, _: &Value) -> Result<Value> {
        down()
    }
    async fn screenshot(&self, _: &str, _: ShotOptions) -> Result<Vec<u8>> {
        down()
    }
    async fn accessibility_snapshot(&self, _: &str) -> Result<Ariasnapshot> {
        down()
    }
    // No context is open: nothing to save or load.
    async fn save_cookies(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn load_cookies(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn destroy_context(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn site_data_records(&self, id: &str) -> Result<Value> {
        let state = self.state(id);
        let mut records: std::collections::BTreeMap<String, &str> = Default::default();
        for cookie in state["cookies"].as_array().into_iter().flatten() {
            records.insert(silo(cookie["domain"].as_str().unwrap_or("")), "cookies");
        }
        for origin in state["origins"].as_array().into_iter().flatten() {
            records.insert(silo(origin["origin"].as_str().unwrap_or("")), "localStorage");
        }
        let records: Vec<Value> = records.into_iter().map(|(name, kind)| json!({ "displayName": name, "types": [kind] })).collect();
        Ok(json!({ "supported": true, "records": records }))
    }
    async fn forget_site(&self, id: &str, names: &[String]) -> Result<ForgetResult> {
        let mut state = self.state(id);
        let mut removed = 0;
        for (key, field) in [("cookies", "domain"), ("origins", "origin")] {
            if let Some(items) = state[key].as_array_mut() {
                let before = items.len();
                items.retain(|item| !names.contains(&silo(item[field].as_str().unwrap_or(""))));
                removed += u64::from(items.len() < before);
            }
        }
        std::fs::write(self.states.join(id).join("storage.json"), state.to_string()).map_err(|e| e.to_string())?;
        Ok(ForgetResult { supported: true, removed, error: None })
    }
    async fn element_at_point(&self, _: &str, _: f64, _: f64) -> Result<Option<Value>> {
        Ok(None)
    }
    async fn describe_element_at_point(&self, _: &str, _: f64, _: f64, _: bool) -> Result<Option<Value>> {
        Ok(None)
    }
    async fn fetch_resource(&self, _: &str, _: &str) -> Result<Option<Resource>> {
        Ok(None)
    }
    async fn snapshot(&self, _: &str, _: f64) -> Result<Snapshot> {
        down()
    }
    async fn act_by_ref(&self, _: &str, _: f64, _: &str, _: Option<&str>, _: Option<&str>, _: Option<&str>) -> Result<()> {
        down()
    }
    async fn get_text(&self, _: &str, _: Option<f64>, _: Option<f64>) -> Result<Value> {
        down()
    }
    async fn extract_fields(&self, _: &str, _: &Value) -> Result<Value> {
        down()
    }
    async fn eval_expression(&self, _: &str, _: &str) -> Result<Value> {
        down()
    }
    async fn dispatch_input(&self, _: &str, _: &str, _: Value) -> Result<()> {
        down()
    }
    async fn annotated_screenshot(&self, _: &str, _: f64) -> Result<String> {
        down()
    }
    async fn viewport(&self, _: &str) -> Result<Value> {
        down()
    }
    async fn settle(&self, _: &str) {}
    async fn export_storage_state(&self, _: &str) -> Result<Value> {
        down()
    }
    async fn import_storage_state(&self, _: &str, _: &Value) -> Result<Value> {
        down()
    }
}

/// No case reaches the provider: the browser fails first.
struct NoVision;

#[async_trait]
impl Vision for NoVision {
    fn reset(&self, _: &str) {}
    async fn describe_image(&self, _: &str, _: &str, _: Option<&str>) -> Result<Value> {
        down()
    }
    async fn point_object(&self, _: &str, _: &str, _: &str, _: &Value) -> Result<Value> {
        down()
    }
}

impl DomResources for NoVision {
    fn is_routable(&self, _: &str, _: &str) -> bool {
        false
    }
    fn has_token(&self, _: &str, _: Option<&str>) -> bool {
        false
    }
}

struct Panes {
    pages: Mutex<HashMap<String, Value>>,
}

#[async_trait]
impl NativePanes for Panes {
    fn viewer_count(&self, _: &str) -> u64 {
        0
    }
    fn is_hosting(&self, id: &str) -> bool {
        id == HOSTED || id == SILENT
    }
    fn hosted_page(&self, id: &str) -> Option<Value> {
        self.pages.lock().unwrap().get(id).cloned()
    }
    fn host_command(&self, id: &str, frame: Value) {
        if frame["type"] == "host_nav" && frame["action"] == "navigate" {
            let page = json!({ "url": frame["url"], "title": "moved", "canGoBack": true, "canGoForward": false });
            self.pages.lock().unwrap().insert(id.into(), page);
        }
    }
    fn is_delegated(&self, id: &str) -> bool {
        id == DELEGATED
    }
    async fn delegate_op(&self, _: &str, _: &str, _: Value) -> Result<Value> {
        Ok(json!({ "cookies": 1, "origins": 0 }))
    }
}

/// `match: "value"` cases compare the body, `keys` only its top-level keys.
fn body_of(reply: &Reply, how: &str) -> Value {
    let body: Value = serde_json::from_slice(&reply.body).expect("every case answers JSON");
    if how == "keys" {
        let mut keys: Vec<&String> = body.as_object().expect("an object").keys().collect();
        keys.sort();
        json!(keys)
    } else {
        body
    }
}

fn write_fixture(data: &std::path::Path) -> rusqlite::Connection {
    let states = data.join("browser-state");
    std::fs::create_dir_all(states.join("contract-site")).unwrap();
    std::fs::create_dir_all(states.join("_handles")).unwrap();
    let cookie = json!({ "name": "sid", "value": "1", "domain": ".example.com", "path": "/", "expires": -1, "httpOnly": true, "secure": true, "sameSite": "Lax" });
    let site = json!({ "cookies": [cookie.clone()], "origins": [{ "origin": "https://example.org", "localStorage": [{ "name": "token", "value": "1" }] }] });
    std::fs::write(states.join("contract-site/storage.json"), site.to_string()).unwrap();
    std::fs::write(states.join("_handles/contract-login.json"), json!({ "cookies": [cookie], "origins": [] }).to_string()).unwrap();
    rusqlite::Connection::open_in_memory().unwrap()
}

#[tokio::test]
async fn every_s10_case_answers_as_the_golden() {
    let golden: Value = serde_json::from_str(include_str!("../../../tests/contract/golden/s10.json")).unwrap();
    let cases: Vec<Value> = serde_json::from_str(include_str!("s10-cases.json")).unwrap();
    let data = std::env::temp_dir().join(format!("s10-golden-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&data);
    let conn = write_fixture(&data);
    conn.execute_batch("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT)").unwrap();
    let conn = Mutex::new(conn);
    let db = |read: &mut dyn FnMut(&rusqlite::Connection)| read(&conn.lock().unwrap());
    let engine = NoBrowser { states: data.join("browser-state") };
    let page = json!({ "url": "http://127.0.0.1:9/host", "title": "host", "canGoBack": false, "canGoForward": false });
    let panes = Panes { pages: Mutex::new(HashMap::from([(HOSTED.to_string(), page)])) };
    let caches = ToolCaches::default();
    let probe = FramingProbe::default();
    let deps = Deps { data_dir: data.clone(), topics_home: data.join("home"), external_states_dir: None, engine: &engine, panes: &panes, local_files: None, caches: &caches, vision: &NoVision, dom: &NoVision, db: &db };

    let mut checked = 0;
    let mut left_to_bun = Vec::new();
    let mut differences = Vec::new();
    for case in &cases {
        let name = case["name"].as_str().unwrap();
        let method = case["method"].as_str().unwrap();
        let path = case["path"].as_str().unwrap();
        // Another router's write, which the login cases read.
        if path.starts_with("/api/ui-state/") {
            conn.lock().unwrap().execute("INSERT INTO ui_state VALUES (?1, ?2)", ["task-browser-tabs:contract", &case["body"].to_string()]).unwrap();
            continue;
        }
        let body = match &case["body"] {
            Value::Null => Vec::new(),
            Value::String(text) => text.clone().into_bytes(),
            body => body.to_string().into_bytes(),
        };
        let content_type = case["headers"]["content-type"].as_str().unwrap_or("application/json").to_string();
        let request = Request { method: method.into(), path: path.into(), query: Vec::new(), content_type: (!body.is_empty()).then_some(content_type), body };
        let reply = match stateless(&request, &probe, &db).await {
            Some(reply) => Some(reply),
            None => handle_stateful(&deps, &request).await,
        };
        let Some(reply) = reply else {
            left_to_bun.push(name.to_string());
            continue;
        };
        let expected = &golden[format!("{method} {name}")];
        let headers: serde_json::Map<String, Value> = reply.headers.iter().map(|(k, v)| (k.to_string(), v.clone().into())).collect();
        let got = json!({ "status": reply.status, "headers": headers, "body": body_of(&reply, case["match"].as_str().unwrap()) });
        let want = json!({ "status": expected["status"], "headers": expected["headers"], "body": expected["body"] });
        if got != want {
            differences.push(format!("{name}\n  got  {got}\n  want {want}"));
        }
        checked += 1;
    }
    let _ = std::fs::remove_dir_all(&data);
    assert!(differences.is_empty(), "{}", differences.join("\n"));
    assert_eq!(left_to_bun, Vec::<String>::new());
    assert_eq!(checked, cases.len() - left_to_bun.len() - 1);
}
