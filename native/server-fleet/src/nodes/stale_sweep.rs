//! Results owed to a parent chat for 15 minutes are delivered again
//! (`lib/subagent-stale-sweep.ts`).

use std::collections::{HashMap, HashSet};

use crate::ports::nodes::PendingResults;

const STALE_RESULT_MS: i64 = 15 * 60_000;
const STALE_SWEEP_MS: i64 = 60_000;

#[derive(Debug, Default)]
pub struct StaleSweep {
    first_seen: HashMap<String, i64>,
    last_sweep: i64,
}

impl StaleSweep {
    /// How many results were asked to be delivered again.
    pub fn sweep(&mut self, ports: &impl PendingResults, now: i64) -> usize {
        if now - self.last_sweep < STALE_SWEEP_MS {
            return 0;
        }
        self.last_sweep = now;
        let mut owed = HashSet::new();
        let mut asked = 0;
        for pending in ports.all_pending() {
            owed.insert(pending.key.clone());
            let since = *self.first_seen.entry(pending.key.clone()).or_insert(now);
            if now - since < STALE_RESULT_MS {
                continue;
            }
            self.first_seen.insert(pending.key.clone(), now);
            ports.deliver(&pending);
            asked += 1;
        }
        self.first_seen.retain(|key, _| owed.contains(key));
        asked
    }
}
