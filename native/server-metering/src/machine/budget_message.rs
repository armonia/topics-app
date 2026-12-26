//! The sentence a card reads when the machine budget holds it back
//! (`server/services/dispatch-budget-message.ts`). The text is product copy.

use super::budget::AdmissionVerdict;
use super::util::{js_round, to_fixed};

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default)]
pub struct MemoryNumbers {
    #[serde(rename = "ourMemGB")]
    pub our_mem_gb: f64,
    #[serde(rename = "usableMemGB")]
    pub usable_mem_gb: f64,
    #[serde(rename = "reservedMemGB")]
    pub reserved_mem_gb: Option<f64>,
    #[serde(rename = "reservedCards")]
    pub reserved_cards: Option<f64>,
}

fn it_number(n: f64) -> String {
    to_fixed(n, 1).replacen('.', ",", 1)
}

fn percent(ratio: f64) -> String {
    format!("{}%", topics_server_core::js::number(js_round(ratio * 100.0)))
}

/// `quota` or `footprint` when memory is what blocks.
pub fn memory_clause(blocked_by: Option<&str>, cost_mem_gb: f64, free_quota_mem_gb: Option<f64>, our: f64, usable: f64) -> Option<&'static str> {
    if blocked_by != Some("memory") {
        return None;
    }
    if free_quota_mem_gb.is_some_and(|quota| cost_mem_gb > quota) {
        return Some("quota");
    }
    Some(if our > usable { "footprint" } else { "quota" })
}

pub fn machine_budget_message(verdict: &AdmissionVerdict, share: f64, mem: Option<&MemoryNumbers>) -> String {
    if verdict.blocked_by == Some("memory") {
        if let Some(mem) = mem {
            let clause = memory_clause(verdict.blocked_by, verdict.cost_mem_gb, verdict.free_quota_mem_gb, mem.our_mem_gb, mem.usable_mem_gb);
            if clause == Some("footprint") {
                return format!(
                    "Non c'è memoria per un altro agent: Topics tiene {} GB, oltre il {} della RAM ({} GB). Non ne parte un altro finché non scende: riparte da sé, niente è andato perso.",
                    it_number(mem.our_mem_gb),
                    percent(share),
                    it_number(mem.usable_mem_gb)
                );
            }
        }
        let reserve = mem
            .and_then(|m| m.reserved_cards.filter(|cards| *cards != 0.0).map(|cards| (m, cards)))
            .map(|(m, cards)| {
                format!(", riservati {} GB per {} card al lavoro", it_number(m.reserved_mem_gb.unwrap_or(0.0)), topics_server_core::js::number(cards))
            })
            .unwrap_or_default();
        let room = verdict
            .free_quota_mem_gb
            .map(|quota| format!(" (ne servono {} GB, liberi per Topics {} GB{reserve})", it_number(verdict.cost_mem_gb), it_number(quota)))
            .unwrap_or_default();
        return format!(
            "Non c'è memoria per un altro agent: il {} di quella libera non basta{room}. Non ne parte un altro finché non si libera: riparte da sé, niente è andato perso.",
            percent(share)
        );
    }
    let squeezed = if verdict.usable_core_units < verdict.budget_core_units - 0.05 { ", e il resto della macchina sta lavorando" } else { "" };
    format!(
        "Topics usa {} dei {} core a disposizione (quota {} del libero{squeezed}); un agent nuovo ne costa {}. Non ne parte un altro finché non scende: riparte da sé, niente è andato perso.",
        it_number(verdict.used_core_units),
        it_number(verdict.usable_core_units),
        percent(share),
        it_number(verdict.cost_core_units)
    )
}
