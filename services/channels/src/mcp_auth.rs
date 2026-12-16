//! The OAuth tokens of the MCP servers of a walled group (`rules.groups[].mcp.<name>.oauth`, 16/12). The CRM connector
//! takes OAuth only (access 1 hour, refresh 90 days rotating at every use). The walled claude cannot log in on its own:
//! no browser, and its sandbox opens neither the Keychain nor the service's folder. So the login is done once, outside
//! (`tools/mcp-oauth.py login`, the same consent a real MCP client does, with the account of the agent), and the
//! service keeps the tokens in its state: `<secrets>/mcp-oauth/<id>.json` (0600). At every walled turn with that server
//! the engine renews the access token here (`fresh_access`) and writes it into the `--mcp-config` FILE of the run
//! (`<run>/mcp.json`, 0600), which only claude's sandbox may read (`claudeProfile`): never in an argument, in the
//! environment, in spec.json or in the prompt. Argument and environment are out on purpose: any process of the same user
//! reads them (`sysctl KERN_PROCARGS2`, which Seatbelt does not gate), the guest's Bash included (16/12, measured).

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct State {
    pub token_url: String,
    pub client_id: String,
    pub refresh_token: String,
    pub access_token: String,
    /// Unix seconds.
    pub expires_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
}

/// An id names a file: letters, digits, `-` and `_`.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') && !id.starts_with('-')
}

pub fn state_file(secrets: &std::path::Path, id: &str) -> PathBuf {
    secrets.join("mcp-oauth").join(format!("{id}.json"))
}

/// A file only its owner reads (0600), written whole or not at all.
pub fn write_private(path: &std::path::Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let dir = path.parent().ok_or("percorso senza cartella")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
    f.write_all(text.as_bytes()).and_then(|_| f.sync_all()).map_err(|e| format!("{}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// The token endpoint, once: `(access, refresh, expires_in)`. The refresh token rotates: the new one replaces the old.
pub type Refresh<'a> = dyn Fn(&State) -> Result<(String, String, i64), String> + 'a;

pub fn refresh_over_http(s: &State) -> Result<(String, String, i64), String> {
    let agent: ureq::Agent = ureq::Agent::config_builder().http_status_as_error(false).timeout_global(Some(std::time::Duration::from_secs(30))).build().into();
    let mut form = vec![("grant_type", "refresh_token"), ("refresh_token", s.refresh_token.as_str()), ("client_id", s.client_id.as_str())];
    if let Some(r) = &s.resource {
        form.push(("resource", r.as_str()));
    }
    let mut resp = agent.post(&s.token_url).header("user-agent", "jarvis-channels").send_form(form).map_err(|e| format!("rinnovo del token: {e}"))?;
    let status = resp.status().as_u16();
    let body: serde_json::Value = resp.body_mut().read_json().unwrap_or_default();
    if status != 200 {
        return Err(format!("rinnovo del token: {status} {}", body.get("error").and_then(|v| v.as_str()).unwrap_or("?")));
    }
    let access = body.get("access_token").and_then(|v| v.as_str()).ok_or("rinnovo del token senza access_token")?;
    // a server that does not rotate keeps the old refresh token
    let refresh = body.get("refresh_token").and_then(|v| v.as_str()).unwrap_or(&s.refresh_token);
    Ok((access.to_string(), refresh.to_string(), body.get("expires_in").and_then(|v| v.as_i64()).unwrap_or(3600)))
}

/// An access token valid for at least `min_secs` more, renewed if needed. Under an
/// exclusive lock on `<id>.lock`, shared with `mcp-oauth.py`: the refresh token rotates, and two processes renewing at
/// once would burn one. On error nothing is written: the state stays as it was.
pub fn fresh_access(id: &str, min_secs: i64, refresh: &Refresh<'_>) -> Result<String, String> {
    fresh_access_in(&crate::secrets::secrets_dir(), id, min_secs, refresh)
}

pub fn fresh_access_in(secrets: &std::path::Path, id: &str, min_secs: i64, refresh: &Refresh<'_>) -> Result<String, String> {
    if !valid_id(id) {
        return Err(format!("gettone MCP «{id}»: nome non valido"));
    }
    let file = state_file(secrets, id);
    let lock_path = file.with_extension("lock");
    std::fs::create_dir_all(file.parent().unwrap()).map_err(|e| format!("{e}"))?;
    let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(&lock_path).map_err(|e| format!("{}: {e}", lock_path.display()))?;
    // SAFETY: flock on a descriptor we own; released when `lock` is dropped
    if unsafe { libc::flock(std::os::unix::io::AsRawFd::as_raw_fd(&lock), libc::LOCK_EX) } != 0 {
        return Err("gettone MCP: lucchetto non preso".into());
    }
    let text = std::fs::read_to_string(&file).map_err(|_| format!("gettone MCP «{id}» assente: serve `mcp-oauth.py login`"))?;
    let mut s: State = serde_json::from_str(&text).map_err(|e| format!("gettone MCP «{id}» illeggibile: {e}"))?;
    if s.expires_at - now() < min_secs {
        let (access, rotated, expires_in) = refresh(&s)?;
        s.access_token = access;
        s.refresh_token = rotated;
        s.expires_at = now() + expires_in;
        write_private(&file, &serde_json::to_string_pretty(&s).unwrap())?;
    }
    Ok(s.access_token)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn secrets(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jc-mcp-auth-{tag}-{}-{}", std::process::id(), now()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn state(expires_in: i64) -> State {
        State { token_url: "https://crm.example/token".into(), client_id: "c1".into(), refresh_token: "r1".into(), access_token: "a1".into(), expires_at: now() + expires_in, resource: None }
    }

    #[test]
    fn a_fresh_token_is_handed_over_without_renewing_and_an_old_one_rotates() {
        let dir = secrets("rotate");
        write_private(&state_file(&dir, "crm"), &serde_json::to_string(&state(3600)).unwrap()).unwrap();
        let calls = std::cell::Cell::new(0);
        let renew = |s: &State| {
            calls.set(calls.get() + 1);
            assert_eq!(s.refresh_token, "r1");
            Ok(("a2".to_string(), "r2".to_string(), 3600))
        };
        assert_eq!(fresh_access_in(&dir, "crm", 600, &renew).unwrap(), "a1");
        assert_eq!(calls.get(), 0, "valid for an hour: no renewal");
        // less than the turn needs: renewed, the refresh token rotates, the state stays private
        assert_eq!(fresh_access_in(&dir, "crm", 3700, &renew).unwrap(), "a2");
        assert_eq!(calls.get(), 1);
        let s: State = serde_json::from_str(&std::fs::read_to_string(state_file(&dir, "crm")).unwrap()).unwrap();
        assert_eq!((s.access_token.as_str(), s.refresh_token.as_str()), ("a2", "r2"));
        assert_eq!(std::fs::metadata(state_file(&dir, "crm")).unwrap().permissions().mode() & 0o777, 0o600);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_failed_renewal_or_a_missing_login_changes_nothing() {
        let dir = secrets("fail");
        assert!(fresh_access_in(&dir, "crm", 600, &|_: &State| unreachable!()).unwrap_err().contains("serve `mcp-oauth.py login`"));
        write_private(&state_file(&dir, "crm"), &serde_json::to_string(&state(10)).unwrap()).unwrap();
        let before = std::fs::read_to_string(state_file(&dir, "crm")).unwrap();
        let err = fresh_access_in(&dir, "crm", 600, &|_: &State| Err("rinnovo del token: 400 invalid_grant".into())).unwrap_err();
        assert!(err.contains("invalid_grant"), "{err}");
        assert_eq!(std::fs::read_to_string(state_file(&dir, "crm")).unwrap(), before);
        assert!(fresh_access_in(&dir, "../x", 600, &|_: &State| unreachable!()).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }
}
