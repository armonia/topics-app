/** What a card's agent is told when a land sends the card back to it (`landFallout`, `task-automerge.ts`). */

/** What the agent does when the land refused its branch for an attribution line. */
export const ATTRIBUTION_INSTRUCTION =
  "Il land ha rifiutato il tuo ramo: un commit porta una riga Co-Authored-By a un assistente, o un autore diverso " +
  "dall'identità del repo. Ricrea SOLO i commit tuoi, senza quella riga e con l'autore del repo (`git config user.name` / " +
  "`user.email`), sul tuo ramo (`git rebase` con `git commit --amend --reset-author` o un reword). Non scrivere mai " +
  "quella riga nei messaggi. Poi rimetti in review con update_task(status=\"review\"). Resta vietato toccare main.";

/** The instruction for the agent when it is its own branch that cannot be published. */
export const REBASE_INSTRUCTION =
  "Il land del tuo branch su main non è riuscito: dal ramo non si riesce a isolare il lavoro di questa card " +
  "(porta anche commit che non sono suoi, o non se ne distingue nessuno). Rifai la BASE del tuo ramo sul main " +
  "aggiornato (`git rebase main`: il tronco è il main LOCALE, perché è lì che il land fonde, e il land ci porta " +
  "dentro `origin/main` da solo prima di toccare il tuo ramo; se il repo non ha `main` in locale: `git fetch origin main && git rebase origin/main`), NON un merge di main dentro il ramo: dopo la rebase " +
  "il ramo deve portare SOLO i tuoi commit. Poi rimetti in review con update_task(status=\"review\"). " +
  "Resta vietato toccare main: niente push, niente merge verso main.";

/** The instruction for the agent when the realign finds a duplicate spec id it cannot attribute. */
export const DUPLICATE_ID_INSTRUCTION =
  "Il riallineamento con main ha trovato lo stesso id di requisito definito due volte in una spec, e non riesce a " +
  "dire con certezza quale definizione sia quella del tuo ramo (quella rimasta è di main, non si tocca). Guarda il " +
  "`reason` di questo fallimento: nomina l'id e il primo numero libero per quel prefisso. Rinumera TU la tua " +
  "definizione a quel numero, aggiorna il suo `@covers` e i riferimenti nei commenti dei file che hai toccato, " +
  "committa, poi rimetti in review con update_task(status=\"review\").";

/** The instruction for the agent when the merge queue threw its pull request out for a red of its own. */
export const EJECTED_INSTRUCTION =
  "GitHub ha tolto la PR del tuo ramo dalla merge queue: un job del gruppo di merge (il tuo ramo messo sopra main) è " +
  "rosso. Qui sotto ci sono il job, lo step e il log. Riproduci il rosso sul tuo ramo fuso con origin/main, correggilo, " +
  "committa, poi rimetti in review con update_task(status=\"review\"). La board non rimette in coda la PR finché il ramo non " +
  "porta un commit nuovo. Resta vietato toccare main.";

/** The instruction for the agent when the realign finds a migration that shares its number with main. */
export const MIGRATION_COLLISION_INSTRUCTION =
  "Il riallineamento con main ha trovato una migration del tuo ramo con lo stesso numero di una già su main. " +
  "Rinumerala col prefisso timestamp (`bun run migration:new <slug>`, mai le migration già applicate su main), " +
  "rigenera il manifest, committa, poi rimetti in review con update_task(status=\"review\").";

/** The instruction for the agent when the branch takes a requirement id that is already taken. */
export const SPEC_ID_COLLISION_INSTRUCTION =
  "Prima del push ho trovato nel tuo ramo un id di requisito già preso (in openspec/specs o in una change attiva di " +
  "openspec/changes). Il `reason` nomina l'id e dove vive. Rinumera la TUA definizione nel primo id libero guardando " +
  "ENTRAMBE le cartelle (`bun run check:req-ids` lo verifica in 0,1 s), aggiorna i suoi @covers, committa, poi " +
  "rimetti in review con update_task(status=\"review\").";
