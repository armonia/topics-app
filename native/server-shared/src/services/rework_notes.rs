//! `server/services/rework-notes.ts`: the first words of the notes the server
//! writes on a card when it sends the work back without a person asking.

pub const SERVER_RESTART_NOTE: &str = "Il server è ripartito mentre questa card girava su un nodo";
pub const REALIGN_FAILED_NOTE: &str = "**Riallineamento su main fallito";
pub const MERGED_GATE_RED_NOTE: &str = "**Main fuso nel ramo";
pub const HEAVY_FOUND_LATE_NOTE: &str = "Questo task è PESANTE";
pub const DELIVERY_STOPPED_NOTE: &str = "Consegna fermata dai controlli automatici";
