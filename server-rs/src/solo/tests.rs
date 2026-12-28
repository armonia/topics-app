use super::*;

#[test]
fn every_line_of_the_list_is_read() {
    let lines = BUN_ROUTES.lines().filter(|l| !l.starts_with('#')).count();
    assert!(lines > 400, "{lines}");
    assert_eq!(bun_routes().len(), lines);
}

/// The three an agent made up on 28/12, which almost brought Bun back.
#[test]
fn an_address_bun_never_had_is_no_route() {
    for path in ["/api/topics/", "/api/chat/history", "/api/sessions/5f0c1d9a/messages"] {
        assert!(!bun_serves(&Method::GET, path, false), "{path}");
    }
    for (method, path) in [(Method::OPTIONS, "/api/topics"), (Method::PUT, "/api/topics"), (Method::GET, "/api/topics/a/b/c/d"), (Method::GET, "/__made-up")] {
        assert!(!bun_serves(&method, path, false), "{method} {path}");
    }
}

/// A real route no area claims, against the same server: the file the sentinel counts gets it.
#[tokio::test]
async fn a_route_of_bun_left_behind_is_said_to_the_sentinel_and_a_made_up_one_is_not() {
    use tower::ServiceExt;
    let home = std::env::temp_dir().join(format!("solo-left-behind-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("server-engine"), "rust").unwrap();
    // The only test of this binary that reads it.
    std::env::set_var("TOPICS_HOME", &home);
    let server: Router = Router::new().fallback(not_ported);
    for path in ["/api/topics/", "/api/chat/history", "/api/sessions/x/messages", "/api/topics", "/api/app-settings"] {
        let request = Request::get(path).body(axum::body::Body::empty()).unwrap();
        assert_eq!(server.clone().oneshot(request).await.unwrap().status(), StatusCode::NOT_FOUND, "{path}");
    }
    let said = std::fs::read_to_string(home.join("server-engine-not-ported.log")).unwrap();
    let said: Vec<&str> = said.lines().filter_map(|l| l.split_once(' ')).map(|l| l.1).collect();
    assert_eq!(said, ["GET /api/topics", "GET /api/app-settings"]);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_route_of_bun_is_one_in_every_shape() {
    for (method, path) in [
        (Method::GET, "/api/topics"),
        (Method::GET, "/api/topics/abc"),
        (Method::PATCH, "/api/auth/devices/d1"),
        (Method::DELETE, "/api/connections/c1/renew"),
        (Method::GET, "/__daemon/idle"),
    ] {
        assert!(bun_serves(&method, path, false), "{method} {path}");
    }
    let test_route = "/api/test/tasks/t1/landing";
    assert!(bun_serves(&Method::POST, test_route, true) && !bun_serves(&Method::POST, test_route, false));
}
