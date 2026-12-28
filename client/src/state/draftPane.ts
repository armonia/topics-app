/**
 * «Aperta ma non aperta»: il ciclo di vita di una chat NUOVA.
 *
 * Una bozza (`draft:<uuid>`) non è una tab come le altre. È un foglio bianco
 * che l'app tira fuori quando chiedi una chat nuova, e finché resta bianco non
 * possiede niente: nessun topic sul server, nessun messaggio, nessuna storia.
 * Trattarla come una tab normale produceva due difetti gemelli, tutti e due
 * segnalati:
 *
 *   • se ne potevano accumulare N vuote, una per ogni volta che chiedevi una
 *     chat nuova — tab identiche, indistinguibili, nessuna delle quali era
 *     «quella giusta»;
 *   • aprivi la chat nuova, cambiavi idea e tornavi su una tab esistente, e il
 *     foglio bianco restava lì per sempre.
 *
 * La regola, adesso: una bozza VUOTA è al massimo una, e vive finché la
 * guardi. Appena ci scrivi dentro smette di essere vuota e diventa tua — da
 * quel momento non se ne va più da sola.
 *
 * «Vuota» = niente testo, niente allegati in attesa. È la stessa domanda che
 * il composer si fa per decidere se il tasto Invia è acceso, e qui deve dare
 * la stessa risposta: il registro sotto lo tiene aggiornato ChatPane, che è
 * l'unico a sapere degli allegati (file e immagini incollate vivono in memoria,
 * non su localStorage — chiudere una bozza che ne ha uno vorrebbe dire
 * buttarlo).
 */

import { firstSendsInFlight } from './firstSendsInFlight';

/** La chiave con cui ChatPane conserva il testo non spedito di una pane. */
export function draftTextKey(paneId: string): string {
  return `draft:${paneId}`;
}

/**
 * Bozze che in questo momento hanno qualcosa dentro. La popola ChatPane; una
 * pane assente dal registro è una che non è mai stata disegnata in questa
 * sessione (riaperta all'avvio), e per quella si ripiega sul testo salvato.
 */
const dirtyDrafts = new Map<string, boolean>();

export function setDraftDirty(paneId: string, dirty: boolean): void {
  dirtyDrafts.set(paneId, dirty);
}

export function forgetDraft(paneId: string): void {
  dirtyDrafts.delete(paneId);
}

/** C'è qualcosa da perdere in questa bozza? */
export function isDraftPaneEmpty(paneId: string): boolean {
  if (firstSendsInFlight.has(paneId)) return false;
  const known = dirtyDrafts.get(paneId);
  if (known !== undefined) return !known;
  try {
    return (localStorage.getItem(draftTextKey(paneId)) ?? '').trim().length === 0;
  } catch {
    // Storage negato (Safari in privata, iframe di terze parti): meglio
    // rispondere «non è vuota» e tenersi una tab in più che chiuderne una con
    // dentro il lavoro di qualcuno.
    return false;
  }
}

/**
 * La bozza vuota già aperta, se c'è. Chiedere una chat nuova quando ne esiste
 * già una bianca non ne apre una seconda: riporta il fuoco su quella.
 */
export function findEmptyDraftPane(paneIds: readonly string[]): string | null {
  for (const id of paneIds) {
    if (!id.startsWith('draft:')) continue;
    if (isDraftPaneEmpty(id)) return id;
  }
  return null;
}

/**
 * An EMPTY draft may be closed. Touching it (a click in the field, a key) does
 * not make it yours: only typing or attaching something does, and that already
 * makes it non-empty.
 */
export function isDraftDisposable(paneId: string): boolean {
  return paneId.startsWith('draft:') && isDraftPaneEmpty(paneId);
}

// ── A project's new chat ─────────────────────────────────────────────────
//
// It is born as a real topic (drafts live only in the standalone group, not in
// a project's groups) but follows the draft's rule: at most one empty new chat
// in the whole app, and it closes by itself when left empty. The registry
// below lists the topics born from «new chat» and not written to yet; «empty»
// stays defined here, with the same function the drafts use.

const NEW_CHATS_KEY = 'project-new-chats';
const projectNewChats = new Map<string, string>(); // topicId → projectPath

function persistProjectNewChats(): void {
  try { localStorage.setItem(NEW_CHATS_KEY, JSON.stringify([...projectNewChats])); } catch { /* storage denied: the registry stays in memory */ }
}

try {
  const raw = localStorage.getItem(NEW_CHATS_KEY);
  if (raw) for (const [id, path] of JSON.parse(raw) as [string, string][]) projectNewChats.set(id, path);
} catch { /* unreadable registry: start empty */ }

export function registerProjectNewChat(topicId: string, projectPath: string): void {
  projectNewChats.set(topicId, projectPath);
  persistProjectNewChats();
}

/** The first message (or the close) makes it a real chat. */
export function forgetProjectNewChat(topicId: string): void {
  if (projectNewChats.delete(topicId)) persistProjectNewChats();
  dirtyDrafts.delete(topicId);
}

export function isProjectNewChat(topicId: string): boolean {
  return projectNewChats.has(topicId);
}

export function projectNewChatPath(topicId: string): string | undefined {
  return projectNewChats.get(topicId);
}

/** Ids of every project new chat still registered. */
export function projectNewChatIds(): string[] {
  return [...projectNewChats.keys()];
}

/** A project new chat that is still blank (no text, no attachment). */
export function isProjectNewChatEmpty(topicId: string): boolean {
  return projectNewChats.has(topicId) && isDraftPaneEmpty(topicId);
}

/** The model and effort a draft becomes a chat with. Its composer's memory fills
 *  it in when it loads (`lib/composerMemory.ts`): imported here, the app would
 *  download that on opening; asked for on the send, the request would leave late. */
export const draftBirth: { read?: (draftId: string, store?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) => { provider?: string; model?: string; effort?: string } } = {};
