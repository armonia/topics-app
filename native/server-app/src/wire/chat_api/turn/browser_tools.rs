//! The `browser_*` calls of the SDK providers (`dispatchBrowserToolCall` of
//! `browser-tool-dispatcher.ts`): they have no MCP bridge, so the route runs
//! what it registered (`browser-tools.ts`).

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_browser::ChromiumEngine;
use topics_server_chat_around::api::control_tools;

use crate::App;

pub(in crate::wire::chat_api) fn has_browser_service(app: &App) -> bool {
    app.services.find::<ChromiumEngine>().is_some()
}

/// `sendOptions.tools` of an SDK provider: the browser tools (`browser-tools.ts`)
/// where there is a browser, then the control tools.
pub(super) fn passthrough_tool_list(with_browser: bool) -> Vec<Value> {
    let browser = with_browser.then(|| topics_server_mcp::catalog::catalog().passthrough_browser_tools.clone()).unwrap_or_default();
    browser.into_iter().chain(control_tools()).collect()
}

/// `resolveContextIdForTopic`: the context the topic's pane is on, else its own.
pub(super) fn context_of_topic(topic: &Value) -> String {
    let own = topic["browserState"]["contextId"].as_str().filter(|c| !c.is_empty());
    own.or_else(|| topic["id"].as_str()).unwrap_or_default().to_string()
}

/// The answer of the tool, or why nobody could run it. A `browser_open` that
/// opened says which context it navigated (BROWSER-CHAT-05).
pub(super) async fn run(app: &Arc<App>, tool: &str, args: Value, context: &str) -> Result<Value, String> {
    let args = if args.is_object() { args } else { json!({}) };
    let result = crate::wire::browser::pages::dispatch(app, tool, args, context).await?;
    Ok(if tool == "browser_open" { with_opened_context(result, context) } else { result })
}

/// A result carrying an `error` opened nothing: no context to point at.
fn with_opened_context(mut result: Value, context: &str) -> Value {
    if let Some(fields) = result.as_object_mut().filter(|fields| !fields.contains_key("error")) {
        fields.insert("contextId".into(), context.into());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(with_browser: bool) -> Vec<String> {
        passthrough_tool_list(with_browser).iter().filter_map(|t| t["name"].as_str().map(str::to_owned)).collect()
    }

    /// The SDK providers get the passthrough surface of `browser-tool-spec.ts`
    /// where there is a browser, and the control tools either way.
    #[test]
    fn the_browser_tools_are_given_where_there_is_a_browser() {
        let (with, without) = (names(true), names(false));
        for tool in ["browser_open", "browser_observe", "browser_act", "browser_point", "browser_import_chrome", "browser_upload"] {
            assert!(with.iter().any(|n| n == tool), "{tool}");
        }
        assert!(without.iter().all(|n| !n.starts_with("browser_")) && !without.is_empty());
        assert!(with.ends_with(&without));
        let open = &passthrough_tool_list(true)[0];
        assert_eq!((&open["name"], &open["input_schema"]["required"]), (&json!("browser_open"), &json!(["url"])));
        // The pane of the caller only: no `contextId` on this surface.
        assert!(passthrough_tool_list(true).iter().all(|t| t["input_schema"]["properties"].get("contextId").is_none()));
    }

    #[test]
    fn a_topic_with_a_pane_elsewhere_drives_that_one() {
        assert_eq!(context_of_topic(&json!({ "id": "t1" })), "t1");
        assert_eq!(context_of_topic(&json!({ "id": "t1", "browserState": { "contextId": "task-x" } })), "task-x");
        assert_eq!(context_of_topic(&json!({ "id": "t1", "browserState": { "contextId": "" } })), "t1");
    }

    #[test]
    fn a_browser_open_that_opened_names_its_context() {
        assert_eq!(with_opened_context(json!({ "url": "http://x/" }), "t1"), json!({ "url": "http://x/", "contextId": "t1" }));
        assert_eq!(with_opened_context(json!({ "error": "no" }), "t1"), json!({ "error": "no" }));
    }

    /// The call runs in the panes of the server, and one nobody may run is an
    /// error of the tool, never silence.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_call_of_an_sdk_provider_is_run_by_the_server() {
        let app = crate::wire::nodes::test_app("browser-tools-run");
        let status = run(&app, "browser_status", Value::Null, "t1").await.expect("status");
        assert_eq!((&status["url"], status.get("contextId")), (&json!("about:blank"), None));
        let refused = run(&app, "browser_open", json!({ "url": "javascript:alert(1)" }), "t1").await.expect_err("scheme");
        assert!(refused.contains("not allowed"), "{refused}");
    }
}
