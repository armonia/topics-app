//! autoDiscoverAccount of dashboard.mjs: the active login (what Claude Code's `/login` just wrote) that no saved
//! account matches is saved as `auto-N`. Same token: nothing. Same refresh token or same email label: the saved
//! account is updated in place and its state moved to the new fingerprint. At most 5 auto accounts.
use super::acct::fingerprint;
use super::{Sb, read_json};
use serde_json::{Value, json};

const MAX_AUTO_ACCOUNTS: usize = 5;

impl Sb {
    fn trace_discovery(&self, outcome: &str, fp: &str, extra: &str) {
        let sig = format!("{fp}:{outcome}:{extra}");
        {
            let mut g = self.lock();
            if g.discovery_sig == sig {
                return;
            }
            g.discovery_sig = sig;
        }
        let fp = if fp.is_empty() { "-" } else { fp };
        self.log("discover", &format!("{outcome} (fp {fp}){}", if extra.is_empty() { String::new() } else { format!(" {extra}") }));
    }

    fn update_in_place(&self, name: &str, saved: &Value, creds: &Value, how: &str) {
        let _ = super::write_atomic(&self.account_file(name), serde_json::to_string_pretty(creds).unwrap_or_default().as_bytes());
        let old_tok = saved.pointer("/claudeAiOauth/accessToken").and_then(|t| t.as_str()).unwrap_or("");
        let new_tok = creds.pointer("/claudeAiOauth/accessToken").and_then(|t| t.as_str()).unwrap_or("");
        // The reading, the history and the persisted row follow the account to its new token.
        self.migrate_state(old_tok, new_tok, &fingerprint(old_tok), &fingerprint(new_tok), name);
        self.trace_discovery(&format!("known: {how} -> updated in place"), &fingerprint(new_tok), &format!("-> {name}"));
        self.invalidate_accounts();
        self.lock().active_cache = None;
    }

    /// `email` is the label of the new login when known (switchboard resolved it with a profile call; the proxy
    /// passes None and relies on the token and refresh-token match).
    pub fn discover_account(&self, email: Option<&str>) {
        if crate::handover::frozen() {
            return;
        }
        // The proxy calls this on every request: there the cached credentials are enough (a /login made outside
        // shows up within KC_CACHE_TTL), a fresh Keychain read each time was ~30 `security` processes a minute.
        let creds = if email.is_some() { self.read_active() } else { self.active_creds() };
        let Some(creds) = creds else {
            self.trace_discovery("bail: no token in keychain", "", "");
            return;
        };
        let Some(token) = creds.pointer("/claudeAiOauth/accessToken").and_then(|t| t.as_str()).filter(|t| !t.is_empty()).map(String::from) else {
            self.trace_discovery("bail: no token in keychain", "", "");
            return;
        };
        let fp = fingerprint(&token);
        // Already removed as a duplicate of another account with the same email: saving it again restarts the loop.
        let dup_of = self.lock().dedup_fps.get(&fp).cloned();
        if let Some(kept) = dup_of {
            self.trace_discovery("known: duplicate of", &fp, &format!("-> {kept}"));
            return;
        }
        let refresh = creds.pointer("/claudeAiOauth/refreshToken").and_then(|t| t.as_str()).unwrap_or("");
        let dir = self.cfg.state.join("accounts");
        let mut files: Vec<String> = std::fs::read_dir(&dir).map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".json")).collect()).unwrap_or_default();
        files.sort();
        // An unreadable account may be this very login: saving it again would make a duplicate.
        let mut saved_all: Vec<(String, Value)> = Vec::new();
        for f in &files {
            let name = f.trim_end_matches(".json").to_string();
            let Some(saved) = read_json(&dir.join(f)) else {
                self.trace_discovery("bail: unreadable account file", &fp, &format!("-> {name}"));
                return;
            };
            saved_all.push((name, saved));
        }
        // The exact token first, across every account: a refresh token shared by two files must never make one
        // overwrite the other while the login is already saved under its own name.
        let tok = |v: &Value, k: &str| v.pointer(&format!("/claudeAiOauth/{k}")).and_then(|t| t.as_str()).unwrap_or("").to_string();
        if let Some((name, _)) = saved_all.iter().find(|(_, s)| fingerprint(&tok(s, "accessToken")) == fp) {
            self.trace_discovery("known: exact token", &fp, &format!("-> {name}"));
            return;
        }
        for (name, saved) in &saved_all {
            let saved_rt = tok(saved, "refreshToken");
            if !saved_rt.is_empty() && saved_rt == refresh {
                self.update_in_place(name, saved, &creds, "same refreshToken");
                return;
            }
            if let Some(e) = email.filter(|e| !e.is_empty()) {
                let label = std::fs::read_to_string(self.account_side(name, "label")).map(|s| s.trim().to_string()).unwrap_or_default();
                if label == e {
                    self.update_in_place(name, saved, &creds, "same email");
                    return;
                }
            }
        }
        let idx = (1..).find(|i| !dir.join(format!("auto-{i}.json")).exists()).unwrap_or(1);
        if idx > MAX_AUTO_ACCOUNTS {
            self.trace_discovery("bail: auto-account cap reached", &fp, &format!("{}/{MAX_AUTO_ACCOUNTS}", idx - 1));
            return;
        }
        let name = format!("auto-{idx}");
        let _ = std::fs::create_dir_all(&dir);
        if super::write_atomic(&dir.join(format!("{name}.json")), serde_json::to_string_pretty(&creds).unwrap_or_default().as_bytes()).is_err() {
            return;
        }
        if let Some(e) = email.filter(|e| !e.is_empty()) {
            let _ = std::fs::write(self.account_side(&name, "label"), e);
        }
        if email.filter(|e| !e.is_empty()).is_none() {
            // No `.label` and no e-mail at hand: the lookup runs in the background, never on this (request) path.
            self.label_wake.notify_one();
        }
        let shown = email.filter(|e| !e.is_empty()).unwrap_or(&name).to_string();
        self.log_activity("account-discovered", json!({"name": name, "label": shown}));
        self.trace_discovery("NEW account saved", &fp, &format!("-> {name} ({shown})"));
        self.invalidate_accounts();
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Config, Sb};
    use serde_json::json;

    fn creds(t: &str, rt: &str) -> serde_json::Value {
        json!({"claudeAiOauth": {"accessToken": t, "refreshToken": rt, "expiresAt": 0}})
    }

    #[tokio::test]
    async fn login_removed_as_duplicate_is_not_saved_again() {
        // 19/11: /login of an account already saved with a longer token. Discover saved the login, the dedup in
        // load_profiles dropped it (shorter expiry), the next request saved it again, forever.
        let d = std::env::temp_dir().join(format!("sb-disc3-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let sb = Sb::open(Config::bench(&d));
        std::fs::create_dir_all(d.join("accounts")).unwrap();
        let long = json!({"claudeAiOauth": {"accessToken": "tok-long", "refreshToken": "rt-long", "expiresAt": 4_000_000_000_000u64}});
        std::fs::write(d.join("accounts/auto-4.json"), long.to_string()).unwrap();
        std::fs::write(d.join("accounts/auto-4.label"), "a@x").unwrap();
        let short = json!({"claudeAiOauth": {"accessToken": "tok-short", "refreshToken": "rt-short", "expiresAt": 3_000_000_000_000u64}});
        sb.write_active(&short).unwrap();
        sb.discover_account(None);
        assert!(d.join("accounts/auto-1.json").exists(), "the new login is saved first");
        std::fs::write(d.join("accounts/auto-1.label"), "a@x").unwrap();
        sb.invalidate_accounts();
        let _ = sb.load_profiles().await;
        assert!(!d.join("accounts/auto-1.json").exists(), "the dedup keeps the longer token");
        sb.discover_account(None);
        assert!(!d.join("accounts/auto-1.json").exists(), "a login already dropped as a duplicate must not come back");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn shared_refresh_token_never_overwrites_another_account() {
        let d = std::env::temp_dir().join(format!("sb-disc2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let sb = Sb::open(Config::bench(&d));
        std::fs::create_dir_all(d.join("accounts")).unwrap();
        std::fs::write(d.join("accounts/auto-1.json"), creds("tok-1", "rt-same").to_string()).unwrap();
        std::fs::write(d.join("accounts/auto-2.json"), creds("tok-2", "rt-same").to_string()).unwrap();
        sb.write_active(&creds("tok-2", "rt-same")).unwrap();
        sb.discover_account(None);
        let a1: serde_json::Value = serde_json::from_slice(&std::fs::read(d.join("accounts/auto-1.json")).unwrap()).unwrap();
        assert_eq!(a1["claudeAiOauth"]["accessToken"], "tok-1");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn new_login_is_saved_and_refreshed_one_updated() {
        let d = std::env::temp_dir().join(format!("sb-disc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let sb = Sb::open(Config::bench(&d));
        sb.write_active(&creds("tok-a", "rt-a")).unwrap();
        sb.discover_account(None);
        assert!(d.join("accounts/auto-1.json").exists());
        sb.discover_account(None);
        assert!(!d.join("accounts/auto-2.json").exists(), "same token: nothing new");
        sb.write_active(&creds("tok-a2", "rt-a")).unwrap();
        sb.discover_account(None);
        assert!(!d.join("accounts/auto-2.json").exists(), "same refresh token: updated in place");
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(d.join("accounts/auto-1.json")).unwrap()).unwrap();
        assert_eq!(saved["claudeAiOauth"]["accessToken"], "tok-a2");
        sb.write_active(&creds("tok-b", "rt-b")).unwrap();
        sb.discover_account(Some("b@x"));
        assert_eq!(std::fs::read_to_string(d.join("accounts/auto-2.label")).unwrap(), "b@x");
        let _ = std::fs::remove_dir_all(&d);
    }
}
