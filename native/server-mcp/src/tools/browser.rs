//! `browser-pane-tools.ts`: the pane the person sees, and the pages in it.

use std::time::Duration;

use serde_json::{json, Map, Value};

use super::login::{has_left_login, wait_for_login_exit};
use crate::catalog::catalog;
use crate::http::{Send, Tool, ToolError};
use crate::js;
use crate::server::{fail, Bridge};

pub struct Pane {
    pub url: String,
    pub title: String,
    pub visible: bool,
    pub context_id: Option<String>,
    pub media: Option<String>,
    pub note: Option<String>,
    pub warning: Option<String>,
}

fn host_of(url: &url::Url) -> String {
    let host = url.host_str().unwrap_or("");
    url.port().map_or_else(|| host.to_string(), |p| format!("{host}:{p}"))
}

fn login_tab_name(url: &str) -> String {
    url::Url::parse(url).map_or_else(|_| "Login".into(), |u| format!("Login {}", host_of(&u)))
}

fn login_domains(url: &str) -> Vec<String> {
    let Ok(parsed) = url::Url::parse(url) else { return Vec::new() };
    let host = parsed.host_str().unwrap_or("").to_string();
    let labels: Vec<&str> = host.split('.').collect();
    let registrable = labels[labels.len().saturating_sub(2)..].join(".");
    let mut out = vec![host.clone()];
    if registrable != host {
        out.push(registrable);
    }
    out.retain(|d| d.contains('.'));
    out
}

struct Imported {
    logged_in: bool,
    label: String,
    context_id: String,
    url: String,
}

impl Bridge {
    pub async fn open_browser_pane(&self, args: &Value) -> Tool<Pane> {
        let Some(url) = js::filled(args, "url") else { return fail("open_browser_pane: 'url' (string) is required") };
        let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
        headers.extend(self.auth_headers());
        let name = js::string(args, "name").map_or("", js::trim);
        let sent = if name.is_empty() { json!({ "url": url }) } else { json!({ "url": url, "name": name }) };
        let sent = js::stringify(&sent);
        let lost = |detail: String| ToolError::from(format!("POST /browser/open-pane: {detail} (topics-app unreachable?)"));
        let path = self.session_path("/browser/open-pane");
        let response = self.exchange("POST", &path, &headers, Some(&sent), Some(self.timings.request)).await.map_err(lost)?;
        let status = response.status();
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            let said = if text.is_empty() { status.canonical_reason().unwrap_or("").to_string() } else { text };
            return fail(format!("topics-app HTTP {}: {said}", status.as_u16()));
        }
        let Ok(body) = response.bytes().await else { return fail("The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()") };
        let Ok(body) = serde_json::from_slice::<Value>(&body) else { return fail("Failed to parse JSON") };
        if let Some(e) = js::field(&body, "error").filter(|e| js::truthy(Some(e))) {
            return fail(js::text(Some(e)));
        }
        let extra = |k: &str| js::filled(&body, k).map(String::from);
        Ok(Pane {
            url: js::string(&body, "url").unwrap_or(url).to_string(),
            title: js::string(&body, "title").unwrap_or("").to_string(),
            visible: js::field(&body, "visible") != Some(&Value::Bool(false)),
            context_id: extra("contextId"),
            media: extra("media"),
            note: extra("note"),
            warning: extra("warning"),
        })
    }

    /// The text of the tool: what was opened, and what the agent must not miss.
    pub(crate) async fn open_browser_pane_text(&self, args: &Value) -> Tool {
        let r = self.open_browser_pane(args).await?;
        let title = if r.title.is_empty() { String::new() } else { format!(" (title: {})", r.title) };
        let place = format!("{}{title}", r.url);
        let outcome = if r.visible {
            format!("Opened browser pane at {place}")
        } else {
            format!("Browser context ready at {place} — but NO visible pane is mounted (no Topics window took it). The page is loaded and drivable with browser_*; call browser_focus_tab to surface it, or tell the user it is not on screen.")
        };
        let shown = r.media.map_or_else(|| outcome.clone(), |m| format!("{outcome} [media: {m}]"));
        let body = r.context_id.map_or_else(|| shown.clone(), |c| format!("{shown} [contextId: {c}]"));
        let lead = [r.warning, r.note].into_iter().flatten().collect::<Vec<_>>().join("\n");
        Ok(if lead.is_empty() { body } else { format!("{lead}\n{body}") })
    }

    /// The person's own browser session for that site, imported when it has one.
    async fn import_session(&self, url: &str, name: &str) -> Option<Imported> {
        let domains = login_domains(url);
        if domains.is_empty() {
            return None;
        }
        let best = self.ports.scan_browser_cookies(&domains).await.ok()?.into_iter().next()?;
        if best.auth_cookies < 1.0 {
            return None;
        }
        let parsed = url::Url::parse(url).ok()?;
        let root = format!("{}/", parsed.origin().ascii_serialization());
        let context = self.open_browser_pane(&json!({ "url": root, "name": name })).await.ok()?.context_id?;
        let body = json!({ "domains": domains, "profile": best.profile, "browser": best.browser });
        let result = self.call("POST", &self.session_path("/browser/import-chrome"), Some(&body)).await.ok()?;
        let landed = self.open_browser_pane(&json!({ "url": url, "name": name })).await.ok()?;
        let imported = js::num(&result, "imported").is_some_and(|n| n > 0.0);
        Some(Imported {
            logged_in: imported && has_left_login(url, &landed.url),
            label: best.label,
            context_id: landed.context_id.unwrap_or(context),
            url: landed.url,
        })
    }

    async fn announce_login(&self, context_id: &str, reason: &str) {
        // Best effort: the window simply stays where it is.
        let _ = self.call("POST", &self.session_path("/browser/login-done"), Some(&json!({ "contextId": context_id, "reason": reason }))).await;
    }

    pub(crate) async fn request_login(&self, args: &Value) -> Tool {
        let resume = js::field(args, "resume").and_then(|r| {
            Some((js::string(r, "contextId")?.to_string(), js::string(r, "startUrl")?.to_string(), js::num(r, "deadline")?))
        });
        let now = || topics_server_core::js::now_ms() as f64;
        let (context_id, start, deadline) = match resume {
            Some(r) => r,
            None => {
                let Some(url) = js::filled(args, "url") else { return fail("request_login: 'url' (string) is required") };
                let name = js::string(args, "name").map(js::trim).filter(|n| !n.is_empty()).map_or_else(|| login_tab_name(url), String::from);
                let imported = self.import_session(url, &name).await;
                if let Some(i) = imported.as_ref().filter(|i| i.logged_in) {
                    return Ok(format!("logged_in: imported the existing {} session, the page is now at {} [contextId: {}]", i.label, i.url, i.context_id));
                }
                let (context_id, opened) = match imported {
                    Some(i) => (Some(i.context_id), i.url),
                    None => {
                        let pane = self.open_browser_pane(&json!({ "url": url, "name": name })).await?;
                        (pane.context_id, pane.url)
                    }
                };
                let Some(context_id) = context_id.filter(|c| !c.is_empty()) else {
                    return fail("request_login: the pane opened without a contextId, cannot track the login");
                };
                let deadline = now() + self.timings.login_cap.as_millis() as f64;
                let detached = js::field(args, "detached") == Some(&Value::Bool(true));
                let body = json!({ "contextId": context_id, "loginRequest": true, "detached": detached });
                self.call("POST", &self.session_path("/browser/focus-pane"), Some(&body)).await?;
                (context_id, opened, deadline)
            }
        };
        let slice = deadline.min(now() + self.timings.login_slice.as_millis() as f64);
        let timeout = Duration::from_millis((slice - now()).max(0.0) as u64);
        let status = json!({ "contextId": context_id });
        let result = wait_for_login_exit(&start, timeout, self.timings.login_poll, || async {
            let raw = self.browser_bridge(&status, "status").await.ok()?;
            let body: Value = serde_json::from_str(&raw).ok()?;
            js::string(&body, "url").map(String::from)
        })
        .await;
        if result.logged_in {
            self.announce_login(&context_id, "logged_in").await;
            return Ok(format!("logged_in: the page left the login and is now at {} [contextId: {context_id}]", result.url));
        }
        if now() >= deadline {
            self.announce_login(&context_id, "timeout").await;
            return Ok(format!("needs_input: nobody finished the login within 30 minutes; the tab is still open at {} [contextId: {context_id}]. Move the card to needs_input and stop.", result.url));
        }
        let resume = json!({ "contextId": context_id, "startUrl": start, "deadline": js::value_of(deadline) });
        Ok(format!("waiting: still on the login page. Call request_login again with resume={} to keep waiting.", js::stringify(&resume)))
    }

    async fn pane_command(&self, args: &Value, command: &str, done: &str) -> Tool {
        let mut body = Map::new();
        if let Some(c) = js::filled(args, "contextId") {
            body.insert("contextId".into(), json!(c));
        }
        let res = self.call("POST", &self.session_path(&format!("/browser/{command}")), Some(&Value::Object(body))).await?;
        let context = js::field(&res, "contextId").filter(|c| js::truthy(Some(c)));
        Ok(format!("{done} browser pane{}", context.map_or_else(String::new, |c| format!(" (context {})", js::text(Some(c))))))
    }

    pub(crate) async fn close_browser_pane(&self, args: &Value) -> Tool {
        self.pane_command(args, "close-pane", "Closed").await
    }

    pub(crate) async fn focus_browser_tab(&self, args: &Value) -> Tool {
        self.pane_command(args, "focus-pane", "Focused").await
    }

    pub(crate) async fn list_browser_tabs(&self) -> Tool {
        let body = self.call("POST", &self.session_path("/browser/list-tabs"), Some(&json!({}))).await?;
        Ok(js::pretty(&js::some(&body, "tabs").cloned().unwrap_or_else(|| json!([]))))
    }

    pub(crate) async fn import_chrome(&self, args: &Value) -> Tool {
        let domains: Vec<String> = js::array(args, "domains").into_iter().flatten().map(|d| js::text(Some(d))).collect();
        let mut body = Map::new();
        body.insert("domains".into(), json!(domains));
        if let Some(p) = js::string(args, "profile") {
            body.insert("profile".into(), json!(p));
        }
        body.insert("dry_run".into(), json!(js::truthy(js::field(args, "dry_run"))));
        if let Some(b) = js::string(args, "browser") {
            body.insert("browser".into(), json!(b));
        }
        let how = Send { stoppable: true, ..Send::default() };
        let res = self.http("POST", &self.session_path("/browser/import-chrome"), Some(&Value::Object(body)), how).await?;
        Ok(js::pretty(&res.unwrap_or_else(|| json!({}))))
    }

    pub async fn browser_bridge(&self, args: &Value, endpoint: &str) -> Tool {
        let how = Send { retry: Some(catalog().read_only_endpoints.contains(endpoint)), stoppable: true, budget: None };
        let res = self.http("POST", &self.session_path(&format!("/browser/{endpoint}")), Some(args), how).await?;
        Ok(js::pretty(&res.unwrap_or_else(|| json!({}))))
    }
}
