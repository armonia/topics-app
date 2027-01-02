//! The allowlists by role: `lib/grants.ts`, `lib/node-scope.ts`, `lib/screen-scope.ts`
//! and `isIdentityExemptPath`. A route not named here is shut.

/// `^<prefix>[^/]+<suffix>$`
fn one_segment(path: &str, prefix: &str, suffix: &str) -> bool {
    path.strip_prefix(prefix)
        .and_then(|rest| rest.strip_suffix(suffix))
        .is_some_and(|id| !id.is_empty() && !id.contains('/'))
}

/// Paths that need no identity: the ways of getting one, and the two that
/// authenticate themselves (Stripe's signature, the primary switch secret).
pub fn is_identity_exempt_path(pathname: &str, method: &str) -> bool {
    let m = method.to_uppercase();
    matches!(
        pathname,
        "/api/auth/pair/request"
            | "/api/auth/pair/status"
            | "/api/auth/session"
            | "/api/billing/webhook"
            | "/api/nodes/primary/confirm"
    ) || (m == "POST" && pathname == "/api/nodes/delegated-requests")
        || (m == "GET" && one_segment(pathname, "/api/nodes/delegated-requests/", "/claim"))
        || (m == "POST" && one_segment(pathname, "/api/nodes/delegated-requests/", "/ack"))
        || (m == "DELETE" && one_segment(pathname, "/api/nodes/delegated-requests/", ""))
}

pub fn is_screen_allowed(pathname: &str, method: &str) -> bool {
    let m = method.to_uppercase();
    (m == "GET" || m == "HEAD")
        && matches!(
            pathname,
            "/api/system/screen-data" | "/api/system/screen-sessions"
        )
}

pub fn is_node_allowed(pathname: &str, method: &str) -> bool {
    let m = method.to_uppercase();
    let exact = matches!(
        (m.as_str(), pathname),
        ("POST" | "GET", "/api/nodes/runs")
            | ("GET", "/api/providers/snapshot")
            | ("GET", "/api/version")
            | ("GET", "/api/system/machine-metrics")
            | ("GET", "/api/system/machine-security")
            | ("GET", "/api/system/machine-readout")
            | ("GET", "/api/disk-space/map")
            | ("GET", "/api/nodes/worktrees")
            | ("PUT", "/api/nodes/worktree-policy")
            | ("POST", "/api/nodes/worktrees/gc")
            | ("PUT", "/api/nodes/primary/incoming")
            | ("POST", "/api/nodes/primary/commit")
            | ("POST", "/api/nodes/primary/have")
    );
    if exact {
        return true;
    }
    if one_segment(pathname, "/api/nodes/runs/", "") {
        return m == "GET" || m == "DELETE";
    }
    if m == "POST" {
        return one_segment(pathname, "/api/nodes/runs/", "/answers");
    }
    m == "GET" && ["/bundle", "/media"].iter().any(|part| one_segment(pathname, "/api/nodes/runs/", part))
}

/// `^Topics\/\S+ \(([^)]*)\)`: the user agent a Topics server sends to its nodes.
fn is_topics_server_agent(ua: &str) -> bool {
    let Some(rest) = ua.strip_prefix("Topics/") else {
        return false;
    };
    let Some((version, tail)) = rest.split_once(' ') else {
        return false;
    };
    !version.is_empty()
        && !version.chars().any(crate::js::is_space)
        && tail.strip_prefix('(').is_some_and(|t| t.contains(')'))
}

pub fn should_learn_node(pathname: &str, user_agent: Option<&str>) -> bool {
    pathname.starts_with("/api/nodes/runs") && user_agent.is_some_and(is_topics_server_agent)
}

fn is_delegated_run_path(pathname: &str) -> bool {
    pathname == "/api/nodes/delegated-runs"
        || one_segment(pathname, "/api/nodes/delegated-runs/", "")
        || one_segment(pathname, "/api/nodes/delegated-runs/", "/bundle")
}

pub fn is_delegated_allowed(pathname: &str, method: &str) -> bool {
    let m = method.to_uppercase();
    if pathname == "/api/nodes/delegated-runs" {
        m == "POST"
    } else if one_segment(pathname, "/api/nodes/delegated-runs/", "") {
        m == "GET" || m == "DELETE"
    } else {
        m == "GET" && one_segment(pathname, "/api/nodes/delegated-runs/", "/bundle")
    }
}

pub fn is_guest_allowed_path(pathname: &str) -> bool {
    matches!(
        pathname,
        "/api/all-boards/tasks"
            | "/api/auth/shared"
            | "/api/auth/session"
            | "/api/auth/logout"
            | "/ws"
    ) || pathname.starts_with("/api/tasks/")
        || one_segment(pathname, "/api/topics/", "/messages")
        || pathname.starts_with("/api/messages/")
        || pathname.starts_with("/media/")
        || is_delegated_run_path(pathname)
}

pub fn is_guest_allowed_method(pathname: &str, method: &str) -> bool {
    let m = method.to_uppercase();
    if is_delegated_run_path(pathname) {
        return is_delegated_allowed(pathname, &m);
    }
    if matches!(m.as_str(), "GET" | "HEAD" | "OPTIONS") || pathname == "/api/auth/logout" {
        return true;
    }
    (m == "POST" || m == "PATCH")
        && (one_segment(pathname, "/api/tasks/", "")
            || one_segment(pathname, "/api/tasks/", "/comments")
            || one_segment(pathname, "/api/tasks/", "/run"))
}
