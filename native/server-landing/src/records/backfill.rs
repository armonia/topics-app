//! `delivery-backfill.ts`: a card reaches review through more than one door and
//! only two of them photograph the delivery. This pass fills the holes of the others.

use std::collections::HashMap;

use super::{full, rows, str_of, RecordError, Records};
use crate::ports::{DeliverySources, DiffStat};

impl Records<'_> {
    pub fn backfill_deliveries(&self, sources: &dyn DeliverySources) -> Result<(), RecordError> {
        // A card with its commit but no numbers counts too: it asked for an
        // approval without saying of what.
        let cards = rows(
            self.db,
            "SELECT id, status, delivery_commit FROM tasks
              WHERE archived = 0 AND status IN ('review', 'done')
                AND (delivery_commit IS NULL OR delivery_files_changed IS NULL)",
            [],
        )?;
        let (memory, now) = (sources.judged(), topics_server_core::js::now_ms());
        // One question for a repository, not one for each of its cards.
        let mut main_refs: HashMap<String, String> = HashMap::new();
        for card in &cards {
            let Some(id) = str_of(card, "id") else { continue };
            let Some(place) = sources.delivered_branch(id) else { continue };
            // A closed card whose branch has not moved had no code yesterday and has none now.
            // Asked again after a day: who else holds its commits is not among these.
            let from = sources.branch_tip(&place.repo, &place.branch).filter(|_| str_of(card, "status") == Some("done"));
            let from = from.map(|tip| format!("{} {} {tip} {}", place.repo, place.branch, str_of(card, "delivery_commit").unwrap_or("none")));
            if from.as_deref().zip(memory).is_some_and(|(from, memory)| memory.unchanged(id, from, now)) {
                continue;
            }
            let nothing_found = || {
                if let Some(memory) = memory {
                    memory.note(id, from.clone(), now);
                }
            };
            let main_ref = main_refs.entry(place.repo.clone()).or_insert_with(|| {
                sources.main_ref(&place.repo).unwrap_or_else(|| topics_server_core::work_branch::of(std::path::Path::new(&place.repo)))
            });
            // Its own last commit, never the tip of the branch: the tip can be another card's work.
            let Some(own) = sources.own_commit(&place.repo, &place.branch, main_ref) else { continue };
            let Some(commit) = own.commit.as_deref().filter(|c| !c.is_empty()) else {
                nothing_found();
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
            } else {
                nothing_found();
            }
        }
        if let Some(Err(error)) = memory.map(|memory| memory.save(now)) {
            eprintln!("[landing] the closed cards with nothing to measure were not written down, a restart asks for them again: {error}");
        }
        Ok(())
    }
}
