//! Keep the channels tests away from the installed service, its data and the Keychain.

use std::path::Path;

/// True in unit tests, in integration test binaries (`deps` folder), and in a debug build launched by cargo:
/// the CLI children an integration test spawns inherit cargo's `CARGO_PKG_NAME`, so they are guarded too.
pub fn under_test() -> bool {
    cfg!(test)
        || std::env::var("JARVIS_CHANNELS_TEST").as_deref() == Ok("1")
        || (cfg!(debug_assertions) && std::env::var("CARGO_PKG_NAME").as_deref() == Ok(env!("CARGO_PKG_NAME")))
        || std::env::current_exe().ok().is_some_and(|p| p.parent().and_then(|d| d.file_name()).is_some_and(|n| n == "deps"))
}

pub(crate) fn check_data_path(path: &Path) -> Result<(), String> {
    if under_test() {
        let real = crate::service_home();
        let resolved_real = real.canonicalize().unwrap_or_else(|_| real.clone());
        let resolved_path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        if path.starts_with(&real) || resolved_path.starts_with(resolved_real) {
            return Err("GUARD: a test is using the real data folder. Set JARVIS_CHANNELS_HOME to a temp folder".into());
        }
    }
    Ok(())
}

/// Under test a secrets folder must live in the temp folder: anything else may be the real one.
pub(crate) fn check_secrets_path(path: &Path) -> Result<(), String> {
    if !under_test() {
        return Ok(());
    }
    let resolve = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let temp_roots = [std::env::temp_dir(), "/tmp".into(), "/private/tmp".into()];
    let inside = |p: &Path| temp_roots.iter().any(|root| p.starts_with(root) || p.starts_with(resolve(root)));
    if inside(path) && inside(&resolve(path)) {
        return Ok(());
    }
    Err(format!("GUARD: a test is using the secrets folder {}, outside the temp folder. Point JC_SECRETS_DIR at a temp folder", path.display()))
}

/// True when the URL points at the default local Topics address (the production port).
pub fn is_prod_url(url: &str) -> bool {
    let Ok(uri) = url.parse::<ureq::http::Uri>() else { return false };
    uri.port_u16() == Some(3333)
        && uri.host().is_some_and(|host| {
            host.trim_end_matches('.').eq_ignore_ascii_case("localhost")
                || matches!(host, "127.0.0.1" | "[::1]" | "0.0.0.0")
        })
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

    // @covers CHANNELS-04
    #[test]
    fn engine_call_without_engine_json_hits_the_guard() {
        use std::{io::ErrorKind, net::TcpListener, time::Duration};

        let probe = TcpListener::bind("127.0.0.1:0").unwrap();
        probe.set_nonblocking(true).unwrap();
        let proxy = ureq::Proxy::new(&format!("http://{}", probe.local_addr().unwrap())).unwrap();
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .proxy(Some(proxy))
            .timeout_global(Some(Duration::from_secs(1)))
            .build().into();
        let home = crate::test_home().join("no-engine-config");

        let base = crate::engine::topics_base_checked(&home);
        let production = "https://127.0.0.1:3333";
        let result = crate::engine::call(&agent, "GET", &format!("{production}/api/topics/streaming"), None);
        let connection = probe.accept();
        assert!(matches!(connection, Err(ref e) if e.kind() == ErrorKind::WouldBlock), "production request reached the probe: {result:?}");
        assert!(base.unwrap_err().contains("GUARD: no engine.json"));
        assert!(result.unwrap_err().contains("GUARD: test contacting the production Topics server"));
    }

    #[test]
    fn home_dir_is_never_the_real_data_folder() {
        let home = crate::resolve_home(None);
        assert!(!home.starts_with(crate::service_home()), "test home is the real folder: {}", home.display());
        let real = crate::service_home().display().to_string();
        let refused = std::panic::catch_unwind(|| crate::resolve_home(Some(real)));
        let message = *refused.expect_err("the real data folder must be refused").downcast::<String>().unwrap();
        assert!(message.contains("GUARD: a test is using the real data folder"), "{message}");
    }

    #[test]
    fn a_real_secrets_folder_is_refused() {
        // a folder outside the temp one; not `service_home`, which follows a HOME another test may swap meanwhile
        let real = concat!(env!("CARGO_MANIFEST_DIR"), "/secrets").to_string();
        let refused = std::panic::catch_unwind(|| crate::secrets::resolve_secrets_dir(Some(real)));
        let message = *refused.expect_err("the real secrets folder must be refused").downcast::<String>().unwrap();
        assert!(message.contains("GUARD: a test is using the secrets folder"), "{message}");
        let temp = crate::test_home().join("secrets").display().to_string();
        assert!(std::panic::catch_unwind(|| crate::secrets::resolve_secrets_dir(Some(temp))).is_ok());
    }

    #[test]
    fn lookup_never_reaches_the_keychain_in_tests() {
        let reached = std::cell::Cell::new(false);
        let value = crate::secrets::keychain_unless_test("guard-probe", "account", |_, _| {
            reached.set(true);
            Some("real secret".into())
        });
        assert!(!reached.get() && value.is_none(), "a test read the Keychain");
    }
}
