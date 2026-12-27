//! `server/lib/card-outcome-registry.ts`: which cards each chat was woken about
//! or is still waiting on. In memory; one registry per server.

use std::collections::HashMap;

const CAP_PER_CHAT: usize = 200;
const OPEN_TTL_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Copy)]
struct Note {
    queued_at: i64,
    delivered_at: Option<i64>,
}

#[derive(Debug, Clone, Copy)]
pub struct CoverWindows {
    pub max_pending_ms: i64,
    pub delivered_grace_ms: i64,
}

#[derive(Default)]
pub struct CardOutcomeRegistry {
    seen: HashMap<String, Vec<(String, Note)>>,
    open: HashMap<String, Vec<(String, i64)>>,
}

impl CardOutcomeRegistry {
    pub fn note_queued(&mut self, session_key: &str, card_id: &str, at: i64) {
        let cards = self.seen.entry(session_key.into()).or_default();
        let previous = cards.iter().position(|c| c.0 == card_id).map(|i| cards.remove(i).1);
        let queued_at = previous.filter(|p| p.delivered_at.is_none()).map_or(at, |p| p.queued_at);
        cards.push((card_id.into(), Note { queued_at, delivered_at: None }));
        while cards.len() > CAP_PER_CHAT {
            cards.remove(0);
        }
    }

    pub fn note_delivered(&mut self, session_key: &str, card_id: &str, at: i64) {
        if let Some(note) = self.seen.get_mut(session_key).and_then(|c| c.iter_mut().find(|c| c.0 == card_id)) {
            note.1.delivered_at = Some(at);
        }
    }

    pub fn forget(&mut self, session_key: &str, card_id: &str) {
        if let Some(cards) = self.seen.get_mut(session_key) {
            cards.retain(|c| c.0 != card_id);
        }
    }

    pub fn text_names_noted_card(&mut self, session_key: &str, text: &str, w: CoverWindows, now: i64) -> bool {
        let Some(cards) = self.seen.get_mut(session_key) else { return false };
        let mut i = 0;
        while i < cards.len() {
            let (id, note) = (&cards[i].0, cards[i].1);
            let expired = match note.delivered_at {
                Some(at) => now - at > w.delivered_grace_ms,
                None => now - note.queued_at > w.max_pending_ms,
            };
            if expired {
                cards.remove(i);
                continue;
            }
            let units = super::text::len(id);
            if text.contains(id.as_str()) || (units > 8 && text.contains(&super::text::head(id, 8))) {
                return true;
            }
            i += 1;
        }
        false
    }

    pub fn note_open(&mut self, session_key: &str, card_id: &str, at: i64) {
        let cards = self.open.entry(session_key.into()).or_default();
        match cards.iter_mut().find(|c| c.0 == card_id) {
            Some(card) => card.1 = at,
            None => cards.push((card_id.into(), at)),
        }
        while cards.len() > CAP_PER_CHAT {
            cards.remove(0);
        }
    }

    pub fn note_closed(&mut self, session_key: &str, card_id: &str) {
        if let Some(cards) = self.open.get_mut(session_key) {
            cards.retain(|c| c.0 != card_id);
        }
    }

    pub fn session_awaits_outcome(&mut self, session_key: &str, now: i64) -> bool {
        if let Some(cards) = self.open.get_mut(session_key) {
            while let Some(&(_, at)) = cards.first() {
                if now - at > OPEN_TTL_MS {
                    cards.remove(0);
                } else {
                    return true;
                }
            }
        }
        self.seen.get(session_key).is_some_and(|c| c.iter().any(|c| c.1.delivered_at.is_none()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_card_is_named_until_its_window_closes() {
        let mut r = CardOutcomeRegistry::default();
        let w = CoverWindows { max_pending_ms: 100, delivered_grace_ms: 10 };
        r.note_queued("s", "0123456789", 0);
        assert!(r.session_awaits_outcome("s", 0));
        assert!(r.text_names_noted_card("s", "see 01234567", w, 50));
        r.note_delivered("s", "0123456789", 60);
        assert!(!r.session_awaits_outcome("s", 60));
        assert!(!r.text_names_noted_card("s", "see 01234567", w, 90));
        r.note_open("s", "a", 0);
        assert!(r.session_awaits_outcome("s", OPEN_TTL_MS));
        assert!(!r.session_awaits_outcome("s", OPEN_TTL_MS + 1));
    }
}
