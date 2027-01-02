//! Who may free disk space, and say when.

use super::*;
use topics_server_system_around::security::person_key::PersonKeys;

/// `disk-space-clear.test.ts`: turning an entry on and "free now" are the
/// person's; turning one off stays open. Only ids that start nothing and
/// write nothing are used: the service here sees the real machine.
///
/// The key store is named by the test: on macOS the installed one sits behind
/// the root anchor, where the interface alone is never the person.
#[tokio::test(flavor = "multi_thread")]
async fn the_gestures_that_remove_files_are_the_persons() {
    let app = crate::wire::nodes::test_app("disk-gate");
    app.services.put(Arc::new(PersonKeys::new(app.ctx.home.clone(), None, None)));
    let m = app.services.find::<Machines>().expect("machines");
    let interface = || {
        let mut headers = HeaderMap::new();
        headers.insert("x-topics-action-origin", HeaderValue::from_static("interface"));
        headers
    };
    let mut agent = interface();
    agent.insert("x-agent-token", HeaderValue::from_str(&"a".repeat(64)).expect("header"));
    let ask = |method: Method, id: &str, headers: HeaderMap, body: &str| {
        let (m, ctx, id, body) = (m.clone(), app.ctx.clone(), id.to_string(), Bytes::from(body.to_string()));
        let clear = method == Method::POST;
        async move {
            let path = format!("/api/disk-space/entries/{id}{}", if clear { "/clear" } else { "" });
            let uri: Uri = path.parse().expect("uri");
            if clear {
                disk_clear(Extension(m), ctx, method, uri, headers, Path(id), body).await.status().as_u16()
            } else {
                disk_auto(Extension(m), ctx, method, uri, headers, Path(id), body).await.status().as_u16()
            }
        }
    };
    for headers in [HeaderMap::new(), agent.clone()] {
        assert_eq!(ask(Method::POST, "npm", headers.clone(), "").await, 403);
        assert_eq!(ask(Method::PUT, "npm", headers, r#"{"auto":true}"#).await, 403);
    }
    // The safe direction is open to anyone (an unknown id writes nothing).
    assert_eq!(ask(Method::PUT, "nope", agent, r#"{"auto":false}"#).await, 404);
    assert_eq!(ask(Method::PUT, "npm", interface(), r#"{"auto":"yes"}"#).await, 400);
    assert_eq!(ask(Method::PUT, "npx", interface(), r#"{"auto":true}"#).await, 409);
    assert_eq!(ask(Method::POST, "nope", interface(), "").await, 404);
    assert_eq!(ask(Method::POST, "npx", interface(), "").await, 409);
    assert_eq!(ask(Method::POST, "Npm", interface(), "").await, 404);
    // The quiet hours are the person's too; refused values and entries write nothing.
    assert_eq!(ask(Method::PUT, "rust-builds", HeaderMap::new(), r#"{"quietHours":12}"#).await, 403);
    assert_eq!(ask(Method::PUT, "rust-builds", interface(), r#"{"quietHours":721}"#).await, 400);
    assert_eq!(ask(Method::PUT, "rust-builds", interface(), r#"{"quietHours":2,"auto":true}"#).await, 400);
    assert_eq!(ask(Method::PUT, "npm", interface(), r#"{"quietHours":12}"#).await, 409);
    assert_eq!(ask(Method::PUT, "nope", interface(), r#"{"quietHours":12}"#).await, 404);
}

/// Behind the root anchor (macOS) with no key enrolled, a click of the
/// interface is not enough. Run on every system.
#[tokio::test(flavor = "multi_thread")]
async fn behind_the_root_anchor_the_interface_alone_frees_nothing() {
    let app = crate::wire::nodes::test_app("disk-gate-anchored");
    let anchor = app.ctx.home.join("anchor/person-key.pub");
    app.services.put(Arc::new(PersonKeys::new(app.ctx.home.clone(), Some(anchor), None)));
    let m = app.services.find::<Machines>().expect("machines");
    let mut headers = HeaderMap::new();
    headers.insert("x-topics-action-origin", HeaderValue::from_static("interface"));
    let uri: Uri = "/api/disk-space/entries/npx/clear".parse().expect("uri");
    let answered = disk_clear(Extension(m), app.ctx.clone(), Method::POST, uri, headers, Path("npx".into()), Bytes::new()).await;
    assert_eq!(answered.status().as_u16(), 403);
}
