//! The sentences the flows write on cards, as Bun writes them. Those of
//! `shared/` and of the review card are copied and compared by the parity test.

pub const CHECKS_RUNNING_STOP: &str = "checks are still running on the commit being merged";
pub const CHECKS_NO_CI_VERDICT_STOP: &str = "the CI gave no verdict on the commit being merged";
pub const CHECKS_NEVER_MEASURED_STOP: &str = "la consegna non ha nessun check misurato (checks nullo) su una board che ne dichiara: non atterra finché la barra non gira sul suo commit"; // allow-italian: line on the card

/// `shared/person-copy.ts`.
pub const CI_NO_VERDICT_NOTE: &str = "CI senza verdetto sulla consegna: la card resta in review e atterra da sola appena la CI dà un esito verde. Per fondere comunque, usa «Landa comunque» sulla card: «Approva comunque» chiude senza fondere."; // allow-italian: board comment text
pub const CI_NO_VERDICT_LAND_NOTE: &str = "CI senza verdetto sulla consegna: il land aspetta che risponda. Una CI guasta non vale come verde, quindi niente è stato fuso; la decisione di atterrare è tenuta e la card atterra da sola appena la CI dà un esito verde. Per fondere comunque, usa «Landa comunque» sulla card."; // allow-italian: board comment text
pub const ALREADY_ON_MAIN_NOTE: &str = "Già su main: la card si chiude senza rimisurare la barra."; // allow-italian: board comment text
pub const REALIGNED_MEASURED_NOTE: &str = "I check (comandi locali e righe CI) hanno misurato la consegna, non la fusione che sta atterrando: nessuno li ha rimisurati su quest'ultima."; // allow-italian: board comment text
/// `shared/task-comment-service.ts`.
pub const FRESH_SESSION_NOTE: &str = "Task in coda per una nuova sessione. Conversazione e feedback sono conservati."; // allow-italian: server-written service event
/// `red-bounce.ts`.
pub const REVIEWER_ANSWER_NOTE: &str = "Risposta del revisore alla tua domanda"; // allow-italian: wording the agent reads
/// `rework-notes.ts`.
pub const REALIGN_FAILED_NOTE: &str = "**Riallineamento su main fallito"; // allow-italian: wording the agent reads
pub const MERGED_GATE_RED_NOTE: &str = "**Main fuso nel ramo"; // allow-italian: wording the agent reads
/// `review-ask-classifier.ts`.
pub const TECHNICAL_ASK_NOTE: &str = "Decidi tu, con la consigliata"; // allow-italian: wording the agent reads
pub const MAX_TECHNICAL_BOUNCES: usize = 2;
/// `review-checks.ts`.
pub const QUEUE_DELEGATED_NOTE: &str = "**Entrata in review con la CI non misurata**: la merge queue è accesa su main, e il verdetto lo dà il gruppo di merge, che rifà la suite su main più questa card."; // allow-italian: board comment text
pub const TOUCHED_TESTS_NAME: &str = "test:touched:review";
pub const TOUCHED_TESTS_CMD: &str = "bun run test:touched:review";
pub const NOT_MEASURED_EXIT: i64 = 97;
/// `review-checks-brakes.ts`.
pub const SWAP_INTERRUPTS_PER_DELIVERY: usize = 2;
