//! The account API of :3335 (handleAPI of dashboard.mjs), plus the rate-limit probe that feeds /api/profiles.
use super::acct::{self, Headers, js_round, now_ms, num};
use super::proxy::{json_response, lower_headers};
use super::usage::{self, UsageRow};
use super::{PendingSession, Sb, parse_int, update_persisted};
use axum::body::Body;
use axum::http::{HeaderValue, Method, Response};
use bytes::Bytes;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

const RATE_LIMIT_CACHE_TTL: f64 = 5.0 * 60_000.0;
const PROBE_BACKOFF_MS: f64 = 60_000.0;
const PROBE_INPUT_TOKENS: f64 = 11.0;
const PROBE_OUTPUT_TOKENS: f64 = 5.0;
const STALE_SESSION_MS: f64 = 24.0 * 3_600_000.0;

fn query(q: &str, key: &str) -> Option<String> {
    q.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        (k == key).then(|| percent_decode(v))
    })
}

pub(crate) fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => {
                match u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16) {
                    Ok(x) => {
                        out.push(x);
                        i += 2;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn ok(v: Value) -> Response<Body> {
    json_response(200, v)
}

/// JSON.parse on a request body: a failure is the 500 {error} that the dashboard's outer catch writes.
fn parse_body(b: &Bytes) -> Result<Value, Response<Body>> {
    serde_json::from_slice(b).map_err(|e| json_response(500, json!({"error": format!("{e}")})))
}

fn str_field(v: &Value, k: &str) -> Option<String> {
    match v.get(k) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let mut c = std::process::Command::new("git");
    c.arg("-C").arg(cwd).args(args).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    let out = c.output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// _resolveWorktreeBranch: a Claude Code worktree branch (`worktree-*`) maps back to the feature branch.
fn resolve_worktree_branch(cwd: &str, detected: &str) -> String {
    if !detected.starts_with("worktree-") {
        return detected.to_string();
    }
    let git_dir = git(cwd, &["rev-parse", "--path-format=absolute", "--git-dir"]);
    let common = git(cwd, &["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if git_dir == common {
        return detected.to_string();
    }
    let cands: Vec<String> = git(cwd, &["branch", "--points-at", "HEAD"])
        .unwrap_or_default()
        .lines()
        .map(|b| b.trim_start_matches(['*', '+']).trim().to_string())
        .filter(|b| !b.is_empty() && !b.starts_with("worktree-"))
        .collect();
    if cands.len() == 1 {
        return cands[0].clone();
    }
    if cands.len() > 1 {
        return cands.iter().find(|b| b.contains('/')).unwrap_or(&cands[0]).clone();
    }
    for line in git(cwd, &["log", "--format=%D", "--max-count=30"]).unwrap_or_default().lines() {
        let refs: Vec<&str> = line.split(',').map(|r| r.trim()).filter(|r| !r.is_empty() && !r.starts_with("HEAD") && !r.starts_with("worktree-") && !r.starts_with("origin/") && !r.starts_with("tag:")).collect();
        if !refs.is_empty() {
            return refs.iter().find(|r| r.contains('/')).unwrap_or(&refs[0]).to_string();
        }
    }
    detected.to_string()
}

fn session_info(cwd: &str) -> (String, String, String) {
    let repo = match git(cwd, &["rev-parse", "--path-format=absolute", "--git-common-dir"]) {
        Some(c) => c.trim_end_matches(['/', '\\']).trim_end_matches(".git").trim_end_matches(['/', '\\']).to_string(),
        None => git(cwd, &["rev-parse", "--show-toplevel"]).unwrap_or_else(|| cwd.to_string()),
    };
    let branch = git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]).map(|h| resolve_worktree_branch(cwd, &h)).unwrap_or_else(|| "(no git)".into());
    let hash = git(cwd, &["rev-parse", "--short", "HEAD"]).unwrap_or_default();
    (repo, branch, hash)
}

fn refresh_branch(s: &mut PendingSession) {
    if let Some(head) = git(&s.cwd, &["rev-parse", "--abbrev-ref", "HEAD"]) {
        let cur = resolve_worktree_branch(&s.cwd, &head);
        if !cur.is_empty() && cur != s.branch {
            s.branch = cur;
            s.commit_hash = git(&s.cwd, &["rev-parse", "--short", "HEAD"]).unwrap_or_else(|| s.commit_hash.clone());
        }
    }
}

pub(crate) fn usage_row(e: &usage::RecentUsage, s: &PendingSession) -> Value {
    let mut m = Map::new();
    m.insert("ts".into(), num(e.ts));
    m.insert("repo".into(), json!(s.repo));
    m.insert("branch".into(), json!(s.branch));
    m.insert("commitHash".into(), json!(s.commit_hash));
    m.insert("model".into(), json!(e.model));
    m.insert("inputTokens".into(), num(e.input));
    m.insert("outputTokens".into(), num(e.output));
    m.insert("cacheReadTokens".into(), num(e.cache_read));
    m.insert("cacheCreationTokens".into(), num(e.cache_creation));
    m.insert("account".into(), json!(e.account));
    if let Some(c) = e.cwd.as_ref().filter(|c| !c.is_empty()) {
        m.insert("cwd".into(), json!(c));
    }
    if let Some(v) = &e.via {
        m.insert("via".into(), json!(v));
    }
    Value::Object(m)
}

/// The repo of a request whose caller declared no folder: not a path, so the hub counts it as "without cwd".
const NO_CWD_REPO: &str = "(no cwd)";
/// How long a request waits for its Claude Code session to claim it before its own folder decides.
const UNCLAIMED_GRACE_MS: f64 = 2.0 * 60_000.0;

/// Whether a measured request is the session's: its caller declared the session's folder (or one inside it).
/// A request of the Topics engine is never a Claude Code session's, even in the same folder: no Claude Code log
/// records it, so it is filed apart (`attribute_unclaimed`) and the hub counts it on top of the logs.
fn belongs_to(e: &usage::RecentUsage, session_cwd: &str) -> bool {
    if e.via.is_some() {
        return false;
    }
    let Some(c) = e.cwd.as_deref() else { return false };
    let root = session_cwd.trim_end_matches(['/', '\\']);
    let c = c.trim_end_matches(['/', '\\']);
    !root.is_empty() && (c == root || c.strip_prefix(root).is_some_and(|r| r.starts_with(['/', '\\'])))
}

impl Sb {
    /// The requests of the window `from..=to` declared in `cwd`. By time alone, a session took every request of
    /// its window whoever made it: on 03/12 a night of Topics sub-agents landed on a scratch session.
    pub(crate) fn claim(&self, from: f64, to: f64, cwd: &str) -> Vec<usage::RecentUsage> {
        self.collect_left_usage();
        let mut g = self.lock();
        let mut out = Vec::new();
        for e in g.recent_usage.iter_mut() {
            if !e.claimed && e.ts >= from && e.ts <= to && belongs_to(e, cwd) {
                e.claimed = true;
                out.push(e.clone());
            }
        }
        out
    }

    /// What no session took within the grace: filed by the folder its own caller declared (repo, branch and commit
    /// of that folder), with `via` kept. Returns how many rows were written.
    pub(crate) async fn attribute_unclaimed(&self, now: f64) -> usize {
        let left: Vec<usage::RecentUsage> = {
            let mut g = self.lock();
            let mut out = Vec::new();
            for e in g.recent_usage.iter_mut() {
                if !e.claimed && e.ts <= now - UNCLAIMED_GRACE_MS {
                    e.claimed = true;
                    out.push(e.clone());
                }
            }
            out
        };
        if left.is_empty() {
            return 0;
        }
        let cwds: HashSet<String> = left.iter().filter_map(|e| e.cwd.clone()).collect();
        let infos: std::collections::HashMap<String, (String, String, String)> =
            tokio::task::spawn_blocking(move || cwds.into_iter().map(|c| {
                let info = session_info(&c);
                (c, info)
            }).collect())
            .await
            .unwrap_or_default();
        let rows: Vec<Value> = left
            .iter()
            .map(|e| {
                let s = match e.cwd.as_ref().and_then(|c| infos.get(c).map(|i| (c, i))) {
                    Some((c, (repo, branch, hash))) => PendingSession { repo: repo.clone(), branch: branch.clone(), commit_hash: hash.clone(), cwd: c.clone(), started_at: 0.0 },
                    None => PendingSession { repo: NO_CWD_REPO.into(), branch: String::new(), commit_hash: String::new(), cwd: String::new(), started_at: 0.0 },
                };
                usage_row(e, &s)
            })
            .collect();
        let n = rows.len();
        self.append_token_usage(rows);
        n
    }

    fn api_accounts(&self) -> Vec<Value> {
        let Some(Value::Array(a)) = std::fs::read(self.cfg.state.join("api-accounts.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()) else { return vec![] };
        let name_ok = |n: &str| !n.is_empty() && n.len() <= 48 && n.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-');
        a.into_iter()
            .filter(|x| {
                x.get("name").and_then(|n| n.as_str()).is_some_and(name_ok)
                    && x.get("service").is_some_and(|s| s.is_string())
                    && x.get("account").is_some_and(|s| s.is_string())
                    && x.get("priority").and_then(|p| p.as_f64()).is_some_and(|p| p.fract() == 0.0)
            })
            .map(|x| {
                let name = x["name"].as_str().unwrap_or("").to_string();
                json!({
                    "type": "api", "name": name,
                    "label": x.get("label").and_then(|l| l.as_str()).filter(|l| !l.is_empty()).unwrap_or(&name),
                    "workspaceId": x.get("workspaceId").cloned().filter(|w| !w.is_null()).unwrap_or(Value::Null),
                    "priority": x.get("priority").and_then(|p| p.as_f64()).map(num).unwrap_or(json!(0)),
                    "disabled": x.get("disabled").and_then(|d| d.as_bool()).unwrap_or(false),
                    "usage5h": null, "usage7d": null, "balance": null,
                })
            })
            .collect()
    }

    /// fetchRateLimits: a one-token Haiku request whose only purpose is the rate-limit headers.
    async fn fetch_rate_limits(&self, token: &str) -> Option<Value> {
        let body = r#"{"model":"claude-haiku-4-5-20251001","max_tokens":1,"messages":[{"role":"user","content":"."}]}"#;
        let url = format!("{}/v1/messages", self.cfg.upstream.trim_end_matches('/'));
        let r = self
            .http
            .post(url)
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .header("anthropic-version", "2023-06-01")
            .header("anthropic-beta", "oauth-2025-04-20")
            .header("user-agent", "claude-code/2.1.0")
            .body(body)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .ok()?;
        let status = r.status().as_u16();
        let h = lower_headers(r.headers());
        let _ = r.bytes().await;
        if status != 200 && status != 429 {
            return None;
        }
        let keys = [
            "anthropic-ratelimit-unified-status",
            "anthropic-ratelimit-unified-5h-utilization",
            "anthropic-ratelimit-unified-7d-utilization",
            "anthropic-ratelimit-unified-5h-status",
            "anthropic-ratelimit-unified-7d-status",
            "anthropic-ratelimit-unified-5h-reset",
            "anthropic-ratelimit-unified-7d-reset",
        ];
        let mut rate = Map::new();
        for k in keys {
            if let Some(v) = h.get(k) {
                rate.insert(k.into(), json!(v));
            }
        }
        let f = |k: &str| h.get(k).and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(0.0);
        let s = |k: &str, d: &str| h.get(k).cloned().unwrap_or_else(|| d.to_string());
        Some(json!({
            "hasLimits": !rate.is_empty(),
            "rateHeaders": rate,
            "status": s("anthropic-ratelimit-unified-status", if status == 429 { "limited" } else { "unknown" }),
            "fiveH": {"status": s("anthropic-ratelimit-unified-5h-status", "unknown"), "reset": num(f("anthropic-ratelimit-unified-5h-reset")), "utilization": num(f("anthropic-ratelimit-unified-5h-utilization"))},
            "sevenD": {"status": s("anthropic-ratelimit-unified-7d-status", "unknown"), "reset": num(f("anthropic-ratelimit-unified-7d-reset")), "utilization": num(f("anthropic-ratelimit-unified-7d-utilization"))},
            "fallbackPct": num(f("anthropic-ratelimit-unified-fallback-percentage")),
            "overageStatus": s("anthropic-ratelimit-unified-overage-status", "unknown"),
            "overageDisabledReason": s("anthropic-ratelimit-unified-overage-disabled-reason", ""),
            "fetchedAt": num(now_ms()),
        }))
    }

    /// probeRateLimits: merge what the probe saw with the last known reading, persist, reconcile the live state.
    async fn probe(self: Arc<Sb>, token: String, fp: String, name: String) {
        {
            let mut g = self.lock();
            g.probe_log.push(now_ms());
            let cutoff = now_ms() - 7.0 * 86_400_000.0;
            g.probe_log.retain(|t| *t >= cutoff);
            let log: Vec<Value> = g.probe_log.iter().map(|t| json!({"ts": num(*t)})).collect();
            let _ = super::write_atomic(&self.cfg.state.join("probe-log.json"), Value::Array(log).to_string().as_bytes());
        }
        let data = self.fetch_rate_limits(&token).await;
        let good = data.as_ref().is_some_and(|d| d["hasLimits"] == json!(true));
        if let Some(data) = data.filter(|_| good) {
            let seen: Headers = data["rateHeaders"].as_object().map(|o| o.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string())).collect()).unwrap_or_default();
            let mut merged = data.clone();
            let prev = self.lock().persisted.get(&fp).cloned().unwrap_or(json!({}));
            let pf = |k: &str| prev.get(k).cloned().unwrap_or(json!(0));
            if !seen.contains_key("anthropic-ratelimit-unified-5h-utilization") {
                merged["fiveH"]["utilization"] = pf("utilization5h");
            }
            if !seen.contains_key("anthropic-ratelimit-unified-7d-utilization") {
                merged["sevenD"]["utilization"] = pf("utilization7d");
            }
            if !seen.contains_key("anthropic-ratelimit-unified-5h-reset") {
                merged["fiveH"]["reset"] = pf("resetAt");
            }
            if !seen.contains_key("anthropic-ratelimit-unified-7d-reset") {
                merged["sevenD"]["reset"] = pf("resetAt7d");
            }
            let no_five = acct::five_hour_window_gone(&seen).unwrap_or(prev.get("noFiveHour").and_then(|v| v.as_bool()).unwrap_or(false));
            if no_five {
                merged["fiveH"] = Value::Null;
            }
            {
                let mut g = self.lock();
                g.rate_limit_cache.insert(fp.clone(), (merged.clone(), now_ms()));
                update_persisted(
                    &mut g,
                    &fp,
                    &json!({
                        "utilization5h": merged.pointer("/fiveH/utilization").cloned().unwrap_or(json!(0)),
                        "utilization7d": merged["sevenD"]["utilization"].clone(),
                        "resetAt": merged.pointer("/fiveH/reset").cloned().unwrap_or(json!(0)),
                        "resetAt7d": merged["sevenD"]["reset"].clone(),
                        "noFiveHour": no_five,
                    }),
                );
            }
            self.save_persisted();
            self.reconcile_from_probe(&token, &name, &data, &seen);
            self.lock().probe_failed_until.remove(&fp);
        } else {
            self.lock().probe_failed_until.insert(fp.clone(), now_ms() + PROBE_BACKOFF_MS);
        }
        self.lock().probe_inflight.remove(&fp);
    }

    fn reconcile_from_probe(&self, token: &str, name: &str, data: &Value, seen: &Headers) {
        let still = data["status"] == json!("limited") || data.pointer("/fiveH/status") == Some(&json!("limited"));
        let mut h = Headers::new();
        h.insert("anthropic-ratelimit-unified-status".into(), if still { "limited".into() } else { "allowed".into() });
        let fresh5 = if acct::five_hour_window_gone(seen) == Some(true) { Some(0.0) } else { seen.get("anthropic-ratelimit-unified-5h-utilization").and_then(|v| v.parse::<f64>().ok()) };
        let fresh7 = seen.get("anthropic-ratelimit-unified-7d-utilization").and_then(|v| v.parse::<f64>().ok());
        if seen.get("anthropic-ratelimit-unified-status").map(|s| s.as_str()) == Some("allowed") {
            if let (Some(a), Some(b)) = (fresh5, fresh7) {
                let mut g = self.lock();
                let prev = g.sm.get(token).cloned().unwrap_or_default();
                let probe = json!({"blockKind": prev.block_kind, "retryAfter": num(prev.retry_after), "utilization5h": num(a), "utilization7d": num(b)});
                if a >= 0.0 && b >= 0.0 && acct::is_misfiled_model_cooldown(&probe, now_ms()) {
                    g.sm.clear_billing_cooldown(token, now_ms());
                }
            }
        }
        let copy = |h: &mut Headers, k: &str, v: Option<&Value>| {
            if seen.contains_key(k) {
                h.insert(k.into(), v.and_then(|x| x.as_f64()).map(|x| format!("{x}")).unwrap_or_default());
            }
        };
        copy(&mut h, "anthropic-ratelimit-unified-5h-utilization", data.pointer("/fiveH/utilization"));
        copy(&mut h, "anthropic-ratelimit-unified-7d-utilization", data.pointer("/sevenD/utilization"));
        copy(&mut h, "anthropic-ratelimit-unified-5h-reset", data.pointer("/fiveH/reset"));
        copy(&mut h, "anthropic-ratelimit-unified-7d-reset", data.pointer("/sevenD/reset"));
        self.update_account_state(token, name, &h, Some(seen), true);
    }

    /// peekRateLimits + the background probe of account-view.mjs: never waits for the network.
    pub(crate) fn rate_limits_for(self: &Arc<Sb>, token: &str, fp: &str, name: &str, allow_probe: bool) -> Value {
        let now = now_ms();
        let (cached, st, persisted, busy) = {
            let g = self.lock();
            (g.rate_limit_cache.get(fp).cloned(), g.sm.get(token).cloned(), g.persisted.get(fp).cloned(), g.probe_inflight.contains(fp) || g.probe_failed_until.get(fp).is_some_and(|t| *t > now))
        };
        if let Some((d, at)) = cached {
            if now - at < RATE_LIMIT_CACHE_TTL {
                return d;
            }
        }
        if let Some(s) = st.filter(|s| s.updated_at != 0.0 && now - s.updated_at < RATE_LIMIT_CACHE_TTL) {
            let lim = if s.limited { "limited" } else { "ok" };
            return json!({
                "status": lim,
                "fiveH": if s.no_five_hour { Value::Null } else { json!({"status": lim, "reset": num(s.reset_at), "utilization": num(s.utilization5h)}) },
                "sevenD": {"status": "ok", "reset": num(s.reset_at7d), "utilization": num(s.utilization7d)},
                "fetchedAt": num(s.updated_at),
            });
        }
        let mut from_p = persisted.filter(|p| p.get("updatedAt").and_then(|u| u.as_f64()).unwrap_or(0.0) != 0.0).map(|p| {
            let g = |k: &str| p.get(k).cloned().unwrap_or(json!(0));
            json!({
                "status": "ok",
                "fiveH": if p.get("noFiveHour").and_then(|v| v.as_bool()).unwrap_or(false) { Value::Null } else { json!({"status": "ok", "reset": g("resetAt"), "utilization": g("utilization5h")}) },
                "sevenD": {"status": "ok", "reset": g("resetAt7d"), "utilization": g("utilization7d")},
                "fetchedAt": g("updatedAt"),
            })
        });
        if let Some(fp_v) = &from_p {
            if !allow_probe || now - fp_v["fetchedAt"].as_f64().unwrap_or(0.0) < RATE_LIMIT_CACHE_TTL {
                return fp_v.clone();
            }
        }
        if !allow_probe {
            return Value::Null;
        }
        if let Some(v) = from_p.as_mut() {
            v["staleAt"] = v["fetchedAt"].clone();
        }
        if !busy {
            self.lock().probe_inflight.insert(fp.to_string());
            tokio::spawn(self.clone().probe(token.to_string(), fp.to_string(), name.to_string()));
        }
        from_p.unwrap_or(Value::Null)
    }

    fn attribution(&self, label: &str, fp: &str, now: f64) -> Value {
        let mut g = self.lock();
        let rows: Vec<UsageRow> = self.load_token_usage(&mut g).iter().filter(|r| &*r.account == label).cloned().collect();
        let refs: Vec<&UsageRow> = rows.iter().collect();
        let oldest = rows.iter().map(|r| r.ts).fold(f64::INFINITY, f64::min);
        json!({
            "fiveH": usage::attribution_for_window(&refs, g.hist5.get(fp), now - 5.0 * 3_600_000.0, now, true),
            "sevenD": usage::attribution_for_window(&refs, g.hist7.get(fp), now - 7.0 * 86_400_000.0, now, false),
            "measuredSince": num(if oldest.is_finite() { oldest } else { now }),
        })
    }

    pub(super) async fn load_profiles(self: &Arc<Sb>) -> Vec<Value> {
        let active = self.active_creds();
        let active_fp = active.as_ref().and_then(|c| c.pointer("/claudeAiOauth/accessToken")).and_then(|t| t.as_str()).map(acct::fingerprint).unwrap_or_default();
        let mut names: Vec<String> = std::fs::read_dir(self.cfg.state.join("accounts"))
            .map(|rd| rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".json")).collect())
            .unwrap_or_default();
        names.sort();
        let now = now_ms();
        let (w5, w7) = (now - 5.0 * 3_600_000.0, now - 7.0 * 86_400_000.0);
        let mut profiles: Vec<Value> = Vec::new();
        let strategy = self.setting_str("rotationStrategy");
        let global = {
            let g = self.lock();
            (acct::sanitize_cap_percent(g.settings.get("usageCap5h").unwrap_or(&Value::Null)), acct::sanitize_cap_percent(g.settings.get("usageCap7d").unwrap_or(&Value::Null)))
        };
        for file in names {
            let name = file.trim_end_matches(".json").to_string();
            let Some(creds) = std::fs::read(self.account_file(&name)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
                self.log("warn", &format!("Skipping account {name} while building profiles"));
                continue;
            };
            let oauth = creds.get("claudeAiOauth").cloned().unwrap_or(json!({}));
            let token = oauth.get("accessToken").and_then(|t| t.as_str()).unwrap_or("").to_string();
            let fp = acct::fingerprint(&token);
            let label = std::fs::read_to_string(self.account_side(&name, "label")).map(|s| s.trim().to_string()).unwrap_or_default();
            let email = label.clone();
            let is_active = fp == active_fp;
            let mut dormant = false;
            let rate_limits = if token.is_empty() {
                Value::Null
            } else {
                let (persisted, has_state) = {
                    let g = self.lock();
                    (g.persisted.get(&fp).cloned(), g.sm.get(&token).is_some_and(|s| s.updated_at != 0.0))
                };
                let mut allow = true;
                if strategy == "conserve" && !is_active {
                    if has_state {
                        allow = false;
                    } else if let Some(p) = persisted {
                        let ns = (now / 1000.0).floor();
                        let f = |k: &str| p.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let e5 = if f("resetAt") != 0.0 && f("resetAt") < ns { 0.0 } else { f("utilization5h") };
                        let e7 = if f("resetAt7d") != 0.0 && f("resetAt7d") < ns { 0.0 } else { f("utilization7d") };
                        if e5 == 0.0 && e7 == 0.0 {
                            allow = false;
                            dormant = true;
                        }
                    }
                }
                self.rate_limits_for(&token, &fp, &name, allow)
            };
            let expires_at = oauth.get("expiresAt").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let (st, failure) = {
                let mut g = self.lock();
                if g.refresh_failures.get(&name).and_then(|f| f.get("fp")).and_then(|f| f.as_str()).is_some_and(|f| f != fp) {
                    g.refresh_failures.remove(&name);
                }
                (g.sm.get(&token).cloned(), g.refresh_failures.get(&name).cloned())
            };
            let proxy_expired = st.as_ref().is_some_and(|s| s.expired);
            let ao = active.as_ref().and_then(|a| a.get("claudeAiOauth")).cloned().unwrap_or(json!({}));
            let pick = |k: &str| {
                if is_active && ao.get(k).and_then(|x| x.as_str()).is_some_and(|x| !x.is_empty()) {
                    ao[k].as_str().unwrap_or("").to_string()
                } else {
                    oauth.get(k).and_then(|x| x.as_str()).filter(|x| !x.is_empty()).unwrap_or("unknown").to_string()
                }
            };
            let (sub, tier) = (pick("subscriptionType"), pick("rateLimitTier"));
            let (mut t5, mut t7) = (0.0, 0.0);
            {
                let mut g = self.lock();
                let who = if email.is_empty() { name.clone() } else { email.clone() };
                for r in self.load_token_usage(&mut g).iter().filter(|r| *r.account == *who) {
                    if r.ts >= w7 {
                        t7 += r.billable();
                    }
                    if r.ts >= w5 {
                        t5 += r.billable();
                    }
                }
            }
            let u5 = rate_limits.pointer("/fiveH/utilization").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let u7 = rate_limits.pointer("/sevenD/utilization").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let cooldown = st.as_ref().map(|s| s.retry_after).unwrap_or(0.0) > now;
            let login_dead = failure.as_ref().is_some_and(|f| f.get("invalidGrant").and_then(|x| x.as_bool()).unwrap_or(false)) && expires_at != 0.0 && expires_at <= now;
            let disabled = self.account_side(&name, "disabled").exists();
            let prev_kind = st.as_ref().and_then(|s| s.block_kind.clone());
            let block_kind: Option<&str> = if disabled {
                Some("disabled")
            } else if proxy_expired || login_dead {
                Some("auth")
            } else if u5 >= 0.9 {
                Some("quota-5h")
            } else if u7 >= super::acct::WEEK_FULL {
                Some("quota-7d")
            } else if prev_kind.as_deref() == Some("extra-usage") {
                Some("extra-usage")
            } else if prev_kind.as_deref() == Some("permission") {
                Some("permission")
            } else if cooldown {
                Some("model")
            } else {
                None
            };
            let cap_override = self.read_cap_override(&name);
            let (c5, c7) = acct::resolve_caps(cap_override, global);
            let cap_acct = acct::Account { name: name.clone(), label: label.clone(), token: token.clone(), creds: Value::Null, expires_at, priority: 0.0, disabled, cap5: c5, cap7: c7, cap_override, cap_softened: false };
            let (cs, c7_now) = {
                let g = self.lock();
                let c7_now = c7.map(|c| acct::cap7_now(c, g.sm.get(&token), now));
                (if token.is_empty() { acct::CapState { over5h: false, over7d: false, free_at: 0.0 } } else { acct::usage_cap_state(&cap_acct, &g.sm, now) }, c7_now)
            };
            let opt = |o: Option<i64>| o.map(|x| json!(x)).unwrap_or(Value::Null);
            let pct = |o: Option<f64>| o.map(|x| num(js_round(x * 100.0))).unwrap_or(Value::Null);
            let cap = json!({
                "override": {"fiveH": opt(cap_override.0), "sevenD": opt(cap_override.1)},
                "effective": {"fiveH": pct(c5), "sevenD": pct(c7), "sevenDNow": pct(c7_now)},
                "over5h": cs.over5h, "over7d": cs.over7d, "over": cs.over5h || cs.over7d, "freeAt": num(cs.free_at),
            });
            let mut rl = rate_limits.clone();
            if rl.is_object() {
                if rl["fiveH"].is_object() {
                    rl["fiveH"]["status"] = json!(if block_kind == Some("quota-5h") { "limited" } else { "allowed" });
                }
                if rl["sevenD"].is_object() {
                    rl["sevenD"]["status"] = json!(if block_kind == Some("quota-7d") { "limited" } else { "allowed" });
                }
                rl["status"] = json!(if block_kind.is_some_and(|b| b.starts_with("quota")) { "limited" } else { "allowed" });
            }
            let who = if email.is_empty() { name.clone() } else { email.clone() };
            let (hist5, hist7, vel, mtl) = {
                let g = self.lock();
                (
                    Value::Array(g.hist5.get(&fp).iter().map(usage::sample_json).collect()),
                    Value::Array(g.hist7.get(&fp).iter().map(usage::sample_json).collect()),
                    g.hist5.velocity(&fp, now).map(num).unwrap_or(Value::Null),
                    g.hist5.minutes_to_limit(&fp, now).map(num).unwrap_or(Value::Null),
                )
            };
            let prio = self.lock_free_priority(&name);
            let mut p = Map::new();
            p.insert("name".into(), json!(name));
            p.insert("label".into(), json!(who));
            p.insert("subscriptionType".into(), json!(sub));
            p.insert("rateLimitTier".into(), json!(tier));
            p.insert("expiresAt".into(), num(expires_at));
            p.insert("isActive".into(), json!(is_active));
            p.insert("fingerprint".into(), json!(fp));
            p.insert("rateLimits".into(), rl);
            p.insert("dormant".into(), json!(dormant));
            p.insert("expired".into(), json!(proxy_expired));
            p.insert("refreshFailed".into(), failure.unwrap_or(Value::Null));
            p.insert("priority".into(), num(prio));
            p.insert("disabled".into(), json!(disabled));
            p.insert("limited".into(), json!(block_kind.is_some()));
            p.insert("retryAfter".into(), num(st.as_ref().map(|s| s.retry_after).unwrap_or(0.0)));
            p.insert("blockKind".into(), block_kind.map(|b| json!(b)).unwrap_or(Value::Null));
            let blocks: Vec<Value> = self.lock().model_blocks.active(&name, now).into_iter().map(|(k, u)| json!({"key": k, "label": super::models::model_label(&k), "until": num(u)})).collect();
            p.insert("modelBlocks".into(), Value::Array(blocks));
            p.insert("myTokens5h".into(), num(t5));
            p.insert("myTokens7d".into(), num(t7));
            p.insert("cap".into(), cap);
            p.insert("attribution".into(), self.attribution(&who, &fp, now));
            p.insert("utilizationHistory".into(), hist5);
            p.insert("weeklyHistory".into(), hist7);
            p.insert("velocity5h".into(), vel);
            p.insert("minutesToLimit".into(), mtl);
            profiles.push(Value::Object(p));
        }
        // Two files for the same email: keep the one that expires later (or the active one) and delete the other.
        let mut seen: std::collections::HashMap<String, usize> = Default::default();
        let mut remove: HashSet<usize> = HashSet::new();
        for i in 0..profiles.len() {
            let (label, name) = (profiles[i]["label"].as_str().unwrap_or("").to_string(), profiles[i]["name"].as_str().unwrap_or("").to_string());
            if label.is_empty() || label == name {
                continue;
            }
            match seen.get(&label).copied() {
                Some(prev) => {
                    let (pe, ne) = (profiles[prev]["expiresAt"].as_f64().unwrap_or(0.0), profiles[i]["expiresAt"].as_f64().unwrap_or(0.0));
                    let keep_new = ne > pe || (ne == pe && profiles[i]["isActive"] == json!(true));
                    let loser = if keep_new { prev } else { i };
                    remove.insert(loser);
                    let ln = profiles[loser]["name"].as_str().unwrap_or("").to_string();
                    let winner = profiles[if keep_new { i } else { prev }]["name"].as_str().unwrap_or("").to_string();
                    if let Some(lfp) = profiles[loser]["fingerprint"].as_str().filter(|f| !f.is_empty()) {
                        self.lock().dedup_fps.insert(lfp.to_string(), winner);
                    }
                    let _ = std::fs::remove_file(self.account_file(&ln));
                    let _ = std::fs::remove_file(self.account_side(&ln, "label"));
                    let _ = std::fs::remove_file(self.account_side(&ln, "priority"));
                    self.log("dedup", &format!("Removed duplicate account \"{ln}\""));
                    if keep_new {
                        seen.insert(label, i);
                    }
                }
                None => {
                    seen.insert(label, i);
                }
            }
        }
        if !remove.is_empty() {
            self.invalidate_accounts();
        }
        profiles.into_iter().enumerate().filter(|(i, _)| !remove.contains(i)).map(|(_, p)| p).collect()
    }

    fn lock_free_priority(&self, name: &str) -> f64 {
        std::fs::read_to_string(self.account_side(name, "priority")).ok().and_then(|s| parse_int(s.trim())).unwrap_or(0.0)
    }

    pub fn proxy_status(&self) -> Value {
        let accounts = self.accounts();
        let now = now_ms();
        let g = self.lock();
        let list: Vec<Value> = accounts
            .iter()
            .map(|a| {
                let mut m = Map::new();
                m.insert("name".into(), json!(a.name));
                m.insert("label".into(), json!(a.label));
                m.insert("available".into(), json!(acct::is_available(&a.token, a.expires_at, &g.sm, now)));
                m.insert("inflight".into(), json!(self.balance.get(&a.name)));
                m.insert("coolingDown".into(), json!(self.balance.cooling(&a.name, now)));
                if let Some(st) = g.sm.get(&a.token) {
                    m.extend(st.to_json());
                }
                Value::Object(m)
            })
            .collect();
        let cap = g.settings.get("maxConcurrentPerAccount").cloned().unwrap_or(json!(8));
        json!({
            "accounts": list,
            "balance": {"enabled": g.settings.get("rotationStrategy").and_then(|s| s.as_str()) == Some("balance"), "cap": cap, "totalInflight": self.balance.total(), "waiting": self.balance.waiting()},
            "recentEvents": g.events.iter().take(20).cloned().collect::<Vec<_>>(),
        })
    }

    pub async fn handle_api(self: &Arc<Sb>, method: Method, path: &str, q: &str, body: Bytes) -> Response<Body> {
        // the hub endpoints are not switchboard's: no CORS header, as in the Node hub
        if let Some(r) = self.hub_api(&method, path, q, &body).await {
            return r;
        }
        let mut r = self.api_inner(method, path, q, body).await;
        let h = r.headers_mut();
        h.insert("access-control-allow-origin", HeaderValue::from_static("*"));
        h.insert("access-control-allow-methods", HeaderValue::from_static("GET, POST, PATCH, OPTIONS"));
        h.insert("access-control-allow-headers", HeaderValue::from_static("Content-Type"));
        r
    }

    fn known(&self, name: &str) -> bool {
        self.account_file(name).exists()
    }

    async fn api_inner(self: &Arc<Sb>, method: Method, path: &str, q: &str, body: Bytes) -> Response<Body> {
        if method == Method::OPTIONS {
            let mut r = Response::new(Body::empty());
            *r.status_mut() = axum::http::StatusCode::NO_CONTENT;
            return r;
        }
        let post = method == Method::POST;
        let get = method == Method::GET;
        match path {
            "/api/profiles" if get => {
                let profiles = self.load_profiles().await;
                let accounts = self.accounts();
                let now = now_ms();
                let (all_exhausted, earliest, probe_count, open, inflight) = {
                    let g = self.lock();
                    let ex = !accounts.is_empty() && accounts.iter().all(|a| !acct::is_available(&a.token, a.expires_at, &g.sm, now));
                    let earliest = if ex { Some(acct::earliest_reset(&g.sm, now).map(acct::hhmm_local).unwrap_or_else(|| "unknown".into())) } else { None };
                    let cutoff = now - 7.0 * 86_400_000.0;
                    (ex, earliest, g.probe_log.iter().filter(|t| **t >= cutoff).count() as f64, g.circuit_open && now - g.circuit_open_at <= super::CIRCUIT_COOLDOWN_MS, g.inflight)
                };
                let stats = std::fs::read(self.cfg.state.join("stats-cache.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).unwrap_or(Value::Null);
                ok(json!({
                    "profiles": profiles,
                    "apiProfiles": self.api_accounts(),
                    "stats": stats,
                    "probeStats": {"probeCount7d": num(probe_count), "inputTokens": num(probe_count * PROBE_INPUT_TOKENS), "outputTokens": num(probe_count * PROBE_OUTPUT_TOKENS)},
                    "allExhausted": all_exhausted,
                    "earliestReset": earliest,
                    "rotationStrategy": self.setting_str("rotationStrategy"),
                    "queueStats": {"inflight": inflight, "queued": self.serial.stats().1, "balanceMode": self.setting_str("rotationStrategy") == "balance", "balanceInflight": self.balance.total(), "balanceWaiting": self.balance.waiting()},
                    "passthrough": open,
                }))
            }
            "/api/proxy-status" if get => ok(self.proxy_status()),
            "/api/reserve" if get => ok(self.reserve_status()),
            "/api/reserve-confirm" if post => {
                let v = match parse_body(&body) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                ok(self.reserve_confirm(&v))
            }
            "/api/activity" if get => ok(json!({"log": self.lock().activity.iter().take(100).cloned().collect::<Vec<_>>()})),
            "/api/switch" if post => {
                let v = match parse_body(&body) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                let name = str_field(&v, "name").unwrap_or_else(|| "undefined".into());
                let creds = match std::fs::read(self.account_file(&name)).map_err(|e| format!("ENOENT: no such file or directory, open '{}': {e}", self.account_file(&name).display())).and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|e| e.to_string())) {
                    Ok(c) => c,
                    Err(e) => return json_response(400, json!({"ok": false, "error": e})),
                };
                if let Err(e) = self.write_active(&creds) {
                    return json_response(400, json!({"ok": false, "error": e}));
                }
                let label = std::fs::read_to_string(self.account_side(&name, "label")).map(|s| s.trim().to_string()).unwrap_or_default();
                let shown = if label.is_empty() { name.clone() } else { label };
                let prev = self.setting_str("rotationStrategy");
                let mut changed = false;
                if prev != "sticky" && prev != "round-robin" {
                    self.lock().settings.insert("rotationStrategy".into(), json!("sticky"));
                    self.save_settings();
                    changed = true;
                    let s = self.lock().settings.clone();
                    self.log_activity("settings-changed", json!({"autoSwitch": s.get("autoSwitch"), "proxyEnabled": s.get("proxyEnabled"), "rotationStrategy": "sticky", "rotationIntervalMin": s.get("rotationIntervalMin"), "reason": "manual-switch"}));
                }
                self.lock().last_rotation = now_ms();
                self.log_activity("manual-switch", json!({"to": shown}));
                ok(json!({"ok": true, "switched": name, "label": shown, "strategyChanged": changed, "strategy": self.setting_str("rotationStrategy")}))
            }
            "/api/priority" if post => {
                let v = match parse_body(&body) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                let Some(name) = str_field(&v, "name") else { return json_response(400, json!({"ok": false, "error": "name required"})) };
                if !self.known(&name) {
                    return json_response(404, json!({"ok": false, "error": format!("Unknown account \"{name}\"")}));
                }
                let n = match v.get("priority") {
                    Some(Value::Number(n)) => n.as_f64().map(|x| x.trunc()),
                    Some(Value::String(s)) => parse_int(s),
                    _ => None,
                };
                let Some(n) = n.filter(|n| n.is_finite()) else { return json_response(400, json!({"ok": false, "error": "priority must be an integer"})) };
                let file = self.account_side(&name, "priority");
                let saved = if n == 0.0 {
                    let _ = std::fs::remove_file(&file);
                    0.0
                } else {
                    if let Err(e) = super::write_atomic(&file, format!("{}", n as i64).as_bytes()) {
                        return json_response(400, json!({"ok": false, "error": e.to_string()}));
                    }
                    n
                };
                self.invalidate_accounts();
                self.log_activity("priority-set", json!({"name": name, "priority": num(saved)}));
                ok(json!({"ok": true, "name": name, "priority": num(saved)}))
            }
            "/api/account-enabled" if post => {
                let v = match parse_body(&body) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                let Some(name) = str_field(&v, "name") else { return json_response(400, json!({"ok": false, "error": "name required"})) };
                if !self.known(&name) {
                    return json_response(404, json!({"ok": false, "error": format!("Unknown account \"{name}\"")}));
                }
                let disabled = v.get("enabled") == Some(&json!(false));
                let file = self.account_side(&name, "disabled");
                if disabled {
                    if let Err(e) = super::write_atomic(&file, b"") {
                        return json_response(400, json!({"ok": false, "error": e.to_string()}));
                    }
                } else {
                    let _ = std::fs::remove_file(&file);
                }
                self.invalidate_accounts();
                self.log_activity("account-enabled", json!({"name": name, "enabled": !disabled}));
                ok(json!({"ok": true, "name": name, "enabled": !disabled}))
            }
            "/api/account-cap" if post => {
                let v = match parse_body(&body) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                let Some(name) = str_field(&v, "name") else { return json_response(400, json!({"ok": false, "error": "name required"})) };
                if !self.known(&name) {
                    return json_response(404, json!({"ok": false, "error": format!("Unknown account \"{name}\"")}));
                }
                let cur = self.read_cap_override(&name);
                let f5 = if v.get("fiveH").is_some() { acct::sanitize_cap_percent(&v["fiveH"]) } else { cur.0 };
                let f7 = if v.get("sevenD").is_some() { acct::sanitize_cap_percent(&v["sevenD"]) } else { cur.1 };
                let file = self.account_side(&name, "cap");
                let opt = |o: Option<i64>| o.map(|x| json!(x)).unwrap_or(Value::Null);
                let next = json!({"fiveH": opt(f5), "sevenD": opt(f7)});
                if f5.is_none() && f7.is_none() {
                    let _ = std::fs::remove_file(&file);
                } else if let Err(e) = super::write_atomic(&file, next.to_string().as_bytes()) {
                    return json_response(400, json!({"ok": false, "error": e.to_string()}));
                }
                self.invalidate_accounts();
                let mut d = json!({"name": name});
                d["fiveH"] = next["fiveH"].clone();
                d["sevenD"] = next["sevenD"].clone();
                self.log_activity("account-cap", d);
                ok(json!({"ok": true, "name": name, "cap": next}))
            }
            "/api/refresh" if post => {
                let v = match parse_body(&body) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                let Some(name) = str_field(&v, "name") else { return json_response(400, json!({"ok": false, "error": "name required"})) };
                self.lock().refresh_failures.remove(&name);
                let r = self.refresh_account(&name, true, None).await;
                json_response(if r.ok { 200 } else { 500 }, r.to_json())
            }
            "/api/settings" if get => ok(Value::Object(self.lock().settings.clone())),
            "/api/settings" if post => {
                let p = match parse_body(&body) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                self.apply_settings(&p);
                ok(Value::Object(self.lock().settings.clone()))
            }
            "/api/session-start" if post => {
                let d = match serde_json::from_slice::<Value>(&body) {
                    Ok(v) => v,
                    Err(e) => return json_response(500, json!({"ok": false, "error": e.to_string()})),
                };
                let (Some(sid), Some(cwd)) = (str_field(&d, "session_id"), str_field(&d, "cwd")) else {
                    return json_response(400, json!({"ok": false, "error": "session_id and cwd required"}));
                };
                let existing = self.lock().pending.get(&sid).cloned();
                match existing {
                    None => {
                        let c = cwd.clone();
                        let (repo, branch, hash) = tokio::task::spawn_blocking(move || session_info(&c)).await.unwrap_or_else(|_| (cwd.clone(), "(no git)".into(), String::new()));
                        self.lock().pending.insert(sid.clone(), PendingSession { repo, branch, commit_hash: hash, cwd, started_at: now_ms() });
                    }
                    Some(mut s) => {
                        if s.cwd != cwd {
                            s.cwd = cwd;
                        }
                        let s2 = tokio::task::spawn_blocking(move || {
                            refresh_branch(&mut s);
                            s
                        })
                        .await;
                        if let Ok(s2) = s2 {
                            self.lock().pending.insert(sid.clone(), s2);
                        }
                    }
                }
                let stale: Vec<(String, PendingSession)> = {
                    let g = self.lock();
                    g.pending.iter().filter(|(_, s)| s.started_at < now_ms() - STALE_SESSION_MS).map(|(k, s)| (k.clone(), s.clone())).collect()
                };
                for (id, s) in stale {
                    let rows: Vec<Value> = self.claim(s.started_at, now_ms(), &s.cwd).iter().map(|e| usage_row(e, &s)).collect();
                    self.append_token_usage(rows);
                    self.lock().pending.remove(&id);
                }
                ok(json!({"ok": true}))
            }
            "/api/session-stop" if post => {
                let d = match serde_json::from_slice::<Value>(&body) {
                    Ok(v) => v,
                    Err(e) => return json_response(500, json!({"ok": false, "error": e.to_string()})),
                };
                let Some(sid) = str_field(&d, "session_id") else { return json_response(400, json!({"ok": false, "error": "session_id required"})) };
                let Some(s) = self.lock().pending.remove(&sid) else { return ok(json!({"ok": true, "claimed": 0})) };
                let claimed = self.claim(s.started_at, now_ms(), &s.cwd);
                let n = claimed.len();
                self.append_token_usage(claimed.iter().map(|e| usage_row(e, &s)).collect());
                ok(json!({"ok": true, "claimed": n}))
            }
            "/api/token-usage/flush" if post => {
                let sessions: Vec<(String, PendingSession)> = self.lock().pending.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                let mut flushed = 0;
                for (id, mut s) in sessions {
                    s = tokio::task::spawn_blocking(move || {
                        refresh_branch(&mut s);
                        s
                    })
                    .await
                    .unwrap_or_else(|_| PendingSession { repo: String::new(), branch: String::new(), commit_hash: String::new(), cwd: String::new(), started_at: 0.0 });
                    let now = now_ms();
                    let claimed = self.claim(s.started_at, now, &s.cwd);
                    if !claimed.is_empty() {
                        flushed += claimed.len();
                        self.append_token_usage(claimed.iter().map(|e| usage_row(e, &s)).collect());
                        s.started_at = now;
                    }
                    if let Some(p) = self.lock().pending.get_mut(&id) {
                        *p = s;
                    }
                }
                flushed += self.attribute_unclaimed(now_ms()).await;
                ok(json!({"ok": true, "flushed": flushed}))
            }
            "/api/token-usage" if get => {
                let repo = query(q, "repo").filter(|s| !s.is_empty());
                let branch = query(q, "branch").filter(|s| !s.is_empty());
                let since = query(q, "since").filter(|s| !s.is_empty()).map(|s| s.parse::<f64>().unwrap_or(f64::NAN));
                let limit = query(q, "limit").and_then(|l| parse_int(&l)).unwrap_or(0.0);
                let mut g = self.lock();
                let rows = self.load_token_usage(&mut g);
                let filtered: Vec<&UsageRow> = rows
                    .iter()
                    .filter(|e| repo.as_ref().is_none_or(|r| *e.repo == **r))
                    .filter(|e| branch.as_ref().is_none_or(|b| *e.branch == **b))
                    .filter(|e| since.is_none_or(|s| e.ts >= s))
                    .collect();
                let start = if limit > 0.0 { filtered.len().saturating_sub(limit as usize) } else { 0 };
                // a copy of the rows (Arc'd strings), then the body streamed 500 rows at a time: the whole answer
                // (up to ~10 MB) is never one buffer here
                let picked: Vec<UsageRow> = filtered[start..].iter().map(|r| (*r).clone()).collect();
                drop(g);
                let n = picked.len();
                let chunks = futures_util::stream::iter((0..n.div_ceil(500).max(1)).map(move |c| {
                    let mut out = Vec::with_capacity(500 * 220);
                    if c == 0 {
                        out.push(b'[');
                    }
                    for i in c * 500..((c + 1) * 500).min(n) {
                        if i > 0 {
                            out.push(b',');
                        }
                        let _ = serde_json::to_writer(&mut out, &picked[i].to_json());
                    }
                    if (c + 1) * 500 >= n {
                        out.push(b']');
                    }
                    Ok::<_, std::convert::Infallible>(Bytes::from(out))
                }));
                let mut r = Response::new(Body::from_stream(chunks));
                r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
                r
            }
            "/api/api-profiles" if method == Method::PATCH => {
                let v = match parse_body(&body) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                let name = v.get("name").and_then(|n| n.as_str()).unwrap_or("");
                if !self.read_api_accounts().iter().any(|a| a.name == name) {
                    return json_response(404, json!({"error": "API account not found"}));
                }
                let prio = match v.get("priority") {
                    None | Some(Value::Null) => None,
                    Some(p) => {
                        let n = p.as_f64().or_else(|| p.as_str().and_then(|s| s.trim().parse::<f64>().ok()));
                        match n.filter(|n| n.fract() == 0.0 && (-1000.0..=1000.0).contains(n)) {
                            Some(n) => Some(n as i64),
                            None => return json_response(400, json!({"error": "priority must be an integer from -1000 to 1000"})),
                        }
                    }
                };
                let disabled = v.get("disabled").filter(|d| !d.is_null()).map(|d| match d {
                    Value::Bool(b) => *b,
                    Value::Number(n) => n.as_f64() != Some(0.0),
                    Value::String(s) => !s.is_empty(),
                    _ => true,
                });
                self.patch_api_account(name, prio, disabled);
                ok(json!({"profiles": self.api_accounts()}))
            }
            "/api/remove" if post => {
                let v = match parse_body(&body) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                let Some(name) = str_field(&v, "name") else { return json_response(400, json!({"ok": false, "error": "name required"})) };
                let creds = match std::fs::read(self.account_file(&name)).map_err(|e| e.to_string()).and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|e| e.to_string())) {
                    Ok(c) => c,
                    Err(e) => return json_response(400, json!({"ok": false, "error": e})),
                };
                let fp = |c: &Value| c.pointer("/claudeAiOauth/accessToken").and_then(|t| t.as_str()).map(acct::fingerprint);
                if let (Some(a), Some(b)) = (self.read_active().as_ref().and_then(fp), fp(&creds)) {
                    if a == b {
                        return json_response(400, json!({"ok": false, "error": "Cannot remove the active account. Switch to another account first."}));
                    }
                }
                if let Err(e) = std::fs::remove_file(self.account_file(&name)) {
                    return json_response(400, json!({"ok": false, "error": e.to_string()}));
                }
                for ext in ["label", "priority", "cap", "disabled"] {
                    let _ = std::fs::remove_file(self.account_side(&name, ext));
                }
                self.log_activity("account-removed", json!({"name": name}));
                self.invalidate_accounts();
                ok(json!({"ok": true}))
            }
            "/api/sessions" if get => {
                let now = now_ms();
                let enabled = self.setting_bool("sessionMonitor");
                let expired = self.lock().monitor.expire(now);
                if expired {
                    self.save_session_history();
                }
                ok(self.lock().monitor.api(enabled, now))
            }
            "/api/logs/stream" if get => self.log_stream(),
            // still ported nowhere: the other hub endpoints (queue, gates, diary, ...) live in hub-core / the Node hub
            _ if path.starts_with("/api/") => json_response(501, json!({"error": "not yet ported"})),
            // the account page now lives in Topics (C2)
            _ => crate::hub::page_redirect(true),
        }
    }

    /// SSE of the live log: a hello line, the last 2000 lines, then every new one.
    fn log_stream(&self) -> Response<Body> {
        use futures_util::StreamExt;
        let hello = json!({"tag": "system", "msg": "Connected to log stream", "line": "--- Connected to Switchboard log stream ---"});
        let backlog: Vec<Value> = std::iter::once(hello).chain(self.lock().log_buffer.iter().cloned()).collect();
        let rx = self.log_tx.subscribe();
        let live = futures_util::stream::unfold(rx, |mut rx| async move {
            loop {
                match rx.recv().await {
                    Ok(v) => return Some((v, rx)),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => return None,
                }
            }
        });
        let s = futures_util::stream::iter(backlog).chain(live).map(|v| Ok::<Bytes, std::convert::Infallible>(Bytes::from(format!("data: {v}\n\n"))));
        let mut r = Response::new(Body::from_stream(s));
        let h = r.headers_mut();
        h.insert("content-type", HeaderValue::from_static("text/event-stream"));
        h.insert("cache-control", HeaderValue::from_static("no-cache"));
        r
    }

    fn apply_settings(&self, p: &Value) {
        let mut caps_touched = false;
        {
            let mut g = self.lock();
            let b = |k: &str| p.get(k).and_then(|v| v.as_bool());
            let n = |k: &str| p.get(k).and_then(|v| v.as_f64());
            if let Some(v) = b("autoSwitch") {
                g.settings.insert("autoSwitch".into(), json!(v));
            }
            if let Some(v) = b("proxyEnabled") {
                let was = g.settings.get("proxyEnabled").and_then(|x| x.as_bool()).unwrap_or(false);
                g.settings.insert("proxyEnabled".into(), json!(v));
                if was != v {
                    g.consecutive_400s = 0;
                    g.consecutive_400s_at = 0.0;
                    g.circuit_open = false;
                    g.consecutive_exhausted = 0;
                }
            }
            if let Some(v) = b("notifications") {
                g.settings.insert("notifications".into(), json!(v));
            }
            if let Some(s) = p.get("rotationStrategy").and_then(|v| v.as_str()) {
                if acct::ROTATION_STRATEGIES.contains(&s) {
                    g.settings.insert("rotationStrategy".into(), json!(s));
                    g.last_rotation = now_ms();
                    if s == "balance" && g.settings.get("serializeRequests").and_then(|x| x.as_bool()).unwrap_or(false) {
                        g.settings.insert("serializeRequests".into(), json!(false));
                    }
                }
            }
            if let Some(v) = n("rotationIntervalMin").filter(|v| acct::ROTATION_INTERVALS.contains(v)) {
                g.settings.insert("rotationIntervalMin".into(), num(v));
                g.last_rotation = now_ms();
            }
            if let Some(v) = b("serializeRequests") {
                g.settings.insert("serializeRequests".into(), json!(v));
            }
            if let Some(v) = n("serializeDelayMs").filter(|v| (0.0..=2000.0).contains(v)) {
                g.settings.insert("serializeDelayMs".into(), num(v));
            }
            if let Some(v) = n("maxConcurrentPerAccount").filter(|v| (1.0..=50.0).contains(v)) {
                g.settings.insert("maxConcurrentPerAccount".into(), num(v.floor()));
            }
            if let Some(v) = n("balanceWaitMs").filter(|v| (0.0..=30000.0).contains(v)) {
                g.settings.insert("balanceWaitMs".into(), num(v));
            }
            if let Some(v) = b("commitTokenUsage") {
                g.settings.insert("commitTokenUsage".into(), json!(v));
            }
            if let Some(v) = b("sessionMonitor") {
                g.settings.insert("sessionMonitor".into(), json!(v));
            }
            for k in ["usageCap5h", "usageCap7d"] {
                if let Some(v) = p.get(k) {
                    let c = acct::sanitize_cap_percent(v);
                    g.settings.insert(k.into(), c.map(|c| json!(c)).unwrap_or(Value::Null));
                    caps_touched = true;
                }
            }
            if let Some(v) = n("usageCapHoldMin").filter(|v| *v >= 0.0 && *v <= super::MAX_HOLD_MIN) {
                g.settings.insert("usageCapHoldMin".into(), num(v.floor()));
            }
            if let Some(v) = n("usdEur").filter(|v| *v > 0.0 && *v <= 10.0) {
                g.settings.insert("usdEur".into(), num(v));
            }
        }
        if !self.setting_bool("serializeRequests") {
            self.serial.drain();
        }
        if caps_touched {
            self.invalidate_accounts();
        }
        self.save_settings();
        let s = self.lock().settings.clone();
        self.log_activity("settings-changed", json!({"autoSwitch": s.get("autoSwitch"), "proxyEnabled": s.get("proxyEnabled"), "rotationStrategy": s.get("rotationStrategy"), "rotationIntervalMin": s.get("rotationIntervalMin")}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A switcher on a state directory of its own: no test touches the real one.
    fn sb_in(name: &str) -> (Arc<Sb>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("sb-api-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        (Sb::open(super::super::Config::bench(&dir)), dir)
    }

    /// A response the proxy measured at `ts`, declared in `cwd` (by `via`, when not a Claude Code session).
    fn measured_at(sb: &Sb, ts: f64, cwd: Option<&str>, via: Option<&str>, input: f64) {
        sb.lock().recent_usage.push(usage::RecentUsage {
            ts, input, output: 0.0, cache_read: 0.0, cache_creation: 0.0, model: "claude-opus-4".into(),
            account: "a".into(), cwd: cwd.map(String::from), via: via.map(String::from), claimed: false,
        });
    }

    async fn post(sb: &Arc<Sb>, path: &str, body: Value) -> Value {
        let r = sb.handle_api(Method::POST, path, "", Bytes::from(body.to_string())).await;
        let b = axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&b).unwrap()
    }

    // 03/12: a session took every request of its window, whoever made it. Two callers in two folders in the same
    // window, one of them a Topics sub-agent with no session hook: the scratch session must take only its own.
    #[tokio::test]
    async fn a_session_claims_only_the_requests_of_its_folder() {
        let (sb, dir) = sb_in("claim-cwd");
        let scratch = dir.join("scratch");
        let paw = dir.join("pawmart-remake");
        std::fs::create_dir_all(&scratch).unwrap();
        std::fs::create_dir_all(&paw).unwrap();
        let (scratch, paw) = (scratch.to_str().unwrap().to_string(), paw.to_str().unwrap().to_string());
        post(&sb, "/api/session-start", json!({"session_id": "s1", "cwd": scratch})).await;
        let t = now_ms();
        measured_at(&sb, t, Some(&scratch), None, 10.0);
        measured_at(&sb, t, Some(&format!("{scratch}/sub")), None, 11.0);
        measured_at(&sb, t, Some(&paw), Some("topics"), 1000.0);
        measured_at(&sb, t, Some(&paw), None, 2000.0);
        measured_at(&sb, t, Some(&format!("{scratch}-other")), None, 3000.0);
        let r = post(&sb, "/api/session-stop", json!({"session_id": "s1"})).await;
        assert_eq!(r["claimed"], json!(2), "only the scratch folder's requests: {r}");
        let left: Vec<f64> = sb.lock().recent_usage.iter().filter(|e| !e.claimed).map(|e| e.input).collect();
        assert_eq!(left, vec![1000.0, 2000.0, 3000.0]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // What no session takes is filed by its own folder once the grace is over, and the engine's rows say so.
    #[tokio::test]
    async fn unclaimed_requests_are_filed_by_their_own_folder() {
        let (sb, dir) = sb_in("own-cwd");
        let paw = dir.join("pawmart-remake");
        let paw = paw.to_str().unwrap();
        let old = now_ms() - UNCLAIMED_GRACE_MS - 1_000.0;
        measured_at(&sb, old, Some(paw), Some("topics"), 50.0);
        measured_at(&sb, old, None, None, 7.0);
        measured_at(&sb, now_ms(), Some(paw), Some("topics"), 60.0);
        assert_eq!(sb.attribute_unclaimed(now_ms()).await, 2, "the fresh request still waits for its session");
        let rows: Vec<Value> = {
            let mut g = sb.lock();
            sb.load_token_usage(&mut g).iter().map(|r| r.to_json()).collect()
        };
        assert_eq!(rows.len(), 2);
        let engine = rows.iter().find(|r| r["inputTokens"] == json!(50)).unwrap();
        assert_eq!(engine["repo"], json!(paw));
        assert_eq!(engine["via"], json!("topics"));
        let blind = rows.iter().find(|r| r["inputTokens"] == json!(7)).unwrap();
        assert_eq!(blind["repo"], json!(NO_CWD_REPO));
        assert_eq!(sb.attribute_unclaimed(now_ms()).await, 0, "a row is filed once");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn query_decoding() {
        assert_eq!(query("repo=%2Ftmp%2Fa&limit=5", "repo").as_deref(), Some("/tmp/a"));
        assert_eq!(query("repo=a+b", "repo").as_deref(), Some("a b"));
        assert_eq!(query("x=1", "repo"), None);
    }
}
