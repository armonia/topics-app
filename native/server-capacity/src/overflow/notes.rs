//! The lines a person reads on a card that moved or stayed
//! (`server/services/dispatch-overflow.ts`).

use topics_server_core::js::number;

/// The one line when a card stays on a silent machine, and why.
pub fn pin_bound_note(machine_name: &str, reason: &str) -> String {
    format!("Resta su {machine_name} anche se non risponde: {reason}.") // allow-italian: text a person reads
}

/// The opening of the text-rule line: the slot `addComment` replaces.
pub const TEXT_HOLD_OPENING: &str = "Resta su questa macchina: il testo cita"; // allow-italian: text a person reads

/// The line on a card the text rule keeps here, with what it matched and how to free it.
pub fn text_hold_note(matched: &str) -> String {
    format!("{TEXT_HOLD_OPENING} {matched}, che di solito sta solo qui. Se la card non deve toccare i file di questa macchina, dichiara cosa le serve (requires, anche vuoto) e potrà andare su un'altra.") // allow-italian: text a person reads
}

/// The line when the classifier says the card must touch this machine's files outside its repo.
pub fn verdict_hold_note() -> String {
    format!("{TEXT_HOLD_OPENING} file di questa macchina fuori dal repo, e il classificatore dice che la card deve toccarli: per questo resta qui.") // allow-italian: text a person reads
}

/// Where the card went and why: a machine had a free seat, whatever the Mac's floor says.
pub fn overflow_note_immediate(machine_name: &str) -> String {
    format!("Spostata su {machine_name}: c'era un posto libero lì. Per tenerla sul Mac segnala «solo Mac» sulla card o sulla board: scegliere a mano questo Mac come macchina non basta, vale come la macchina predefinita.") // allow-italian: text a person reads
}

/// The line on a card moved off a machine that cannot run it.
pub fn reassign_note(from_name: &str, to_name: Option<&str>, mute_minutes: Option<f64>) -> String {
    let to = to_name.unwrap_or("questo Mac"); // allow-italian: text a person reads
    match mute_minutes {
        Some(minutes) => format!("Spostata da {from_name} a {to}: {from_name} non dà segni di vita da {} minuti.", number(minutes)), // allow-italian: text a person reads
        None => format!("Spostata da {from_name} a {to}: quella macchina non può accendersi o non prende più card, e la card sarebbe rimasta in coda senza fine."), // allow-italian: text a person reads
    }
}
