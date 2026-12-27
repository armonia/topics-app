//! The decision's reasons are code; the card is read by a person
//! (`standingReason` of `services/reconciler-topics-effects.ts`).

/// Opening of the one "why it stands still" note of a card: each new one replaces it.
pub(super) const STANDING_NOTE_PREFIX: &str = "Card ferma:"; // allow-italian: user-facing board comment

/// Reasons said whole, or whose end does not matter.
const SAID: &[(&str, bool, &str)] = &[
    ("the bounce cap", true, "ha esaurito i rimandi"),                                                 // allow-italian: user-facing board comment
    ("declared wait", false, "attesa dichiarata"),                                                     // allow-italian: user-facing board comment
    ("waiting on another card", false, "aspetta un'altra card"),                                       // allow-italian: user-facing board comment
    ("the pull request head is not the delivered commit", false, "la testa della PR non è il commit consegnato"), // allow-italian: user-facing board comment
    ("parked in backlog", true, "parcheggiata in backlog finché una persona non la sposta in Todo"),   // allow-italian: user-facing board comment
    ("delivered, not in review yet", false, "consegnata, non ancora in review"),                       // allow-italian: user-facing board comment
    ("the machine that runs it", true, "la riavvia la macchina che la sta facendo"),                   // allow-italian: user-facing board comment
    ("waiting for a free seat", false, "aspetta un posto libero"),                                     // allow-italian: user-facing board comment
    ("dispatch is off", true, "il dispatch è spento o in pausa su questa board"),                      // allow-italian: user-facing board comment
    ("the model quota is spent", false, "la quota del modello è finita"),                              // allow-italian: user-facing board comment
    ("delivered without a commit", true, "consegnata senza commit: la chiude una persona"),            // allow-italian: user-facing board comment
    ("the delivery branch is gone", true, "il ramo consegnato non c'è più e il suo commit non è su main"), // allow-italian: user-facing board comment
    ("the delivery is to be looked at", true, "la consegna va guardata: la chiude una persona"),       // allow-italian: user-facing board comment
    ("this card waits for a person's approval", false, "aspetta l'approvazione di una persona"),       // allow-italian: user-facing board comment
    ("files were left uncommitted", true, "ha file rimasti fuori dai commit"),                         // allow-italian: user-facing board comment
    ("CI failed for a machine reason: rerun soon", false, "la CI è caduta per colpa delle macchine: si rilancia"), // allow-italian: user-facing board comment
    ("the card still has open steps", false, "ha ancora passi aperti"),                                // allow-italian: user-facing board comment
    ("a person took the card", false, "l'ha presa in mano una persona"),                               // allow-italian: user-facing board comment
    ("the work is a person's", false, "il lavoro lo fa una persona"),                                  // allow-italian: user-facing board comment
    ("the conflict with main is still there", true, "il conflitto con main c'è ancora dopo i giri previsti"), // allow-italian: user-facing board comment
    ("the conflict with main is a person's to resolve", false, "il conflitto con main lo risolve una persona"), // allow-italian: user-facing board comment
    ("waiting for a person's review", false, "aspetta la revisione di una persona"),                   // allow-italian: user-facing board comment
    ("waiting for a person to approve the merge", false, "aspetta l'approvazione dell'unione"),        // allow-italian: user-facing board comment
    ("the next step is start_agent", true, "è in coda: parte quando il dispatcher ha un posto"),       // allow-italian: user-facing board comment
];

/// Reasons that carry the words of somebody else: `$1` is the rest.
const CARRIED: &[(&str, &str, &str)] = &[
    ("a question for a person: ", "aspetta una risposta: ", ""),                                                // allow-italian: user-facing board comment
    ("waiting for the pull request CI before the review: ", "aspetta la CI della PR prima della revisione (", ")"), // allow-italian: user-facing board comment
    ("the pull request CI did not conclude, no reviewer started: ", "la CI della PR non è arrivata in fondo e il revisore non è partito (", ")"), // allow-italian: user-facing board comment
    ("no room to start an agent: ", "non c'è posto per un agente: ", ""),                                       // allow-italian: user-facing board comment
    ("cannot read ", "stato non leggibile (", ")"),                                                             // allow-italian: user-facing board comment
    ("delivered without a commit, a person decides: ", "consegnata senza commit, decide una persona (", ")"),   // allow-italian: user-facing board comment
];

/// The word (`\w+`) at the start, and what follows.
fn word(text: &str) -> Option<(&str, &str)> {
    let end = text.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(text.len());
    (end > 0).then(|| text.split_at(end))
}

/// `(\d+) times <tail>:? ?(.*)` after `head`: the count and the reason.
fn counted<'a>(reason: &'a str, head: &str, tail: &str) -> Option<(&'a str, &'a str)> {
    let (count, rest) = word(reason.strip_prefix(head)?)?;
    let rest = rest.strip_prefix(tail).filter(|_| count.bytes().all(|b| b.is_ascii_digit()))?;
    let rest = rest.strip_prefix(':').unwrap_or(rest);
    Some((count, rest.strip_prefix(' ').unwrap_or(rest)))
}

pub(super) fn standing_reason(reason: &str) -> String {
    // A reason whose end is ignored is one line: words with more in them are somebody else's.
    let one_line = !reason.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    let whole = |(said, open, _): &&(&str, bool, &str)| if *open { one_line && reason.starts_with(said) } else { reason == *said };
    if let Some((_, _, it)) = SAID.iter().find(whole) {
        return it.to_string();
    }
    if let Some((rest, before, after)) = CARRIED.iter().find_map(|(head, before, after)| Some((reason.strip_prefix(head)?, before, after))) {
        return format!("{before}{rest}{after}").trim().to_string();
    }
    if let Some((times, why)) = counted(reason, "CI failed for a machine reason ", " times on this commit") {
        return format!("la CI è caduta per colpa delle macchine anche dopo {times} rilanci. {why}").trim().to_string(); // allow-italian: user-facing board comment
    }
    if let Some((times, why)) = counted(reason, "merge was tried ", " times with no effect") {
        return format!("unione tentata {times} volte senza arrivare su main. {why}").trim().to_string(); // allow-italian: user-facing board comment
    }
    let named = |head: &str| reason.strip_prefix(head).filter(|_| one_line).and_then(word);
    if let Some((sha, _)) = named("the branch also has commit ") {
        return format!("sul ramo c'è il commit `{sha}` che non è su main: la card resta aperta"); // allow-italian: user-facing board comment
    }
    if let Some((id, _)) = named("duplicate of card ").filter(|(_, rest)| rest.starts_with(", which is not done")) {
        return format!("doppione della card `{id}`, che non è ancora su main"); // allow-italian: user-facing board comment
    }
    if let Some((id, rest)) = named("said to duplicate card ") {
        return if rest.starts_with(", which is done with no commit") {
            format!("indicata come doppione della card `{id}`, chiusa senza commit: la chiude una persona") // allow-italian: user-facing board comment
        } else {
            format!("indicata come doppione della card `{id}`, che su questa board non c'è") // allow-italian: user-facing board comment
        };
    }
    if let Some((step, _)) = named("the next step is ") {
        return format!("il prossimo passo ({step}) è in mano all'automazione di sempre"); // allow-italian: user-facing board comment
    }
    reason.to_string()
}

#[cfg(test)]
mod tests {
    use super::standing_reason;

    /// What `standingReason` of the server answers, word for word.
    #[test]
    fn every_reason_reads_as_the_server_writes_it() {
        let table: Vec<(String, String)> = serde_json::from_str(include_str!("standing-reasons.json")).unwrap();
        assert!(table.len() > 35);
        for (reason, said) in table {
            assert_eq!(standing_reason(&reason), said, "{reason}");
        }
    }
}
