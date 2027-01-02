//! OAuth token refresh (refreshAccountToken of dashboard.mjs). One refresh at a time per account; a caller that
//! waited behind another refresh of the same token gets that result instead of spending a second refresh, so N
//! concurrent requests that hit an expired token cost one call to the OAuth endpoint.
use super::acct::{AcctState, fingerprint, now_ms, num};
use super::{Sb, write_atomic};
use serde_json::{Value, json};
use std::sync::Arc;

const REFRESH_BUFFER_MS: f64 = 60.0 * 60_000.0;
const REFRESH_MAX_RETRIES: u32 = 3;
const DEFAULT_SCOPES: &str = "user:profile user:inference user:sessions:claude_code user:mcp_servers";

pub struct RefreshOutcome {
    pub ok: bool,
    pub skipped: bool,
    pub access_token: Option<String>,
    pub expires_at: f64,
    pub error: Option<String>,
}

impl RefreshOutcome {
    pub(super) fn fail(e: impl Into<String>) -> RefreshOutcome {
        RefreshOutcome { ok: false, skipped: false, access_token: None, expires_at: 0.0, error: Some(e.into()) }
    }

    pub fn to_json(&self) -> Value {
        if !self.ok {
            return json!({"ok": false, "error": self.error.clone().unwrap_or_default()});
        }
        if self.skipped {
            return json!({"ok": true, "skipped": true});
        }
        json!({"ok": true, "accessToken": self.access_token, "expiresAt": num(self.expires_at)})
    }
}

struct Parsed {
    ok: bool,
    access: String,
    refresh: Option<String>,
    expires_in: f64,
    error: String,
    retriable: bool,
    invalid_grant: bool,
}

/// parseRefreshResponse of lib.mjs.
fn parse_refresh(status: u16, body: &str) -> Parsed {
    let mut p = Parsed { ok: false, access: String::new(), refresh: None, expires_in: 0.0, error: String::new(), retriable: false, invalid_grant: false };
    if (200..300).contains(&status) {
        match serde_json::from_str::<Value>(body) {
            Ok(d) => {
                let s = |a: &str, b: &str| d.get(a).or_else(|| d.get(b)).and_then(|x| x.as_str()).filter(|x| !x.is_empty()).map(String::from);
                match s("access_token", "accessToken") {
                    Some(a) => {
                        p.ok = true;
                        p.access = a;
                        p.refresh = s("refresh_token", "refreshToken");
                        p.expires_in = d.get("expires_in").or_else(|| d.get("expiresIn")).and_then(|x| x.as_f64()).unwrap_or(0.0);
                    }
                    None => p.error = "No access_token in response".into(),
                }
            }
            Err(e) => p.error = format!("Invalid JSON: {e}"),
        }
        return p;
    }
    p.retriable = status == 429 || status >= 500;
    p.error = format!("HTTP {status}");
    if let Ok(d) = serde_json::from_str::<Value>(body) {
        let raw = d.get("error_description").or_else(|| d.get("error")).or_else(|| d.get("message"));
        if let Some(raw) = raw {
            p.error = match raw {
                Value::String(s) => s.clone(),
                Value::Object(o) => o.get("message").and_then(|m| m.as_str()).map(String::from).unwrap_or_else(|| raw.to_string()),
                _ => raw.to_string(),
            };
        }
        let e = d.get("error");
        p.invalid_grant = e.and_then(|e| e.get("type")).or(e).and_then(|x| x.as_str()) == Some("invalid_grant");
    }
    p
}

impl Sb {
    async fn call_refresh(&self, refresh_token: &str, scopes: &Value) -> Parsed {
        let scope = match scopes {
            Value::Array(a) => a.iter().filter_map(|s| s.as_str()).collect::<Vec<_>>().join(" "),
            Value::String(s) => s.replace(',', " "),
            _ => DEFAULT_SCOPES.to_string(),
        };
        let mut body = json!({"grant_type": "refresh_token", "refresh_token": refresh_token});
        if !self.cfg.oauth_client_id.is_empty() {
            body["client_id"] = json!(self.cfg.oauth_client_id);
        }
        if !scope.is_empty() {
            body["scope"] = json!(scope);
        }
        let build = |c: &reqwest::Client| c.post(&self.cfg.oauth_url).header("content-type", "application/json").body(body.to_string()).timeout(std::time::Duration::from_secs(25));
        match self.route.send(build).await.0 {
            Ok(r) => {
                let st = r.status().as_u16();
                match r.text().await {
                    Ok(t) => parse_refresh(st, &t),
                    Err(e) => Parsed { ok: false, access: String::new(), refresh: None, expires_in: 0.0, error: format!("response stream: {e}"), retriable: true, invalid_grant: false },
                }
            }
            Err(e) => Parsed { ok: false, access: String::new(), refresh: None, expires_in: 0.0, error: if e.is_timeout() { "timeout".into() } else { e.to_string() }, retriable: true, invalid_grant: false },
        }
    }

    fn refresh_lock(&self, name: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut m = self.refresh_locks.lock().unwrap_or_else(|p| p.into_inner());
        m.entry(name.to_string()).or_default().clone()
    }

    /// `seen_token`: the token the caller saw fail. If the file already holds another one when the lock is taken,
    /// somebody refreshed in the meantime and that refresh is the answer.
    pub async fn refresh_account(&self, name: &str, force: bool, seen_token: Option<&str>) -> RefreshOutcome {
        let lock = self.refresh_lock(name);
        let _held = lock.lock().await;
        // Il passaggio del posto non taglia un rinnovo, e chi il posto l'ha passato non rinnova: lo fa il successore.
        let _turn = crate::handover::refresh_turn().await;
        if crate::handover::frozen() {
            return self.await_heir_refresh(name, seen_token).await;
        }
        // Fra hub di epoche diverse (passaggio del nodo principale) rinnova solo chi ha l'epoca più alta, uno alla volta.
        let _lease = match super::epoch::acquire(&self.cfg.accounts_dir(), self.cfg.epoch) {
            Ok(l) => l,
            Err(e) => {
                self.log("refresh", &format!("{name}: rinnovo rifiutato: {e}"));
                return RefreshOutcome::fail(e.to_string());
            }
        };
        let file = self.account_file(name);
        let raw: Value = match std::fs::read(&file).map_err(|e| e.to_string()).and_then(|b| serde_json::from_slice(&b).map_err(|e| e.to_string())) {
            Ok(v) => v,
            Err(e) => {
                self.log("refresh", &format!("Failed to read account file for {name}: {e}"));
                return RefreshOutcome::fail(format!("Cannot read account file: {e}"));
            }
        };
        let Some(oauth) = raw.get("claudeAiOauth").cloned() else { return RefreshOutcome::fail("No claudeAiOauth in credentials") };
        let label = std::fs::read_to_string(self.account_side(name, "label")).map(|s| s.trim().to_string()).ok().filter(|s| !s.is_empty()).unwrap_or_else(|| name.to_string());
        let old_token = oauth.get("accessToken").and_then(|t| t.as_str()).unwrap_or("").to_string();
        let expires_at = oauth.get("expiresAt").and_then(|t| t.as_f64()).unwrap_or(0.0);
        if let Some(seen) = seen_token {
            if !old_token.is_empty() && old_token != seen {
                self.log("refresh", &format!("{name}: already refreshed by a concurrent request, reusing it"));
                return RefreshOutcome { ok: true, skipped: false, access_token: Some(old_token), expires_at, error: None };
            }
        }
        if !force && !(expires_at != 0.0 && expires_at - now_ms() <= REFRESH_BUFFER_MS) {
            self.log("refresh", &format!("{name}: token still valid, skipping refresh"));
            return RefreshOutcome { ok: true, skipped: true, access_token: None, expires_at: 0.0, error: None };
        }
        let Some(rt) = oauth.get("refreshToken").and_then(|t| t.as_str()).filter(|t| !t.is_empty()).map(String::from) else {
            self.log("refresh", &format!("{name}: no refresh token available"));
            return RefreshOutcome::fail("No refresh token");
        };
        let old_fp = fingerprint(&old_token);
        let scopes = oauth.get("scopes").cloned().unwrap_or(Value::Null);
        let mut res = self.call_refresh(&rt, &scopes).await;
        for attempt in 1..REFRESH_MAX_RETRIES {
            if res.ok || !res.retriable {
                break;
            }
            let delay = 1000u64 << (attempt - 1);
            self.log("refresh", &format!("{name}: attempt {attempt} failed ({}), retrying in {delay}ms...", res.error));
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            res = self.call_refresh(&rt, &scopes).await;
        }
        if !res.ok {
            self.log("refresh", &format!("{name}: refresh failed after retries: {}", res.error));
            self.lock().refresh_failures.insert(
                name.to_string(),
                json!({"error": res.error, "retriable": res.retriable, "invalidGrant": res.invalid_grant, "ts": num(now_ms()), "fp": old_fp}),
            );
            self.log_activity("refresh-failed", json!({"account": label, "error": res.error, "retriable": res.retriable}));
            return RefreshOutcome::fail(res.error);
        }
        let new_exp = if res.expires_in != 0.0 { now_ms() + res.expires_in * 1000.0 } else { now_ms() + 8.0 * 3_600_000.0 };
        let mut new_creds = raw.clone();
        new_creds["claudeAiOauth"]["accessToken"] = json!(res.access);
        if let Some(r) = &res.refresh {
            new_creds["claudeAiOauth"]["refreshToken"] = json!(r);
        }
        new_creds["claudeAiOauth"]["expiresAt"] = num(new_exp);
        if let Err(e) = write_atomic(&file, serde_json::to_string_pretty(&new_creds).unwrap_or_default().as_bytes()) {
            self.log("refresh", &format!("CRITICAL: {name}: refresh succeeded but file write failed: {e}"));
            return RefreshOutcome::fail(format!("File write failed: {e}"));
        }
        let new_fp = fingerprint(&res.access);
        self.log("refresh", &format!("{name}: token refreshed successfully (fp {old_fp} -> {new_fp})"));
        self.migrate_state(&old_token, &res.access, &old_fp, &new_fp, name);
        if self.active_token().as_deref() == Some(old_token.as_str()) {
            if let Err(e) = self.write_active(&new_creds) {
                self.log("warn", &format!("{name}: active credentials update failed after refresh: {e}"));
            }
        }
        self.invalidate_accounts();
        self.lock().refresh_failures.remove(name);
        self.log_activity("token-refreshed", json!({"account": label}));
        RefreshOutcome { ok: true, skipped: false, access_token: Some(res.access), expires_at: new_exp, error: None }
    }

    pub(crate) fn migrate_state(&self, old_token: &str, new_token: &str, old_fp: &str, new_fp: &str, name: &str) {
        {
            let mut g = self.lock();
            // Moved whole: a new token is not a new measure, and it does not lift a block.
            if let Some(o) = g.sm.map.remove(old_token) {
                g.sm.map.insert(new_token.to_string(), AcctState { name: name.to_string(), expired: false, ..o });
            }
            if let Some(v) = g.hist5.map.remove(old_fp) {
                g.hist5.map.insert(new_fp.to_string(), v);
            }
            if let Some(v) = g.hist7.map.remove(old_fp) {
                g.hist7.map.insert(new_fp.to_string(), v);
            }
            if let Some(ps) = g.persisted.remove(old_fp) {
                g.persisted.insert(new_fp.to_string(), ps);
            }
            if let Some(rh) = g.rate_headers.remove(old_token) {
                g.rate_headers.insert(new_token.to_string(), rh);
            }
        }
        self.save_persisted();
        self.save_history();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 22/12: the renewal stamped a reading of two days before with the time of the renewal.
    #[test]
    fn a_renewed_token_keeps_the_date_of_its_last_reading() {
        let d = std::env::temp_dir().join(format!("sb-migrate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let sb = Sb::open(super::super::Config::bench(&d));
        let read_at = now_ms() - 2.0 * 86_400_000.0;
        {
            let mut g = sb.lock();
            let row = json!({"utilization7d": 0.4, "updatedAt": num(read_at)});
            g.sm.hydrate("old-tok", "auto-1", &row);
            g.persisted.insert("old-fp".into(), row);
        }
        sb.migrate_state("old-tok", "new-tok", "old-fp", "new-fp", "auto-1");
        let st = sb.lock().sm.get("new-tok").cloned().unwrap();
        assert_eq!(st.utilization7d, 0.4);
        assert_eq!(st.updated_at, read_at);
        let disk: serde_json::Value = serde_json::from_slice(&std::fs::read(d.join("account-state.json")).unwrap()).unwrap();
        assert_eq!(disk["new-fp"]["updatedAt"].as_f64(), Some(read_at), "{disk}");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 25/12: a refusal stamped a reading of five days before with the time of the refusal.
    #[test]
    fn a_refusal_keeps_the_date_of_the_last_reading() {
        let d = std::env::temp_dir().join(format!("sb-refusal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let sb = Sb::open(super::super::Config::bench(&d));
        let read_at = now_ms() - 5.0 * 86_400_000.0;
        let fp = super::super::acct::fingerprint("tok");
        {
            let mut g = sb.lock();
            let row = json!({"utilization7d": 0.41, "updatedAt": num(read_at)});
            g.sm.hydrate("tok", "auto-2", &row);
            g.persisted.insert(fp.clone(), row);
        }
        let on_disk = || -> serde_json::Value { serde_json::from_slice(&std::fs::read(d.join("account-state.json")).unwrap()).unwrap() };
        sb.mark_limited("tok", "auto-2", 6.0 * 3600.0, "permission");
        // a refused answer that says the status and no use
        let h = super::super::acct::Headers::from([("anthropic-ratelimit-unified-status".to_string(), "rejected".to_string())]);
        sb.update_account_state("tok", "auto-2", &h, None, false);
        assert_eq!(sb.lock().sm.get("tok").unwrap().updated_at, read_at);
        assert_eq!(on_disk()[&fp]["updatedAt"].as_f64(), Some(read_at));
        assert_eq!(sb.rate_limits_for("tok", &fp, "auto-2", false)["fetchedAt"].as_f64(), Some(read_at));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_renewed_token_keeps_its_block() {
        let d = std::env::temp_dir().join(format!("sb-migrate-block-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let sb = Sb::open(super::super::Config::bench(&d));
        sb.mark_limited("old-tok", "auto-3", 6.0 * 3600.0, "permission");
        let before = sb.lock().sm.get("old-tok").cloned().unwrap();
        let fp = |t: &str| super::super::acct::fingerprint(t);
        sb.migrate_state("old-tok", "new-tok", &fp("old-tok"), &fp("new-tok"), "auto-3");
        let st = sb.lock().sm.get("new-tok").cloned().unwrap();
        assert!(st.limited);
        assert_eq!(st.retry_after, before.retry_after);
        assert_eq!(st.block_kind.as_deref(), Some("permission"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn parse_refresh_like_lib() {
        let p = parse_refresh(200, r#"{"access_token":"a","refresh_token":"r","expires_in":3600}"#);
        assert!(p.ok && p.access == "a" && p.refresh.as_deref() == Some("r") && p.expires_in == 3600.0);
        let p = parse_refresh(400, r#"{"error":"invalid_grant","error_description":"Refresh token expired"}"#);
        assert!(!p.ok && !p.retriable && p.invalid_grant && p.error == "Refresh token expired");
        let p = parse_refresh(503, "nope");
        assert!(p.retriable && p.error == "HTTP 503");
        let p = parse_refresh(200, r#"{"x":1}"#);
        assert_eq!(p.error, "No access_token in response");
    }
}
