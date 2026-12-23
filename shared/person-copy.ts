/**
 * Copy of the system texts a person reads in a card thread (card 5444ec4d).
 * Pure functions: the text never carries a commit hash, a run id, an absolute
 * path, an ISO timestamp or a tool name in backticks. What the person needs is
 * what changed, what is next and what is asked of them. The ids stay in the
 * structured fields of the comment, never in the sentence.
 */

/** Things a text for people must not contain; each entry names the kind. */
const FORBIDDEN: Array<[string, RegExp]> = [
  // 8+ hex characters (letters only included, «deadbeef»), or 7 with a digit and a letter.
  ["hash", /\b(?:[0-9a-f]{8,40}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7})\b/],
  // Any absolute path of two or more segments, a home path, a Windows drive.
  ["path", /(?:^|[\s(`"'«])(?:~\/|\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+|[A-Za-z]:\\)\S*/],
  ["iso", /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/],
  // A backticked snake_case name, a call, or a shell command.
  ["tool", /`(?:[^`\s]*_[^`\s]*|[^`]*\([^`]*\)|(?:bun|git|gh|npm|npx|curl|sqlite3)\b[^`]*)`/],
];

/**
 * Kinds of forbidden content found in `text`, empty when it is clean.
 */
export function humanTextViolations(text: string): string[] {
  return FORBIDDEN.filter(([, re]) => re.test(text)).map(([kind]) => kind);
}

export function duplicatePreviewNote(otherTitle: string): string {
  const title = otherTitle.trim().slice(0, 60);
  return (
    `L'anteprima è la stessa immagine di un'altra card${title ? `, «${title}»` : ""}. ` + // allow-italian: board comment text, Italian by design
    "Non è un blocco: due card sullo stesso pannello possono avere davvero la stessa immagine. " + // allow-italian: board comment text, Italian by design
    "Ma se è una svista, questa consegna non ha ancora un'evidenza sua." // allow-italian: board comment text, Italian by design
  );
}

export function runsOnNodeNote(node: string): string {
  return `Questa card gira sul nodo «${node}». Stato e commenti di servizio arrivano qui a ogni giro; il ramo torna a consegna fatta.`; // allow-italian: board comment text, Italian by design
}

export function nodeKeepsOldCopyNote(node: string): string {
  return `Il nodo «${node}» ha ancora la copia della consegna precedente e non la cancella: cancellala là, poi rimetti la card in coda.`; // allow-italian: board comment text, Italian by design
}

export function branchFromNodeNote(node: string, planted: boolean, reason?: string | null): string {
  return planted
    ? `Consegnato dal nodo «${node}»: il ramo è arrivato in questo checkout.` // allow-italian: board comment text, Italian by design
    : `Consegnato dal nodo «${node}», ma il ramo non è arrivato: ${reason ?? "motivo non dichiarato"}.`; // allow-italian: board comment text, Italian by design
}

export const NO_BRANCH_REQUEUE_NOTE = "Ramo non consegnato dal nodo"; // allow-italian: board comment text, Italian by design

/** A card that came back from a node without its branch goes back in the queue, on another machine when there is one. */
export function noBranchRequeueNote(node: string, reason?: string | null): string {
  return `${NO_BRANCH_REQUEUE_NOTE} «${node}» (${reason ?? "motivo non dichiarato"}): la card torna in coda su un'altra macchina, e per questo repository il nodo resta escluso per un'ora.`; // allow-italian: board comment text, Italian by design
}

/** Starts with the CI-without-verdict prefix: the board replaces the older copy by that prefix. */
export function ciNoVerdictNote(): string {
  return (
    "CI senza verdetto sulla consegna: la card resta in review e atterra da sola appena la CI dà un esito verde. " + // allow-italian: board comment text, Italian by design
    "Per fondere comunque, usa «Landa comunque» sulla card: «Approva comunque» chiude senza fondere." // allow-italian: board comment text, Italian by design
  );
}

export function ciNoVerdictLandNote(): string {
  return (
    "CI senza verdetto sulla consegna: il land aspetta che risponda. " + // allow-italian: board comment text, Italian by design
    "Una CI guasta non vale come verde, quindi niente è stato fuso; la decisione di atterrare è tenuta e la card " + // allow-italian: board comment text, Italian by design
    "atterra da sola appena la CI dà un esito verde. Per fondere comunque, usa «Landa comunque» sulla card." // allow-italian: board comment text, Italian by design
  );
}

export function alreadyOnMainNote(): string {
  return "Già su main: la card si chiude senza rimisurare la barra."; // allow-italian: board comment text, Italian by design
}

export function realignedMeasuredNote(measuredCommit: boolean): string {
  return measuredCommit
    ? "I check (comandi locali e righe CI) hanno misurato la consegna, non la fusione che sta atterrando: nessuno li ha rimisurati su quest'ultima." // allow-italian: board comment text, Italian by design
    : "I check hanno misurato la consegna, non la fusione che sta atterrando: nessuno li ha rimisurati su quest'ultima."; // allow-italian: board comment text, Italian by design
}

export function staleChecksNote(measured: boolean): string {
  return (
    "L'approvazione aspetta ancora un verdetto sulla consegna: la barra ha misurato " + // allow-italian: board comment text, Italian by design
    `${measured ? "una versione precedente" : "nessuna versione"}, la consegna è cambiata dopo. ` + // allow-italian: board comment text, Italian by design
    "Resta in review finché le due coincidono." // allow-italian: board comment text, Italian by design
  );
}

export function autoLandedNote(): string {
  return (
    "Atterrata da sola: la barra della board è verde per intero sulla consegna, niente richiede una persona " + // allow-italian: board comment text, Italian by design
    "e la card non fa domande. Si chiude solo a merge confermato su main; se il ramo si è mosso o è rimasto indietro non lo tocco e resta in review." // allow-italian: board comment text, Italian by design
  );
}

export function addedAfterDeliveryNote(n: number): string {
  return (
    `il ramo porta ${n} commit ${n === 1 ? "aggiunto" : "aggiunti"} DOPO la consegna approvata: ` + // allow-italian: board comment text, Italian by design
    `${n === 1 ? "lo pubblico" : "li pubblico"} anch${n === 1 ? "e lui" : "e loro"}` // allow-italian: board comment text, Italian by design
  );
}

export function deliveryNotOnBranchNote(): string {
  return "la consegna approvata non è più raggiungibile dal ramo (ribasato o riscritto dopo la consegna): pubblico la punta del ramo, che può non essere ciò che hai approvato"; // allow-italian: board comment text, Italian by design
}

export function sessionChangedNote(): string {
  return "Sessione cambiata: l'agente che lavora su questa card è un altro."; // allow-italian: board comment text, Italian by design
}

export function checksSummaryGreen(skipped: Array<string | { name: string; why: string }>): string {
  const items = skipped.map((s) => (typeof s === "string" ? `${s}, nessun commit proprio` : `${s.name}, ${s.why}`)); // allow-italian: board comment text, Italian by design
  return items.length ? `Checks pre-review verdi (saltati: ${items.join("; ")}).` : "Checks pre-review verdi."; // allow-italian: board comment text, Italian by design
}

export function nodeBaseMissingReason(): string {
  return (
    "il punto di partenza della consegna non è in questo checkout, nemmeno dopo aver aggiornato da origin: " + // allow-italian: board comment text, Italian by design
    "il pacchetto del nodo contiene solo il lavoro successivo, quindi non si applica. " + // allow-italian: board comment text, Italian by design
    "Aggiorna questo repo e riprova." // allow-italian: board comment text, Italian by design
  );
}

export function nodeBranchCreateFailedReason(): string {
  return "non sono riuscito a creare il ramo della consegna in questo checkout"; // allow-italian: board comment text, Italian by design
}

/** The note a card gets when its agent declares an external wait. */
export function waitNote(said: string | null, minutes: number, streak: number): string {
  return (
    (said ? `In attesa: ${said}. ` : "In attesa di una condizione esterna. ") + // allow-italian: board comment text, Italian by design
    `Rilascio lo slot, il task torna in coda e riprovo tra circa ${minutes} min` + // allow-italian: board comment text, Italian by design
    (streak > 1 ? ` (attesa ${streak}).` : ".") // allow-italian: board comment text, Italian by design
  );
}

/** The note when repeated waits hit the cap and the decision goes back to the person. */
export function waitedOutNote(streak: number, serieMs: number, said: string | null): string {
  const hours = Math.round(serieMs / 3_600_000);
  const minutes = Math.round(serieMs / 60_000);
  const howLong =
    serieMs >= 3_600_000
      ? `da circa ${hours} ${hours === 1 ? "ora" : "ore"}` // allow-italian: board comment text, Italian by design
      : minutes >= 1
        ? `da ${minutes} ${minutes === 1 ? "minuto" : "minuti"}` // allow-italian: board comment text, Italian by design
        : "da meno di un minuto"; // allow-italian: board comment text, Italian by design
  return (
    `Sono ${streak} ${streak === 1 ? "attesa" : "attese"} di fila per la stessa ragione, ${howLong}` + // allow-italian: board comment text, Italian by design
    (said ? `: ${said}.` : ".") +
    " La condizione non sta arrivando da sola, quindi la decisione torna a te. " + // allow-italian: board comment text, Italian by design
    "Rimetti il task in Todo per farlo riprovare, oppure sistema ciò che sta aspettando." // allow-italian: board comment text, Italian by design
  );
}
