//! Guard against tests talking to the real Topics server or reading the real keychain (card 9c0a9b9c).
//! Active in unit tests (`cfg(test)`) and in integration tests, whose binaries live in a `deps` folder of the target dir.

/// True when this process is a cargo test binary.
pub fn under_test() -> bool {
    cfg!(test)
        || std::env::current_exe().ok().is_some_and(|p| p.parent().and_then(|d| d.file_name()).is_some_and(|n| n == "deps"))
}

/// True when the URL points at the default local Topics address (the production port).
pub fn is_prod_url(url: &str) -> bool {
    let rest = url.split("://").nth(1).unwrap_or(url);
    let host = rest.split('/').next().unwrap_or("");
    matches!(host, "127.0.0.1:3333" | "localhost:3333" | "[::1]:3333" | "0.0.0.0:3333")
}

/// Err with the guard message when a test is about to contact the production address.
pub fn check_url(url: &str) -> Result<(), String> {
    if under_test() && is_prod_url(url) {
        return Err(format!("GUARD: test contacting the production Topics server ({url}); put a fake server address in engine.json of a temp home"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_production_address_in_tests() {
        assert!(check_url("https://127.0.0.1:3333/api/topics/streaming").unwrap_err().contains("GUARD"));
        assert!(check_url("https://localhost:3333").is_err());
        assert!(check_url("http://127.0.0.1:40123/x").is_ok());
    }

    #[test]
    fn engine_call_without_engine_json_hits_the_guard() {
        let home = std::env::temp_dir().join(format!("guard-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let r = std::panic::catch_unwind(|| crate::engine::topics_base(&home));
        let _ = std::fs::remove_dir_all(&home);
        assert!(r.is_err(), "topics_base must not fall back to production");
        let e = crate::engine::call(&crate::engine::http(1), "GET", "https://127.0.0.1:3333/api/x", None).unwrap_err();
        assert!(e.contains("GUARD"), "{e}");
    }
}
