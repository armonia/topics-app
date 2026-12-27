//! Sub-agents admitted on this machine in the last two minutes
//! (`server/lib/subagent-births.ts`).

use super::js;
use crate::ports::SubagentRows;

/// `MEM_WINDOW_MS` of `server/services/mem-signal.ts`.
pub const MEM_WINDOW_MS: f64 = 120_000.0;
/// Live children per parent when the memory cannot be measured.
pub const MAX_CHILDREN_PER_PARENT_UNMEASURED: usize = 5;

/// What this machine says about one more local child.
#[derive(Clone, Debug, Default)]
pub struct ChildRoom {
    pub admit: bool,
    pub reason: String,
    pub memory_unknown: bool,
    pub need_gb: Option<f64>,
    pub free_gb: Option<f64>,
}

/// One list for the whole tree, in memory only.
#[derive(Default)]
pub struct ChildBirths {
    births: Vec<(String, f64)>,
}

impl ChildBirths {
    fn recent(&mut self, now: f64) -> &mut Vec<(String, f64)> {
        self.births.retain(|(_, at)| now - at < MEM_WINDOW_MS);
        &mut self.births
    }

    pub fn note(&mut self, parent_key: &str, now: f64) {
        self.recent(now).push((parent_key.to_string(), now));
    }

    pub fn count(&mut self, parent_key: Option<&str>, now: f64) -> usize {
        self.recent(now).iter().filter(|(k, _)| parent_key.is_none_or(|p| p == k)).count()
    }

    pub fn seconds_to_next_release(&mut self, now: f64) -> u64 {
        let age = self.recent(now).first().map_or(0.0, |(_, at)| now - at);
        ((MEM_WINDOW_MS - age) / 1000.0).ceil().max(1.0) as u64
    }

    /// The memory gate of a local child: why not, or `None` after taking its reservation.
    pub fn admit(
        &mut self,
        rows: &dyn SubagentRows,
        parent_key: &str,
        live_here: usize,
        room: Option<&ChildRoom>,
        now: f64,
    ) -> Option<String> {
        if room.is_none_or(|r| r.memory_unknown) {
            let since = js::iso_time((now - MEM_WINDOW_MS) as i64);
            let written = rows.count_local_children_born_since(parent_key, &since);
            let live = live_here + self.count(Some(parent_key), now).saturating_sub(written);
            if live >= MAX_CHILDREN_PER_PARENT_UNMEASURED {
                return Some(format!(
                    "no memory for another sub-agent can be promised: this machine's memory cannot be measured right now, so each parent is held to {MAX_CHILDREN_PER_PARENT_UNMEASURED} ({live} live or starting for this parent). Retry in {} s, or when one of yours has finished.",
                    self.seconds_to_next_release(now)
                ));
            }
        }
        if let Some(r) = room.filter(|r| !r.admit) {
            let short = match (r.need_gb, r.free_gb) {
                (Some(need), Some(free)) if need > free => format!(
                    "short by {} GB: needs {} GB, has {} GB; ",
                    js::fixed1(need - free),
                    js::fixed1(need),
                    js::fixed1(free)
                ),
                _ => String::new(),
            };
            return Some(format!(
                "no memory for another sub-agent right now ({short}{}; {live_here} live for this parent). Retry in {} s, when the oldest reservation expires, or when running work has freed memory.",
                r.reason,
                self.seconds_to_next_release(now)
            ));
        }
        self.note(parent_key, now);
        None
    }
}
