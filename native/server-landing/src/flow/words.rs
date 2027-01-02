//! The sentences the flows write on cards, as Bun writes them. Those of
//! `shared/` and of the review card are copied and compared by the parity test.

pub const CHECKS_RUNNING_STOP: &str = "checks are still running on the commit being merged";
pub const CHECKS_NO_CI_VERDICT_STOP: &str = "the CI gave no verdict on the commit being merged";
pub const CHECKS_NEVER_MEASURED_STOP: &str = "la consegna non ha nessun check misurato (checks nullo) su una board che ne dichiara: non atterra finché la barra non gira sul suo commit"; // allow-italian: line on the card

/// `tasks-land-proof.ts`: why a proven card stays open, and the line that says it.
pub fn rest_reason(commit: &str) -> String {
    format!("sul ramo c'è anche il commit {}, che non è su main", super::head(commit, 10)) // allow-italian: note on the card
}
pub fn stays_open_note(reason: &str) -> String {
    format!("La card non si chiude: {reason}. Consegnala di nuovo, oppure approvala come superata.") // allow-italian: note on the card
}

/// `shared/person-copy.ts`.
pub const CI_NO_VERDICT_NOTE: &str = "CI senza verdetto sulla consegna: la card resta in review e atterra da sola appena la CI dà un esito verde. Per fondere comunque, usa «Landa comunque» sulla card: «Approva comunque» chiude senza fondere."; // allow-italian: board comment text
pub const CI_NO_VERDICT_LAND_NOTE: &str = "CI senza verdetto sulla consegna: il land aspetta che risponda. Una CI guasta non vale come verde, quindi niente è stato fuso; la decisione di atterrare è tenuta e la card atterra da sola appena la CI dà un esito verde. Per fondere comunque, usa «Landa comunque» sulla card."; // allow-italian: board comment text
pub const ALREADY_ON_MAIN_NOTE: &str = "Già su main: la card si chiude senza rimisurare la barra."; // allow-italian: board comment text
pub const REALIGNED_MEASURED_NOTE: &str = "I check (comandi locali e righe CI) hanno misurato la consegna, non la fusione che sta atterrando: nessuno li ha rimisurati su quest'ultima."; // allow-italian: board comment text
/// `shared/task-comment-service.ts`.
pub const FRESH_SESSION_NOTE: &str = "Task in coda per una nuova sessione. Conversazione e feedback sono conservati."; // allow-italian: server-written service event
/// `red-bounce.ts`.
pub const REVIEWER_ANSWER_NOTE: &str = "Risposta del revisore alla tua domanda"; // allow-italian: wording the agent reads
/// `red-bounce.ts`.
pub const REVIEW_CAPPED_NOTE: &str = "Ripasso a orario fermo sul commit"; // allow-italian: note on the card
/// `rework-notes.ts`.
pub const REALIGN_FAILED_NOTE: &str = "**Riallineamento su main fallito"; // allow-italian: wording the agent reads
pub const MERGED_GATE_RED_NOTE: &str = "**Main fuso nel ramo"; // allow-italian: wording the agent reads
/// `review-ask-classifier.ts`.
pub const TECHNICAL_ASK_NOTE: &str = "Decidi tu, con la consigliata"; // allow-italian: wording the agent reads
pub const MAX_TECHNICAL_BOUNCES: usize = 2;
/// `review-checks.ts`.
pub const QUEUE_DELEGATED_NOTE: &str = "**Entrata in review con la CI non misurata**: la merge queue è accesa su main, e il verdetto lo dà il gruppo di merge, che rifà la suite su main più questa card."; // allow-italian: board comment text
/// A CI run that was cancelled, or ended with no verdict.
pub const CI_NO_OUTCOME_NOTE: &str = "**Entrata in review con la CI senza esito**: il giro di GitHub è stato annullato o è finito senza verdetto. Non è un rosso: la review rilegge la CI da sola, e se resta muta lo scrive qui."; // allow-italian: board comment text
pub const TOUCHED_TESTS_NAME: &str = "test:touched:review";
pub const TOUCHED_TESTS_CMD: &str = "bun run test:touched:review";
pub const NOT_MEASURED_EXIT: i64 = 97;
/// `review-checks-brakes.ts`.
pub const SWAP_INTERRUPTS_PER_DELIVERY: usize = 2;

/// Closed by someone's decision: a person, or the coordinator writing for them (`agent`).
/// A failed land never reopens such a card, it says what stayed on the branch. Only the
/// machine's own closes (`system`) and legacy rows are withdrawn.
pub(super) fn closed_on_purpose(card: &serde_json::Value) -> bool {
    card["status"] == "done" && (card["doneActor"] == "human" || card["doneActor"] == "agent")
}

/// The line a card that stays closed carries after a failed land.
pub(super) fn stayed_closed_line(card: &serde_json::Value) -> String {
    let filled = |key: &str| card[key].as_str().map(str::trim).filter(|v| !v.is_empty());
    let commit = filled("deliveryCommit").map(|c| c.chars().take(9).collect::<String>());
    let left = match (filled("deliveryBranch"), commit) {
        (Some(branch), Some(commit)) => format!("Sul ramo `{branch}` resta fuori da main il lavoro consegnato (commit `{commit}`)"), // allow-italian: note on the card
        (Some(branch), None) => format!("Sul ramo `{branch}` resta fuori da main il lavoro consegnato"), // allow-italian: note on the card
        (None, Some(commit)) => format!("Il commit consegnato `{commit}` resta fuori da main"), // allow-italian: note on the card
        (None, None) => "La consegna resta fuori da main".to_string(), // allow-italian: note on the card
    };
    format!("La card resta chiusa (l'ha chiusa una persona o la regia). {left}: landa a mano dal branch, o riapri tu stesso la card se va rifatta.") // allow-italian: note on the card
}
