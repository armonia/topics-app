//! Ciò che un worker lascia al successore oltre ai file che già scrive: la memoria che non sta su disco (sessioni aperte,
//! consumi non ancora attribuiti, esiti dei rinnovi) e, dopo il passaggio, i consumi delle risposte che finisce lui.
use super::usage::RecentUsage;
use super::{PendingSession, Sb, read_json, write_atomic};
use crate::sb::acct::now_ms;
use crate::sb::oauth::RefreshOutcome;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

const FILE: &str = "handover.json";
/// Un file per consumo: chi scrive e chi raccoglie sono due processi, e un file solo in coda a cui aggiungere si
/// potrebbe perdere fra la lettura e la rimozione.
const LEFT_DIR: &str = "usage-left";
/// Un file più vecchio di così non è di questo passaggio.
const FRESH_MS: f64 = 10.0 * 60_000.0;

fn usage_json(e: &RecentUsage) -> Value {
    json!({"ts": e.ts, "input": e.input, "output": e.output, "cacheRead": e.cache_read, "cacheCreation": e.cache_creation,
           "model": e.model, "account": e.account, "cwd": e.cwd, "via": e.via, "claimed": e.claimed})
}

fn usage_from(v: &Value) -> Option<RecentUsage> {
    let n = |k: &str| v.get(k).and_then(Value::as_f64).unwrap_or(0.0);
    let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    Some(RecentUsage {
        ts: v.get("ts").and_then(Value::as_f64)?,
        input: n("input"),
        output: n("output"),
        cache_read: n("cacheRead"),
        cache_creation: n("cacheCreation"),
        model: s("model"),
        account: s("account"),
        cwd: v.get("cwd").and_then(Value::as_str).map(String::from),
        via: v.get("via").and_then(Value::as_str).map(String::from),
        claimed: v.get("claimed").and_then(Value::as_bool).unwrap_or(false),
    })
}

impl Sb {
    fn handover_file(&self) -> PathBuf {
        self.cfg.state.join(FILE)
    }

    /// Tutto su disco, un istante prima di congelarsi.
    pub fn save_handover(&self) {
        let now = now_ms();
        if self.lock().monitor.close_all(now) {
            self.save_session_history();
        }
        self.save_persisted();
        self.save_history();
        self.save_model_blocks();
        let v = {
            let g = self.lock();
            let pending: serde_json::Map<String, Value> = g
                .pending
                .iter()
                .map(|(k, s)| (k.clone(), json!({"repo": s.repo, "branch": s.branch, "commitHash": s.commit_hash, "cwd": s.cwd, "startedAt": s.started_at})))
                .collect();
            json!({
                "at": now,
                "pending": pending,
                "usage": g.recent_usage.iter().map(usage_json).collect::<Vec<_>>(),
                "refreshFailures": g.refresh_failures.iter().map(|(k, v)| (k.clone(), v.clone())).collect::<serde_json::Map<_, _>>(),
                "dedup": g.dedup_fps,
                "lastRotation": g.last_rotation,
            })
        };
        let _ = write_atomic(&self.handover_file(), v.to_string().as_bytes());
    }

    /// Il passaggio non è riuscito: la memoria buona è ancora qui. I lavori di fondo interrotti non hanno tolto i loro segni.
    pub fn drop_handover(&self) {
        self.label_tries.lock().unwrap_or_else(|e| e.into_inner()).values_mut().for_each(|t| t.busy = false);
        let _ = std::fs::remove_file(self.handover_file());
    }

    /// All'avvio: ciò che ha lasciato chi c'era prima, una volta sola.
    pub(super) fn inherit(&self) {
        let Some(v) = read_json(&self.handover_file()) else { return };
        let _ = std::fs::remove_file(self.handover_file());
        if now_ms() - v.get("at").and_then(Value::as_f64).unwrap_or(0.0) > FRESH_MS {
            return;
        }
        let mut g = self.lock();
        for (id, s) in v.get("pending").and_then(Value::as_object).into_iter().flatten() {
            let t = |k: &str| s.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            let started_at = s.get("startedAt").and_then(Value::as_f64).unwrap_or_else(now_ms);
            g.pending.insert(id.clone(), PendingSession { repo: t("repo"), branch: t("branch"), commit_hash: t("commitHash"), cwd: t("cwd"), started_at });
        }
        g.recent_usage = v.get("usage").and_then(Value::as_array).into_iter().flatten().filter_map(usage_from).collect();
        for (k, f) in v.get("refreshFailures").and_then(Value::as_object).into_iter().flatten() {
            g.refresh_failures.insert(k.clone(), f.clone());
        }
        for (k, w) in v.get("dedup").and_then(Value::as_object).into_iter().flatten() {
            if let Some(w) = w.as_str() {
                g.dedup_fps.insert(k.clone(), w.to_string());
            }
        }
        g.last_rotation = v.get("lastRotation").and_then(Value::as_f64).unwrap_or(0.0);
    }

    /// Da congelati: il consumo di una risposta finita qui, per il successore. Non passa da `write_atomic`, che da
    /// congelati non scrive.
    pub(super) fn leave_usage(&self, e: &RecentUsage) {
        static N: AtomicU64 = AtomicU64::new(0);
        let dir = self.cfg.state.join(LEFT_DIR);
        let _ = std::fs::create_dir_all(&dir);
        let name = format!("{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
        let tmp = dir.join(format!("{name}.tmp"));
        if std::fs::write(&tmp, usage_json(e).to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, dir.join(format!("{name}.json")));
        }
    }

    /// Spegnendosi senza successore: i consumi non ancora attribuiti, per chi ripartirà.
    pub fn leave_unclaimed(&self) {
        let rows: Vec<RecentUsage> = {
            let mut g = self.lock();
            let out = g.recent_usage.iter().filter(|e| !e.claimed).cloned().collect();
            g.recent_usage.clear();
            out
        };
        rows.iter().for_each(|e| self.leave_usage(e));
    }

    /// I consumi lasciati da chi c'era prima entrano fra quelli da attribuire.
    pub(super) fn collect_left_usage(&self) {
        if crate::handover::frozen() {
            return;
        }
        let Ok(rd) = std::fs::read_dir(self.cfg.state.join(LEFT_DIR)) else { return };
        for f in rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")) {
            let row = read_json(&f).as_ref().and_then(usage_from);
            let _ = std::fs::remove_file(&f);
            if let Some(row) = row {
                self.lock().recent_usage.push(row);
            }
        }
    }

    /// Chi ha passato il posto non rinnova: se il successore l'ha già fatto il token nuovo è nel file, se no gli si
    /// dà qualche secondo.
    pub(super) async fn await_heir_refresh(&self, name: &str, seen_token: Option<&str>) -> RefreshOutcome {
        for _ in 0..20 {
            let creds = read_json(&self.account_file(name)).unwrap_or(Value::Null);
            let token = creds.pointer("/claudeAiOauth/accessToken").and_then(Value::as_str).unwrap_or("").to_string();
            let expires_at = creds.pointer("/claudeAiOauth/expiresAt").and_then(Value::as_f64).unwrap_or(0.0);
            let changed = seen_token.is_none_or(|s| s != token);
            if !token.is_empty() && changed && expires_at > now_ms() {
                self.invalidate_accounts();
                return RefreshOutcome { ok: true, skipped: false, access_token: Some(token), expires_at, error: None };
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        RefreshOutcome::fail("il posto è passato e il successore non ha ancora rinnovato questo token")
    }
}
