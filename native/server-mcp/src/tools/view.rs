//! `view-tools.ts`: the views shown in a chat, and the same as `ui://`
//! documents for MCP Apps hosts.

use serde_json::{json, Value};

use crate::http::Tool;
use crate::js;
use crate::server::{fail, Bridge};

pub const VIEW_APP_URI: &str = "ui://topics/view";
pub const MCP_APP_MIME: &str = "text/html;profile=mcp-app";
pub const VIEW_META_KEY: &str = "topics/view";

impl Bridge {
    pub(crate) async fn show_view_result(&self, args: &Value) -> Tool<Value> {
        let res = match self.call("POST", &self.session_path("/views"), Some(args)).await {
            Ok(r) => r,
            Err(e) if e.status.is_some() => return fail(format!("show_view: {}", e.message)),
            Err(e) => return Err(e),
        };
        let (Some(id), Some(path)) = (js::filled(&res, "id"), js::filled(&res, "path")) else { return fail("show_view: server did not return a view id") };
        let page = format!("{}{path}", self.args.base_url);
        let summary = js::field(&res, "spec").filter(|s| js::truthy(Some(s))).and_then(|s| self.ports.view_summary(s));
        let what = match &summary {
            Some(s) => format!("{} · {} {}", s.kind, s.count, s.unit),
            None => js::or(args, "view", "compare"),
        };
        let meta = js::field(&res, "app").filter(|a| js::truthy(Some(a))).map_or_else(
            || json!({}),
            |app| {
                let mut view = json!({ "id": id });
                for key in ["uri", "html", "resourceDomains"] {
                    if let Some(v) = js::field(app, key) {
                        view[key] = v.clone();
                    }
                }
                json!({ VIEW_META_KEY: view })
            },
        );
        Ok(json!({
            "content": [{ "type": "text", "text": format!("shown in chat · {what} · page {page}") }],
            "structuredContent": { "id": id, "view": summary.map_or_else(|| "compare".to_string(), |s| s.kind), "page": page },
            "_meta": meta,
        }))
    }

    pub(crate) async fn show_view_text(&self, args: &Value) -> Tool {
        let result = self.show_view_result(args).await?;
        Ok(js::text(result.pointer("/content/0/text")))
    }

    /// `resources/*`. `Ok(None)`: not a method of the views. The inner `Err` is
    /// the JSON-RPC error of a resource nobody has.
    pub(crate) async fn answer_resource(&self, method: &str, params: &Value) -> Tool<Option<Result<Value, Value>>> {
        match method {
            "resources/list" => {
                let res = self.get("/api/views?limit=50").await?;
                let mut resources = vec![json!({ "uri": VIEW_APP_URI, "name": "Topics view", "description": "Shows the view a show_view call returned.", "mimeType": MCP_APP_MIME })];
                for v in js::array(&res, "views").into_iter().flatten() {
                    let t = |k| js::text(js::field(v, k));
                    let mut row = json!({ "uri": format!("{VIEW_APP_URI}/{}", t("id")) });
                    if let Some(title) = js::field(v, "title") {
                        row["name"] = title.clone();
                    }
                    row["description"] = json!(format!("{} · {}", t("view"), t("createdAt")));
                    row["mimeType"] = json!(MCP_APP_MIME);
                    resources.push(row);
                }
                Ok(Some(Ok(json!({ "resources": resources }))))
            }
            "resources/templates/list" => Ok(Some(Ok(json!({
                "resourceTemplates": [{ "uriTemplate": format!("{VIEW_APP_URI}/{{id}}"), "name": "Topics view by id", "description": "A view shown in a Topics chat, as a self-contained page.", "mimeType": MCP_APP_MIME }],
            })))),
            "resources/read" => {
                let uri = js::or(params, "uri", "");
                Ok(Some(match self.read_view_resource(&uri).await? {
                    Some(read) => Ok(read),
                    None => Err(json!({ "code": -32002, "message": format!("Resource not found: {uri}") })),
                }))
            }
            _ => Ok(None),
        }
    }

    async fn read_view_resource(&self, uri: &str) -> Tool<Option<Value>> {
        if uri == VIEW_APP_URI {
            return Ok(Some(json!({ "contents": [{ "uri": uri, "mimeType": MCP_APP_MIME, "text": self.ports.view_app_shell(), "_meta": { "ui": { "prefersBorder": true } } }] })));
        }
        let id = uri.strip_prefix(VIEW_APP_URI).and_then(|r| r.strip_prefix('/')).unwrap_or("");
        if !self.ports.is_view_id(id) {
            return Ok(None);
        }
        let app = match self.get(&format!("/api/views/{id}/app")).await {
            Ok(a) => a,
            Err(e) if e.status == Some(404) => return Ok(None),
            Err(e) => return Err(e),
        };
        let Some(html) = js::field(&app, "html").filter(|h| js::truthy(Some(h))) else { return Ok(None) };
        let mut ui = json!({ "prefersBorder": true });
        match js::array(&app, "resourceDomains") {
            Some(domains) if !domains.is_empty() => ui["csp"] = json!({ "resourceDomains": domains }),
            Some(_) => {}
            None => return fail("undefined is not an object (evaluating 'app.resourceDomains.length')"),
        }
        Ok(Some(json!({ "contents": [{ "uri": uri, "mimeType": MCP_APP_MIME, "text": html, "_meta": { "ui": ui } }] })))
    }
}
