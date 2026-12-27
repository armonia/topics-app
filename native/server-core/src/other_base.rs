//! `otherBaseReason` of `server/services/card-pull-request.ts` (LAND-23).

/// Why the board does not land a card whose pull request targets another branch:
/// it merges into the default branch only, so merging main into the card's branch
/// or reporting it landed would both be wrong.
pub fn other_base_reason(pr: Option<i64>, base: Option<&str>, merged: bool) -> String {
    let which = pr.filter(|n| *n != 0).map_or_else(|| "la PR della card".to_string(), |n| format!("la PR #{n}")); // allow-italian: reason shown on the card
    let named = base.filter(|b| !b.is_empty()).map_or_else(|| "un altro ramo".to_string(), |b| format!("'{b}'")); // allow-italian: reason shown on the card
    if merged {
        format!("{which} è stata unita in {named}, non nel ramo principale: il lavoro non è atterrato. Ci arriva quando chi porta avanti {named} lo unisce nel ramo principale; la board non unisce niente") // allow-italian: reason shown on the card
    } else {
        format!("{which} ha come base {named}, non il ramo principale: la unisce chi porta avanti {named} (su GitHub o con la procedura di quel ramo), non la board. Nessuna unione di main nel ramo") // allow-italian: reason shown on the card
    }
}
