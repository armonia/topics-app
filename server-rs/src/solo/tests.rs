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

/// Were one of these missing in Rust, the sentinel has to hear about it.
#[test]
fn what_is_really_asked_for_is_a_route_of_bun() {
    let asked = include_str!("asked.txt").lines().filter(|l| !l.starts_with('#'));
    let unknown: Vec<&str> = asked.filter(|line| line.split_once(' ').is_none_or(|(method, path)| !bun_serves(&method.parse().unwrap(), path, false))).collect();
    assert!(unknown.is_empty(), "{unknown:#?}");
}

/// A prefix kept whole takes in its own family, not the addresses beside it.
#[test]
fn a_made_up_address_beside_a_whole_family_is_no_route() {
    for path in ["/api/history", "/api/hubs/overview", "/api/switchboards", "/api/scheduled-job/a1", "/api/sessions/a1/waits", "/api/sessions/a1/command-runs/r1", "/api/usage/budgets", "/api/providers/endpoints/free-router/v2/models"] {
        assert!(!bun_serves(&Method::GET, path, false), "{path}");
    }
}

/// The guard counted these as missing routes: no server ever had them.
#[test]
fn a_family_of_bun_keeps_only_its_real_addresses() {
    for (method, path) in [(Method::GET, "/api/agent-configs"), (Method::POST, "/api/agent-config/xyz"), (Method::GET, "/api/agent-config/xyz"), (Method::DELETE, "/api/history/x"), (Method::PUT, "/api/history/x")] {
        assert!(!bun_serves(&method, path, false), "{method} {path}");
    }
    for (method, path) in [(Method::GET, "/api/agent-config"), (Method::GET, "/api/agent-config/persona"), (Method::POST, "/api/agent-config/persona"), (Method::POST, "/api/agent-config/chat"), (Method::POST, "/api/agent-config/job"), (Method::POST, "/api/agent-config/route"), (Method::GET, "/api/history/x"), (Method::POST, "/api/history/x")] {
        assert!(bun_serves(&method, path, false), "{method} {path}");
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
    for path in ["/api/topics/", "/api/chat/history", "/api/sessions/x/messages", "/api/topics", "/api/app-settings", "/api/hub/overview", "/api/history/a1"] {
        let request = Request::get(path).body(axum::body::Body::empty()).unwrap();
        assert_eq!(server.clone().oneshot(request).await.unwrap().status(), StatusCode::NOT_FOUND, "{path}");
    }
    let said = std::fs::read_to_string(home.join("server-engine-not-ported.log")).unwrap();
    let said: Vec<&str> = said.lines().filter_map(|l| l.split_once(' ')).map(|l| l.1).collect();
    assert_eq!(said, ["GET /api/topics", "GET /api/app-settings", "GET /api/hub/overview", "GET /api/history/a1"]);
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
