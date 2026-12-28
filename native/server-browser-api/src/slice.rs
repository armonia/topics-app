//! The one place this crate meets a server. `topics-server-core` (`Ctx`,
//! `Reply`, `Slice`) is not published yet: when it is, the adapter is written
//! here and nothing else moves.

/// `TOPICS_RUST_BROWSER=1` switches the slice on; off by default.
pub const SWITCH: &str = "TOPICS_RUST_BROWSER";
pub const ID: &str = "browser_api";

pub fn enabled() -> bool {
    std::env::var(SWITCH).is_ok_and(|v| v == "1")
}

/// The paths a server routes here while the engine stays in Bun. A method or a
/// query `stateless` does not answer goes on to Bun.
pub const PATHS: [&str; 5] = [
    "/api/browser/recorder.js",
    "/api/browsers/framable",
    "/api/browsers/port-listening",
    "/api/browsers/nav-error-log",
    "/api/browsers/data-store-keep-list",
];

/// Whether `stateless` answers this request: asked before the body is read, so
/// that everything else reaches Bun untouched.
pub fn claims(method: &str, path: &str, query: &[(String, String)]) -> bool {
    match path {
        "/api/browser/recorder.js" | "/api/browsers/port-listening" => method == "GET",
        "/api/browsers/framable" => method != "OPTIONS",
        "/api/browsers/nav-error-log" => method == "POST",
        "/api/browsers/data-store-keep-list" => method == "GET" && query.iter().find(|(k, _)| k == "levels").is_some_and(|(_, v)| v == "2"),
        _ => false,
    }
}
