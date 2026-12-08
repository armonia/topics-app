//! The reserve asks before it is spent (owner request: "warn and stop saying do you want to continue? ... and
//! block only on explicit user confirmation").
//!
//! Before: with every other subscription out for the week and the last one over its own cap, the proxy fell to the
//! paid API keys, which refuse Claude Code requests with "credit balance is too low", and every turn died on that
//! sentence while the last account still had 5% of the week. Now the proxy stops there with an answer of its own
//! that names the reserve and how to unlock it; a confirmation lifts the caps up to the account's real limit until
//! the earliest reset (or 24 h), and the requests flow again.
use super::Sb;
use super::acct::{self, Account, now_ms};
use serde_json::{Value, json};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

/// When the last "Ti aspetta" entry went out (0 = none open) and its id, to close it on the yes.
static NOTICE_AT: AtomicU64 = AtomicU64::new(0);
static NOTICE_ID: Mutex<Option<String>> = Mutex::new(None);

/// Error type the clients recognise (Topics shows "Continue on the reserve" on it). Stable: do not rename.
pub const ERROR_TYPE: &str = "reserve_confirmation_required";
/// The sentence a stopped request reads. The `(resets_at: <ISO UTC>)` tail is the machine-readable end of the wait: a
/// client that runs unattended (Topics' card dispatcher) holds its work until then instead of counting a failed attempt,
/// and does not need to know anything about this proxy to do it. The human part stays as it was.
pub fn reserve_message(left: &str, until_text: &str, reset_secs: Option<f64>) -> String {
    let tail = reset_secs
        .and_then(|e| chrono::DateTime::from_timestamp(e as i64, 0))
        .map(|d| format!(" (resets_at: {})", d.format("%Y-%m-%dT%H:%M:%SZ")))
        .unwrap_or_default();
    format!("Only the reserve is left: {left}. Every other account is out until {until_text}. Confirm to continue on the reserve (POST /api/reserve-confirm), or wait.{tail}")
}

/// The confirmation lasts until the earliest reset it can read, never longer than this.
const MAX_CONFIRM_MS: f64 = 24.0 * 3_600_000.0;
const FILE: &str = "reserve-confirmed.json";

impl Sb {
    /// Epoch ms until which the user said "continue on the reserve"; 0 when not confirmed or expired.
    pub fn reserve_confirmed_until(&self) -> f64 {
        let until = super::read_json(&self.cfg.state.join(FILE)).and_then(|v| v.get("until").and_then(|u| u.as_f64())).unwrap_or(0.0);
        if until > now_ms() { until } else { 0.0 }
    }

    /// Accounts held back only by a cap of ours (not by Anthropic): these are the reserve.
    pub fn reserve_accounts(&self, accounts: &[Account]) -> Vec<Account> {
        let now = now_ms();
        let g = self.lock();
        accounts.iter().filter(|a| !a.disabled && acct::is_available(&a.token, a.expires_at, &g.sm, now) && acct::is_over_cap(a, &g.sm, now)).cloned().collect()
    }

    /// The answer that stops a request on the reserve, with what is left of it and how to unlock it. A 400 and not a
    /// 429: the Claude CLI and Topics retry a 429 on their own, and only the user may answer this one.
    pub fn reserve_stop(&self, reserve: &[Account]) -> axum::http::Response<axum::body::Body> {
        let now = now_ms();
        let left: Vec<String> = {
            let g = self.lock();
            reserve
                .iter()
                .map(|a| {
                    let st = g.sm.get(&a.token);
                    let used = acct::effective_utilization(st, false, now).max(acct::effective_utilization(st, true, now));
                    format!("{} ({}% left)", a.display(), ((1.0 - used) * 100.0).round().max(0.0))
                })
                .collect()
        };
        let msg = reserve_message(&left.join(", "), &self.earliest_reset_text(), self.earliest_reset_secs());
        self.log("reserve", &msg);
        self.notify_reserve(&left.join(", "));
        self.log_event("reserve-stop", json!({"accounts": reserve.iter().map(|a| a.display().to_string()).collect::<Vec<_>>()}));
        super::proxy::json_response(400, json!({"type": "error", "error": {"type": ERROR_TYPE, "message": msg}}))
    }

    /// POST /api/reserve-confirm: `{"confirm": true}` unlocks, `{"confirm": false}` locks again.
    pub fn reserve_confirm(&self, body: &Value) -> Value {
        let path = self.cfg.state.join(FILE);
        if body.get("confirm").and_then(|c| c.as_bool()) == Some(false) {
            let _ = std::fs::remove_file(&path);
            self.invalidate_accounts();
            self.log_activity("reserve-locked", json!({}));
            return json!({"ok": true, "confirmed": false});
        }
        let now = now_ms();
        let reset = {
            let g = self.lock();
            acct::earliest_reset(&g.sm, now).map(|s| s * 1000.0)
        };
        let until = reset.filter(|r| *r > now).unwrap_or(now + MAX_CONFIRM_MS).min(now + MAX_CONFIRM_MS);
        let _ = super::write_atomic(&path, json!({"until": acct::num(until), "at": acct::num(now)}).to_string().as_bytes());
        self.invalidate_accounts();
        self.close_reserve_notice();
        self.log_activity("reserve-confirmed", json!({"until": acct::num(until)}));
        json!({"ok": true, "confirmed": true, "until": acct::num(until), "untilText": acct::hhmm_local(until / 1000.0)})
    }

    /// "Ti aspetta" says it where the user is not looking at a chat (a turn from WhatsApp stops the same way):
    /// one entry per 30 min, same `key` so it replaces itself, closed by the confirmation.
    fn notify_reserve(&self, left: &str) {
        let Some(target) = self.cfg.attesa_url.clone() else { return };
        let now = now_ms() as u64;
        let last = NOTICE_AT.load(Ordering::Relaxed);
        if last != 0 && now.saturating_sub(last) < super::apikey::NOTICE_WINDOW_MS {
            return;
        }
        NOTICE_AT.store(now, Ordering::Relaxed);
        let body = json!({
            "tipo": "decisione",
            "key": "riserva-claude",
            "from": "hub-service",
            "title": "Claude è fermo sulla riserva: continuare?",
            "why": format!("Gli altri abbonamenti sono finiti, resta {left}. I turni sono fermi finché non confermi: «Continua sulla riserva» sotto il turno in Topics, oppure curl -s -X POST http://127.0.0.1:3335/api/reserve-confirm -d '{{\"confirm\":true}}'."),
        })
        .to_string();
        let client = self.http.clone();
        tokio::spawn(async move {
            let r = client.post(&target).header("content-type", "application/json").body(body).timeout(std::time::Duration::from_secs(30)).send().await;
            match r {
                Ok(x) if x.status().is_success() => {
                    let id = x.bytes().await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.pointer("/row/id").and_then(|i| i.as_str()).map(String::from));
                    *NOTICE_ID.lock().unwrap_or_else(|p| p.into_inner()) = id;
                }
                _ => NOTICE_AT.store(0, Ordering::Relaxed),
            }
        });
    }

    fn close_reserve_notice(&self) {
        let Some(target) = self.cfg.attesa_url.clone() else { return };
        let Some(id) = NOTICE_ID.lock().unwrap_or_else(|p| p.into_inner()).take() else { return };
        NOTICE_AT.store(0, Ordering::Relaxed);
        let body = json!({"kind": "chiudi", "ref": id, "by": "hub-service", "note": "riserva confermata"}).to_string();
        let client = self.http.clone();
        tokio::spawn(async move {
            let _ = client.post(&target).header("content-type", "application/json").body(body).timeout(std::time::Duration::from_secs(30)).send().await;
        });
    }

    pub fn reserve_status(&self) -> Value {
        let accounts = self.accounts();
        let reserve = self.reserve_accounts(&accounts);
        let until = self.reserve_confirmed_until();
        json!({"confirmed": until > 0.0, "until": acct::num(until), "reserve": reserve.iter().map(|a| a.display().to_string()).collect::<Vec<_>>()})
    }
}

/// With the reserve confirmed the caps stop counting (the account's own limit still does).
pub fn lift_caps(accounts: Vec<Account>) -> Vec<Account> {
    accounts
        .into_iter()
        .map(|mut a| {
            if a.cap5.is_some() || a.cap7.is_some() {
                a.cap5 = None;
                a.cap7 = None;
                a.cap_softened = true;
            }
            a
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_message_declares_the_reset_in_utc() {
        let m = reserve_message("a@b.c (1% left)", "09:00", Some(1_795_161_600.0));
        assert!(m.starts_with("Only the reserve is left: a@b.c (1% left). Every other account is out until 09:00."), "{m}");
        assert!(m.ends_with(" (resets_at: 2026-11-20T08:00:00Z)"), "{m}");
        assert!(!reserve_message("x", "unknown", None).contains("resets_at"));
    }

    #[test]
    fn lifted_caps_keep_the_reserve_mark() {
        let mut a = Account { name: "a".into(), label: String::new(), token: "t".into(), creds: Value::Null, expires_at: 0.0, priority: 0.0, disabled: false, cap5: Some(0.95), cap7: Some(0.6), cap_override: (None, None), cap_softened: false };
        a = lift_caps(vec![a]).remove(0);
        assert_eq!((a.cap5, a.cap7, a.cap_softened), (None, None, true));
    }
}
