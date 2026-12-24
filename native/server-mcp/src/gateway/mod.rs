//! The MCP gateway: one MCP server for a CLI session that mounts the configured
//! children on demand and proxies their tools as `<child>__<tool>`. One state
//! per process, shared by every session.

pub mod builtins;
pub mod config;
mod http;
mod session_spec;

pub use http::{GatewayHttp, HttpAnswer};
pub use session_spec::gateway_server_spec;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::sync::OnceCell;

use crate::js;
use crate::ports::{McpConnection, Ports};
use config::Settings;

pub const GATEWAY_SEP: &str = "__";

fn answer(text: impl Into<String>, is_error: bool) -> Value {
    let mut out = json!({ "content": [{ "type": "text", "text": text.into() }] });
    if is_error {
        out["isError"] = json!(true);
    }
    out
}

fn meta_tools() -> Vec<Value> {
    vec![
        json!({ "name": "gateway_list", "description": "List the configured child MCP servers, which are mounted, and their tools.", "inputSchema": { "type": "object", "properties": {} } }),
        json!({
            "name": "gateway_mount",
            "description": "Mount a child MCP server now (by configured name, or with a full definition: transport stdio|http, command/args/env or url/headers) and persist it in the gateway settings.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" }, "transport": { "type": "string", "enum": ["stdio", "http", "sse"] },
                    "command": { "type": "string" }, "args": { "type": "array", "items": { "type": "string" } },
                    "env": { "type": "object" }, "url": { "type": "string" }, "headers": { "type": "object" },
                },
                "required": ["name"],
            },
        }),
        json!({
            "name": "gateway_unmount",
            "description": "Unmount a child. It stays configured and parked (mounted again by its next call); forget:true removes it from the settings.",
            "inputSchema": { "type": "object", "properties": { "name": { "type": "string" }, "forget": { "type": "boolean" } }, "required": ["name"] },
        }),
    ]
}

struct Mounted {
    conn: Box<dyn McpConnection>,
    tools: Vec<Value>,
    used: Mutex<(i64, u32)>,
}

type Mounting = Arc<OnceCell<Result<Arc<Mounted>, String>>>;

pub struct McpGateway {
    ports: Arc<dyn Ports>,
    app_data_dir: PathBuf,
    platform: String,
    /// In mount order.
    mounted: Mutex<Vec<(String, Arc<Mounted>)>>,
    mounting: Mutex<Vec<(String, Mounting)>>,
    booted: Mutex<Arc<OnceCell<()>>>,
    sweep: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// The wall clock in ms; tests move it.
    pub now: fn() -> i64,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn name_of(child: &Value) -> &str {
    js::string(child, "name").unwrap_or("")
}

impl McpGateway {
    pub fn new(ports: Arc<dyn Ports>, app_data_dir: PathBuf, platform: &str) -> Self {
        McpGateway {
            ports,
            app_data_dir,
            platform: platform.into(),
            mounted: Mutex::default(),
            mounting: Mutex::default(),
            booted: Mutex::default(),
            sweep: Mutex::default(),
            now: topics_server_core::js::now_ms,
        }
    }

    pub fn settings(&self) -> Settings {
        config::read_settings(&self.app_data_dir)
    }

    fn save(&self, settings: &Settings) -> Result<(), String> {
        config::write_settings(&self.app_data_dir, settings).map_err(|e| e.to_string())
    }

    /// Mounts the children that are not parked, once, and starts the sweep.
    pub async fn boot(self: &Arc<Self>) {
        let booted = lock(&self.booted).clone();
        booted
            .get_or_init(|| async {
                let s = self.settings();
                let mut all = tokio::task::JoinSet::new();
                for child in s.children.iter().filter(|c| config::on_platform(c, &self.platform) && js::field(c, "autoMount") != Some(&Value::Bool(false))) {
                    let (gateway, child) = (self.clone(), child.clone());
                    all.spawn(async move {
                        // A child that does not start hides only itself.
                        let _ = gateway.mount(&child).await;
                    });
                }
                while all.join_next().await.is_some() {}
                let half = s.idle_park_minutes * 60_000.0 / 2.0;
                let every = if half == 0.0 { 60_000.0 } else { half }.clamp(1000.0, 60_000.0);
                let weak = Arc::downgrade(self);
                let sweep = tokio::spawn(async move {
                    loop {
                        tokio::time::sleep(Duration::from_millis(every as u64)).await;
                        let Some(gateway) = weak.upgrade() else { return };
                        gateway.park_idle();
                    }
                });
                *lock(&self.sweep) = Some(sweep);
            })
            .await;
    }

    fn live(&self, name: &str) -> Option<Arc<Mounted>> {
        lock(&self.mounted).iter().find(|(n, _)| n == name).map(|(_, m)| m.clone())
    }

    fn child_def(child: &Value) -> Value {
        let d = config::expand_env(child, &config::process_env);
        let kind = js::some(&d, "transport").cloned().unwrap_or_else(|| json!(if js::truthy(js::field(&d, "url")) { "http" } else { "stdio" }));
        let mut def = Map::new();
        def.insert("type".into(), kind);
        for key in ["command", "args", "env", "url", "headers"] {
            if let Some(v) = js::field(&d, key) {
                def.insert(key.into(), v.clone());
            }
        }
        Value::Object(def)
    }

    /// One connection per child, whoever asks and however many at once.
    async fn mount(&self, child: &Value) -> Result<Arc<Mounted>, String> {
        let name = name_of(child).to_string();
        if let Some(live) = self.live(&name) {
            return Ok(live);
        }
        let cell = {
            let mut mounting = lock(&self.mounting);
            match mounting.iter().find(|(n, _)| *n == name) {
                Some((_, cell)) => cell.clone(),
                None => {
                    let cell = Mounting::default();
                    mounting.push((name.clone(), cell.clone()));
                    cell
                }
            }
        };
        let result = cell
            .get_or_init(|| async {
                let conn = self.ports.mcp_connect(&name, Self::child_def(child)).await?;
                let tools = conn.tools().into_iter().filter(|t| js::truthy(js::field(t, "name"))).collect();
                let mounted = Arc::new(Mounted { conn, tools, used: Mutex::new(((self.now)(), 0)) });
                lock(&self.mounted).push((name.clone(), mounted.clone()));
                Ok(mounted)
            })
            .await
            .clone();
        lock(&self.mounting).retain(|(n, c)| !(*n == name && Arc::ptr_eq(c, &cell)));
        result
    }

    fn detach(&self, name: &str) {
        let gone = {
            let mut mounted = lock(&self.mounted);
            mounted.iter().position(|(n, _)| n == name).map(|at| mounted.remove(at))
        };
        if let Some((_, m)) = gone {
            m.conn.close();
        }
    }

    /// Closes the children that are mounted on demand and have been idle.
    pub fn park_idle(&self) -> Vec<String> {
        let s = self.settings();
        let mut parked = Vec::new();
        for child in &s.children {
            let name = name_of(child);
            let Some(m) = self.live(name) else { continue };
            let (last, in_flight) = *lock(&m.used);
            if js::field(child, "autoMount") != Some(&Value::Bool(false)) || in_flight > 0 {
                continue;
            }
            let ms = config::idle_threshold_ms(child, s.idle_park_minutes);
            if ms > 0.0 && ((self.now)() - last) as f64 >= ms {
                self.detach(name);
                parked.push(name.to_string());
            }
        }
        parked
    }

    pub fn mounted_names(&self) -> Vec<String> {
        lock(&self.mounted).iter().map(|(n, _)| n.clone()).collect()
    }

    fn tool_names(name: &str, tools: &[Value]) -> Vec<String> {
        tools.iter().map(|t| format!("{name}{GATEWAY_SEP}{}", js::text(js::field(t, "name")))).collect()
    }

    pub async fn list_tools(self: &Arc<Self>) -> Vec<Value> {
        self.boot().await;
        let s = self.settings();
        let mut out = meta_tools();
        for (name, m) in lock(&self.mounted).iter() {
            for t in &m.tools {
                let tool = js::text(js::field(t, "name"));
                let description = js::field(t, "description").filter(|d| js::truthy(Some(d))).cloned().unwrap_or_else(|| json!(format!("{tool} ({name})")));
                let schema = js::some(t, "inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                out.push(json!({ "name": format!("{name}{GATEWAY_SEP}{tool}"), "description": description, "inputSchema": schema }));
            }
        }
        out.extend(builtins::list(&s));
        out
    }

    /// The `result` of a `tools/call`. `Err`: what Bun throws out of the handler.
    pub async fn call_tool(self: &Arc<Self>, name: &str, args: &Value) -> Result<Value, String> {
        self.boot().await;
        match name {
            "gateway_list" => return Ok(self.meta_list()),
            "gateway_mount" => return self.meta_mount(args).await,
            "gateway_unmount" => return self.meta_unmount(args),
            _ => {}
        }
        let s = self.settings();
        if let Some(result) = builtins::call(name, args, &s).await? {
            return Ok(result);
        }
        let owner = s
            .children
            .iter()
            .filter(|c| config::on_platform(c, &self.platform))
            .find_map(|c| Some((c, name.strip_prefix(name_of(c))?.strip_prefix(GATEWAY_SEP)?)));
        let Some((child, original)) = owner else { return Ok(answer(format!("Unknown tool: {name}"), true)) };
        let server = name_of(child);
        let m = match self.mount(child).await {
            Ok(m) => m,
            Err(e) => return Ok(answer(format!("Error mounting {server}: {e}"), true)),
        };
        lock(&m.used).1 += 1;
        let called = m.conn.call(original, args.clone()).await;
        {
            let mut used = lock(&m.used);
            used.1 = used.1.saturating_sub(1);
            used.0 = (self.now)();
        }
        Ok(match called {
            Ok(reply) => {
                // The connection answers `{ content, images?, isError? }`.
                let reply: Value = serde_json::from_str(&reply).unwrap_or_else(|_| json!({ "content": reply }));
                let mut content = vec![json!({ "type": "text", "text": js::field(&reply, "content") })];
                for i in js::array(&reply, "images").into_iter().flatten() {
                    content.push(json!({ "type": "image", "data": js::field(i, "data"), "mimeType": js::field(i, "mediaType") }));
                }
                let mut out = json!({ "content": content });
                if js::truthy(js::field(&reply, "isError")) {
                    out["isError"] = json!(true);
                }
                out
            }
            Err(e) => answer(format!("Proxy error ({server}.{original}): {e}"), true),
        })
    }

    fn meta_list(&self) -> Value {
        let s = self.settings();
        let (active, excluded) = config::split_by_platform(&s.children, &self.platform);
        let rows: Vec<Value> = active
            .iter()
            .map(|c| {
                let name = name_of(c);
                let live = self.live(name);
                let tools = live.as_ref().map_or_else(Vec::new, |m| Self::tool_names(name, &m.tools));
                json!({ "name": name, "mounted": live.is_some(), "tools": tools })
            })
            .collect();
        let off: Vec<Value> = excluded.iter().map(|c| json!({ "name": name_of(c), "reason": js::some(c, "reason").cloned().unwrap_or_else(|| json!("")) })).collect();
        answer(js::pretty(&json!({ "children": rows, "notOnThisPlatform": off })), false)
    }

    async fn meta_mount(&self, args: &Value) -> Result<Value, String> {
        let Some(name) = js::filled(args, "name") else { return Ok(answer("name required", true)) };
        let mut s = self.settings();
        let given: Vec<(&str, Value)> = ["transport", "command", "args", "env", "url", "headers"].iter().filter_map(|k| Some((*k, js::field(args, k)?.clone()))).collect();
        let existing = s.children.iter().find(|c| name_of(c) == name).cloned();
        let has = |key: &str| given.iter().any(|(k, v)| *k == key && js::truthy(Some(v)));
        if existing.is_none() && !has("command") && !has("url") {
            return Ok(answer(format!("'{name}' is not configured: pass transport and command or url"), true));
        }
        let mut cfg = existing.as_ref().and_then(Value::as_object).cloned().unwrap_or_default();
        cfg.insert("name".into(), json!(name));
        let replaced = !given.is_empty();
        for (k, v) in given {
            cfg.insert(k.into(), v);
        }
        let cfg = Value::Object(cfg);
        if !config::on_platform(&cfg, &self.platform) {
            return Ok(answer(format!("'{name}' is not available on this platform: {}", js::or(&cfg, "reason", "no reason given")), true));
        }
        if replaced {
            self.detach(name);
        }
        let done = match self.mount(&cfg).await {
            Ok(m) => {
                match existing {
                    Some(_) => s.children.iter_mut().filter(|c| name_of(c) == name).for_each(|c| *c = cfg.clone()),
                    None => s.children.push(cfg.clone()),
                }
                self.save(&s).map(|()| m)
            }
            Err(e) => Err(e),
        };
        Ok(match done {
            Ok(m) => answer(js::pretty(&json!({ "mounted": name, "tools": Self::tool_names(name, &m.tools) })), false),
            Err(e) => answer(format!("Error mounting: {e}"), true),
        })
    }

    fn meta_unmount(&self, args: &Value) -> Result<Value, String> {
        let name = js::string(args, "name").unwrap_or("");
        let mut s = self.settings();
        let found = self.live(name).is_some();
        self.detach(name);
        let configured = s.children.iter().any(|c| name_of(c) == name);
        let forget = js::field(args, "forget") == Some(&Value::Bool(true));
        if configured {
            if forget {
                s.children.retain(|c| name_of(c) != name);
            } else {
                for c in s.children.iter_mut().filter(|c| name_of(c) == name) {
                    c["autoMount"] = json!(false);
                }
            }
            self.save(&s)?;
        }
        let shown = if found { json!(name) } else { Value::Null };
        Ok(answer(js::pretty(&json!({ "unmounted": shown, "found": found, "parked": configured && !forget })), false))
    }

    pub fn close(&self) {
        if let Some(sweep) = lock(&self.sweep).take() {
            sweep.abort();
        }
        for name in self.mounted_names() {
            self.detach(&name);
        }
        *lock(&self.booted) = Arc::default();
    }
}
