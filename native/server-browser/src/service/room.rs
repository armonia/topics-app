//! Room and rank of the shared browser: which page closes when there are too many,
//! and whether it runs in the background band.

use super::*;

impl ChromiumEngine {
    /// Asked again after whatever changes who is using the browser. With no context
    /// at all nobody is waiting on it.
    pub(crate) fn refresh_priority(&self) {
        let ids: Vec<String> = lock(&self.inner).contexts.keys().cloned().collect();
        let background = ids.iter().all(|id| (self.hooks.is_agents)(id));
        // A browser being launched right now is asked at its first context.
        let pid = self.browser.try_lock().ok().and_then(|slot| slot.as_ref().and_then(|b| b.pid())).map(i64::from);
        self.qos.refresh(background, pid);
    }

    /// Closes the page left alone longest, to make room: no viewer, no stream, no
    /// agent, idle for a while and nothing typed in it (BROWSER-LIMIT-01). Any doubt
    /// keeps it open. Its cookies and last url are saved by the destroy.
    pub(super) async fn evict_one(&self) -> bool {
        let now = now_ms();
        let idle_for = self.cfg.evict_idle.as_millis() as u64;
        let mut idle: Vec<(u64, Arc<Context>)> = {
            let inner = lock(&self.inner);
            let kept = |c: &&Arc<Context>| !c.is_sidecar() && !inner.agent_driven.contains(&c.id) && !(self.hooks.is_watched)(&c.id);
            inner.contexts.values().filter(kept).map(|c| (lock(&c.data).last_activity, c.clone())).filter(|(at, _)| now.saturating_sub(*at) >= idle_for).collect()
        };
        idle.sort_by_key(|(at, _)| *at);
        for (_, ctx) in idle {
            if !ctx.cast.lock().await.viewers.is_empty() {
                continue;
            }
            if !matches!(ctx.page.eval_json(HAS_UNSENT_TEXT).await, Ok(Some(Value::Bool(false)))) {
                continue;
            }
            println!("[browser] page ceiling: closing unused context {}", ctx.id);
            self.destroy(&ctx.id).await;
            return true;
        }
        false
    }
}
