//! What the golden cannot reach: it has no page, and no case asks these.

use topics_server_browser_api::snapshot::{diff, ref_after_resnapshot, serialize, Element, Snapshot};
use topics_server_browser_api::{collect_browser_context_ids, resolve_agent_nav_url, safe_handle, servable_url, stateless, FramingProbe, LocalFiles, Request};

fn element(reference: i64, role: &str, name: &str) -> Element {
    Element { reference, role: role.into(), name: name.into(), ..Default::default() }
}

fn page(elements: Vec<Element>) -> Snapshot {
    Snapshot { url: "https://example.com/".into(), title: "t".into(), elements, ..Default::default() }
}

#[test]
fn a_snapshot_reads_and_diffs_as_bun_writes_it() {
    let mut field = element(2, "textbox", "Mail");
    field.value = Some("a\"b".into());
    let first = page(vec![element(1, "button", "Go"), field]);
    assert_eq!(serialize(&first), "url: https://example.com/\ntitle: t\n2 interactive element(s):\n[1] button \"Go\"\n[2] textbox \"Mail\" =\"a\\\"b\"");
    let next = page(vec![element(1, "link", "Docs"), element(2, "button", "Go")]);
    assert_eq!(diff(Some(&first), &next).text, "+ 1 new:\n  [1] link \"Docs\"\n- 1 removed (refs reassigned)");
    assert_eq!(ref_after_resnapshot(Some(&first), &next, 1.0), Some(2));
    let twins = page(vec![element(1, "button", "Go"), element(2, "button", "Go")]);
    assert_eq!(ref_after_resnapshot(Some(&first), &twins, 1.0), None);
}

#[test]
fn a_handle_is_one_path_segment() {
    assert_eq!(safe_handle(" github.com ").unwrap(), "github.com");
    assert_eq!(safe_handle("../x").unwrap(), ".._x");
    assert_eq!(safe_handle("a🙂").unwrap(), "a__");
    assert!(safe_handle("..").is_err());
}

/// @covers KEEPLIST-01
#[test]
fn the_keep_list_reads_both_shapes_even_in_broken_json() {
    let blobs = [r#"{"panes":["browser:b","browser:\/srv\/a"]}"#, r#"{"contextId": "a", broken"#];
    assert_eq!(collect_browser_context_ids(blobs), ["/srv/a", "a", "b"]);
}

struct Media;

impl LocalFiles for Media {
    fn is_path_allowed(&self, path: &str) -> bool {
        path.starts_with("/media/")
    }
    fn resolve_project_path(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn exists(&self, _: &str) -> bool {
        true
    }
    fn origin(&self) -> String {
        "https://127.0.0.1:3333".into()
    }
}

/// @covers LOCALURL-01
#[test]
fn an_agent_sees_a_local_file_over_http_and_never_as_a_file() {
    let resolve = |url: &str, relative| resolve_agent_nav_url(url, "browser_open", relative, Some(&Media), false);
    assert_eq!(resolve("file:///media/a%20b.pdf", false).unwrap(), "https://127.0.0.1:3333/api/media?path=%2Fmedia%2Fa%20b.pdf");
    assert_eq!(resolve("http://localhost:13333/api/media?path=%2Fmedia%2Fx", true).unwrap(), "/api/media?path=%2Fmedia%2Fx");
    assert!(resolve("file:///etc/passwd", false).unwrap_err().contains("outside the paths"));
    assert!(resolve("chrome://settings", false).unwrap_err().contains("not allowed"));
}

#[test]
fn a_file_reference_sent_by_a_phone_loads_on_this_server() {
    let served = |url: &str| servable_url(url, &Media).unwrap();
    assert_eq!(served("/api/media?path=%2Fmedia%2Fx.html").as_deref(), Some("https://127.0.0.1:3333/api/media?path=%2Fmedia%2Fx.html"));
    assert_eq!(served("/media/x.html").as_deref(), Some("https://127.0.0.1:3333/api/media?path=%2Fmedia%2Fx.html"));
    assert_eq!(served("https://example.com/api/media?path=%2Fx"), None);
}

fn get(path: &str, query: &[(&str, &str)]) -> Request {
    Request { method: "GET".into(), path: path.into(), query: query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), content_type: None, body: Vec::new() }
}

#[tokio::test]
async fn the_routes_that_need_no_browser() {
    let probe = FramingProbe::default();
    let db = |_: &mut dyn FnMut(&rusqlite::Connection)| {};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let url = format!("http://localhost:{port}/x");
    let reply = stateless(&get("/api/browsers/port-listening", &[("url", &url)]), &probe, &db).await.unwrap();
    assert_eq!(reply.body, format!("{{\"port\":{port},\"listening\":true}}").into_bytes());
    let refused = stateless(&get("/api/browsers/port-listening", &[("url", "http://example.com/")]), &probe, &db).await.unwrap();
    assert_eq!((refused.status, refused.body), (400, br#"{"error":"not a loopback url"}"#.to_vec()));
    let recorder = stateless(&get("/api/browser/recorder.js", &[]), &probe, &db).await.unwrap();
    assert!(!String::from_utf8(recorder.body).unwrap().contains("\n//# sourceMappingURL="));
    // Without the two levels this is `GET /api/browsers/:id`, which is Bun's.
    assert!(stateless(&get("/api/browsers/data-store-keep-list", &[]), &probe, &db).await.is_none());
}

#[test]
fn private_addresses_are_refused() {
    for address in ["127.0.0.1", "10.1.2.3", "169.254.169.254", "100.64.0.1", "::1", "::ffff:127.0.0.1", "fe80::1", "fd00::1"] {
        assert!(topics_server_browser_api::is_private_ip(address.parse().unwrap()), "{address}");
    }
    assert!(!topics_server_browser_api::is_private_ip("93.184.216.34".parse().unwrap()));
}
