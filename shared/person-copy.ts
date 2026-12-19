/**
 * Copy of the system texts a person reads in a card thread (card 5444ec4d).
 * Pure functions: the text never carries a commit hash, a run id, an absolute
 * path, an ISO timestamp or a tool name in backticks. What the person needs is
 * what changed, what is next and what is asked of them. The ids stay in the
 * structured fields of the comment, never in the sentence.
 */

/** Things a text for people must not contain; each entry names the kind. */
const FORBIDDEN: Array<[string, RegExp]> = [
  ["hash", /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/],
  ["path", /(?:^|[\s(`"'])(?:\/(?:Users|home|tmp|var|private|opt|etc)\/|[A-Za-z]:\\)\S*/],
  ["iso", /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/],
  ["tool", /`(?:send_to_agent|spawn_agent|update_task|comment_task|get_task|list_tasks|create_task|read_agent|stop_agent|wait_for_[a-z_]+|bun [^`]*|git [^`]*|gh [^`]*|[a-z]+_[a-z_]+\([^`]*\))`/],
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

/** Starts with «CI senza verdetto su»: the board replaces the older copy by that prefix. */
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

export function checksSummaryGreen(skipped: string[]): string {
  return skipped.length
    ? `Checks pre-review verdi (saltati: ${skipped.join(", ")}, nessun commit proprio).` // allow-italian: board comment text, Italian by design
    : "Checks pre-review verdi.";
}
