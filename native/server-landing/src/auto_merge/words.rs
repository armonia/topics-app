//! What the agent is told when its card comes back, and the notes written for people.

/// A commit of the branch credits an assistant, or has a foreign author.
pub(super) const ATTRIBUTION_INSTRUCTION: &str =
    "Il land ha rifiutato il tuo ramo: un commit porta una riga Co-Authored-By a un assistente, o un autore diverso dall'identità del repo. Ricrea SOLO i commit tuoi, senza quella riga e con l'autore del repo (`git config user.name` / `user.email`), sul tuo ramo (`git rebase` con `git commit --amend --reset-author` o un reword). Non scrivere mai quella riga nei messaggi. Poi rimetti in review con update_task(status=\"review\"). Resta vietato toccare main."; // allow-italian: told to the agent, whose cards are in Italian

/// The branch is not publishable as it is.
pub(super) const REBASE_INSTRUCTION: &str =
    "Il land del tuo branch su main non è riuscito: dal ramo non si riesce a isolare il lavoro di questa card (porta anche commit che non sono suoi, o non se ne distingue nessuno). Rifai la BASE del tuo ramo sul main aggiornato (`git rebase main`: il tronco è il main LOCALE, perché è lì che il land fonde, e il land ci porta dentro `origin/main` da solo prima di toccare il tuo ramo; se il repo non ha `main` in locale: `git fetch origin main && git rebase origin/main`), NON un merge di main dentro il ramo: dopo la rebase il ramo deve portare SOLO i tuoi commit. Poi rimetti in review con update_task(status=\"review\"). Resta vietato toccare main: niente push, niente merge verso main."; // allow-italian: told to the agent, whose cards are in Italian

/// A requirement id defined twice, and whose is whose cannot be told.
pub(super) const DUPLICATE_ID_INSTRUCTION: &str =
    "Il riallineamento con main ha trovato lo stesso id di requisito definito due volte in una spec, e non riesce a dire con certezza quale definizione sia quella del tuo ramo (quella rimasta è di main, non si tocca). Guarda il `reason` di questo fallimento: nomina l'id e il primo numero libero per quel prefisso. Rinumera TU la tua definizione a quel numero, aggiorna il suo `@covers` e i riferimenti nei commenti dei file che hai toccato, committa, poi rimetti in review con update_task(status=\"review\")."; // allow-italian: told to the agent, whose cards are in Italian

/// The merge queue threw the pull request out for a red of its own.
pub(super) const EJECTED_INSTRUCTION: &str =
    "GitHub ha tolto la PR del tuo ramo dalla merge queue: un job del gruppo di merge (il tuo ramo messo sopra main) è rosso. Qui sotto ci sono il job, lo step e il log. Riproduci il rosso sul tuo ramo fuso con origin/main, correggilo, committa, poi rimetti in review con update_task(status=\"review\"). La board non rimette in coda la PR finché il ramo non porta un commit nuovo. Resta vietato toccare main."; // allow-italian: told to the agent, whose cards are in Italian

/// A migration of the branch shares its number with one on main.
pub(super) const MIGRATION_COLLISION_INSTRUCTION: &str =
    "Il riallineamento con main ha trovato una migration del tuo ramo con lo stesso numero di una già su main. Rinumerala col prefisso timestamp (`bun run migration:new <slug>`, mai le migration già applicate su main), rigenera il manifest, committa, poi rimetti in review con update_task(status=\"review\")."; // allow-italian: told to the agent, whose cards are in Italian

/// The branch takes a requirement id already taken.
pub(super) const SPEC_ID_COLLISION_INSTRUCTION: &str =
    "Prima del push ho trovato nel tuo ramo un id di requisito già preso (in openspec/specs o in una change attiva di openspec/changes). Il `reason` nomina l'id e dove vive. Rinumera la TUA definizione nel primo id libero guardando ENTRAMBE le cartelle (`bun run check:req-ids` lo verifica in 0,1 s), aggiorna i suoi @covers, committa, poi rimetti in review con update_task(status=\"review\")."; // allow-italian: told to the agent, whose cards are in Italian

/// The realign merge turned a fast static gate red.
pub(super) const REALIGN_GATES_INSTRUCTION: &str =
    "Il land ha riportato main dentro il tuo ramo e la fusione fa uscire rosso un cancello statico (comando e riga nel commento sopra): non ho spinto niente e il ramo è tornato com'era. Nel tuo worktree rifai la base con `git fetch origin && git rebase origin/main` (mai un merge di main nel ramo), correggi ciò che il cancello boccia, committa, poi rimetti in review con update_task(status=\"review\"). Resta vietato toccare main: niente push, niente merge verso main."; // allow-italian: told to the agent, whose cards are in Italian

/// `autoLandedNote` of `shared/person-copy.ts`.
pub(super) const AUTO_LANDED: &str =
    "Atterrata da sola: la barra della board è verde per intero sulla consegna, niente richiede una persona e la card non fa domande. Si chiude solo a merge confermato su main; se il ramo si è mosso o è rimasto indietro non lo tocco e resta in review."; // allow-italian: board comment

/// `deliveryNotOnBranchNote` of `shared/person-copy.ts`.
pub(super) const DELIVERY_NOT_ON_BRANCH: &str =
    "la consegna approvata non è più raggiungibile dal ramo (ribasato o riscritto dopo la consegna): pubblico la punta del ramo, che può non essere ciò che hai approvato"; // allow-italian: board comment

/// `addedAfterDeliveryNote` of `shared/person-copy.ts`.
pub(super) fn added_after_delivery(n: i64) -> String {
    if n == 1 {
        "il ramo porta 1 commit aggiunto DOPO la consegna approvata: lo pubblico anche lui".into()
    // allow-italian: board comment
    } else {
        format!(
            "il ramo porta {n} commit aggiunti DOPO la consegna approvata: li pubblico anche loro"
        ) // allow-italian: board comment
    }
}
