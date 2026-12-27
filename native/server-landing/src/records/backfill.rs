//! `delivery-backfill.ts`: a card reaches review through more than one door and
//! only two of them photograph the delivery. This pass fills the holes of the others.

use super::{full, rows, str_of, RecordError, Records};
use crate::ports::{DeliverySources, DiffStat};

impl Records<'_> {
    pub fn backfill_deliveries(&self, sources: &dyn DeliverySources) -> Result<(), RecordError> {
        // A card with its commit but no numbers counts too: it asked for an
        // approval without saying of what.
        let cards = rows(
            self.db,
            "SELECT id, delivery_commit FROM tasks
              WHERE archived = 0 AND status IN ('review', 'done')
                AND (delivery_commit IS NULL OR delivery_files_changed IS NULL)",
            [],
        )?;
        for card in &cards {
            let Some(id) = str_of(card, "id") else {
                continue;
            };
            let Some(place) = sources.delivered_branch(id) else {
                continue;
            };
            let main_ref = sources
                .main_ref(&place.repo)
                .unwrap_or_else(|| "main".into());
            // Its own last commit, never the tip of the branch: the tip can be another card's work.
            let Some(own) = sources.own_commit(&place.repo, &place.branch, &main_ref) else {
                continue;
            };
            let Some(commit) = own.commit.as_deref().filter(|c| !c.is_empty()) else {
                continue;
            };
            // The ref before the column: the column points, the ref keeps the object.
            sources.keep_commit(&place.repo, id, commit);
            let stat: Option<DiffStat> = sources.diff_stat(&place.repo, &own.branch);
            // A new delivery resets the verdict. A missing measure does not: it
            // would throw away a witnessed landing at every round.
            if full(card, "delivery_commit").is_none() {
                self.record_delivery(id, Some(&own.branch), Some(commit), stat)?;
            } else if let Some(stat) = stat {
                self.set_delivery_stat(id, stat)?;
            }
        }
        Ok(())
    }
}
