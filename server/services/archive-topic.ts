/**
 * Archiviare un topic, per intero, in un posto solo.
 *
 * PERCHÉ ESISTE. Archiviare si faceva in tre punti e solo due facevano le
 * pulizie. Il terzo — `archiveTopic` in server.ts, quello che il dispatcher usa
 * per potare i topic dei tentativi a fine task, quindi quello che gira di più —
 * alzava il flag `archived`, salvava e broadcastava. Punto: niente reset
 * dell'unread, niente purge da `ui_state`. Il conto, misurato il 03/08: 427
 * messaggi non letti appesi a 170 topic archiviati (badge su conversazioni che
 * l'interfaccia non mostra più, e che nessun gesto umano può azzerare — l'unread
 * si resetta APRENDO il topic, ma il topic è archiviato), più il ghost-topic:
 * senza purge il record `ui_state` resta stale e l'id del topic archiviato
 * risuscita al reload successivo.
 *
 * COSA GARANTISCE. Dopo questa funzione, per quel topic valgono tutte e quattro:
 *   1. `archived = true`, salvato e broadcastato,
 *   2. unread at zero (the windows read it in the attention frame of step 5b),
 *   3. nessun riferimento al topic nei record `ui_state` (tombstonato),
 *   4. la sua sessione Claude non è più in una fase viva (parcheggiata a
 *      `dormant`) — vedi `parkClaudeSession`.
 * È lo stato finale che il percorso umano (`DELETE /api/topics/:id`) produceva
 * già; qui smette di essere una proprietà di QUEL percorso e diventa la
 * definizione di "archiviato".
 *
 * EVERY ARCHIVE ROAD COMES THROUGH HERE: a step added to one road and not to
 * the others is how bulk archive and discarded attempts fell behind, four times.
 * `routes/archive-roads.test.ts` archives from each road and compares.
 *
 * PERCHÉ LA PURGE È INIETTATA. `purgeTopicFromUiState` vive con le rotte, e un
 * servizio che importa da `routes/` inverte gli strati. Il chiamante la passa;
 * il servizio dichiara solo di averne bisogno.
 *
 * CONVERGENTE, non solo idempotente. Su un topic GIÀ archiviato non riscrive il
 * flag né ribroadcasta (`alreadyArchived`), ma i passi 2 e 3 li fa lo stesso.
 * La differenza non è teorica: la bonifica del 03/08 — i 170 topic ripassati
 * per spegnere 427 badge — ha funzionato proprio perché ri-archiviare qualcosa
 * di già archiviato RIPARAVA. Uscire subito la renderebbe un no-op, e l'unico
 * modo di rimediare a uno stato sporco tornerebbe a essere una query a mano.
 */
import { stopChatProcesses } from "../lib/chat-processes";
import type { Topic, UnreadData } from "../../shared/types";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { setClosed } from "../attention/store";
import { topicSubject } from "../../shared/attention";

export interface ArchiveTopicDeps {
  getTopicById: (id: string) => Topic | null;
  saveSingleTopic: (topic: Topic) => void;
  loadUnread: () => UnreadData;
  /** Upserts only the given rows (`AppContext.saveUnreadEntries`). */
  saveUnreadEntries: (entries: UnreadData) => void;
  broadcastToAll: (message: OutboundMessage) => void;
  /** `purgeTopicFromUiState` (routes/topics.ts), passata dal chiamante. */
  purgeFromUiState: (topicId: string) => { ok: true } | { ok: false; error: string };
  /**
   * Parcheggia la sessione Claude del topic (fase → `dormant`), se ne ha una
   * ancora viva. In prod è `parkTopicSession` (lib/session-parking.ts), dove
   * sta il perché: una fase «tocca a te» su un topic archiviato non ha più
   * nessuna superficie dove essere spenta, e nessun reconcile la guarda.
   * Iniettata perché il tracker vive in server.ts; assente ⇒ passo saltato.
   */
  parkClaudeSession?: (sessionKey: string) => void;
  /**
   * Drops the turn checkpoints of the closed chat from its project repository.
   * Given by the three roads of a person or a card (DELETE, bulk archive,
   * discarded attempt); the automatic retirement leaves them.
   */
  dropCheckpoints?: (projectPath: string, sessionKey: string) => void;
  /** Stop only registered command groups owned by this archived topic. */
  stopProcesses?: (topicId: string) => void;
  /** What the chat's own commands left running; defaults to `lib/chat-processes`. */
  stopChatProcesses?: (sessionKey: string) => unknown;
  /**
   * Timbra il fatto (`services/retirement.ts#recordRetirement` legata al db).
   * Iniettata per lo stesso motivo della purge: il servizio dichiara di averne
   * bisogno, non va a prendersi il database.
   *
   * Chiamata SEMPRE, anche su un topic gia' archiviato — e' il passo 5 della
   * convergenza: le 170 chat archiviate prima che il fatto esistesse non hanno
   * un timbro, e ri-archiviare deve RIPARARE. `recordRetirement` non sposta una
   * data gia' scritta, quindi il ripasso non costa niente.
   */
  recordRetirement?: (topicId: string, at: string) => void;
  /**
   * Ends the turn parked on the question this session may be sitting on
   * (`closeAskedTurn`, lib/close-asked-turn.ts). Left alone, that turn keeps
   * its process alive for ever and parks the chat for the quiescence gate. The
   * question stays on its row, answerable. Required, so that no archive path
   * can forget it (the dispatcher's one did).
   */
  cancelPendingAsk: (sessionKey: string, reason: string) => void;
  /** The chat's evidence folder goes (`announceChatArchived`). Required, so no archive path forgets it. */
  announceArchived: (topicId: string) => void;
}

export interface ArchiveTopicResult {
  /** Il topic esisteva ed è stato archiviato adesso (o lo era già). */
  ok: boolean;
  /** Nessun topic con quell'id: niente da fare, nessun errore. */
  notFound?: boolean;
  /** Era già archiviato: il flag non è stato riscritto né ribroadcastato — ma
   *  unread e ui_state sono stati riportati allo stato giusto comunque. */
  alreadyArchived?: boolean;
  /** Qualcosa era fuori posto ed è stato riparato (unread non a zero su un
   *  topic già archiviato): è il sintomo che qualche percorso ha archiviato
   *  saltando le pulizie. */
  repaired?: boolean;
  /**
   * L'archiviazione è avvenuta ma la purge di `ui_state` è fallita: il topic è
   * archiviato e il registro che l'interfaccia legge è stale, quindi quell'id
   * può ripresentarsi al reload. Chi ha una risposta HTTP da restituire deve
   * trasformarlo in un 500 — è esattamente il caso che non va perso in silenzio.
   */
  purgeError?: string;
  /** Il topic dopo la scrittura (per la risposta del chiamante). */
  topic?: Topic;
}

export function archiveTopicFully(deps: ArchiveTopicDeps, topicId: string): ArchiveTopicResult {
  const topic = deps.getTopicById(topicId);
  if (!topic) return { ok: false, notFound: true };
  deps.stopProcesses?.(topicId);
  void (deps.stopChatProcesses ?? stopChatProcesses)(topic.sessionKey);
  const alreadyArchived = topic.archived;

  const now = new Date().toISOString();

  // 1. Il flag. Solo se serve: ri-archiviare qualcosa di già archiviato non
  // deve sporcare `updatedAt` né far lampeggiare le liste dei client.
  if (!alreadyArchived) {
    topic.archived = true;
    topic.updatedAt = now;
    deps.saveSingleTopic(topic);
    deps.broadcastToAll({ type: "topic:archived", topic });
  }

  // 2. Unread a zero. Va fatto QUI e non "quando l'utente aprirà il topic":
  // archiviato, quel topic non è più apribile, quindi il badge resterebbe
  // appeso per sempre.
  //
  // Sull'archiviazione fresca si scrive sempre (anche `lastReadAt`, come faceva
  // il percorso umano). Su un topic GIÀ archiviato si scrive solo se c'è
  // davvero un badge da spegnere: è il caso bonifica, e il ripasso di 170 topic
  // non deve costare 170 scritture e 170 broadcast per niente.
  const unread = deps.loadUnread();
  const stale = (unread[topicId]?.unreadCount ?? 0) > 0;
  if (!alreadyArchived || stale) {
    // No frame of its own: step 5b's attention frame carries the zero.
    deps.saveUnreadEntries({ [topicId]: { lastReadAt: now, unreadCount: 0 } });
  }

  // 3. Via da ui_state, o l'id risuscita al prossimo reload del client.
  const purge = deps.purgeFromUiState(topicId);

  // 4. La sessione Claude a riposo. Sempre, anche su un topic GIÀ archiviato:
  // è lo stesso motivo dei passi 2 e 3 — ri-archiviare deve RIPARARE, ed è
  // l'unica leva che le sessioni già trapelate hanno per tornare a posto senza
  // una query a mano. Il parcheggio è un no-op su una fase già dormant o
  // terminale, quindi il ripasso non costa broadcast per niente.
  if (topic.sessionKey) deps.parkClaudeSession?.(topic.sessionKey);

  // 5. The turn waiting on a question ends with the topic. Same reason as step
  // 4, one layer up: a turn parked on a closed chat never finishes, and the
  // process holding it never exits. Run on an already archived topic too, so a
  // re-archive repairs a leaked one, and it is a no-op when there is none.
  if (topic.sessionKey) {
    deps.cancelPendingAsk(topic.sessionKey, "il topic e' stato archiviato"); // allow-italian: user-facing reason shown in the chat
  }

  // 5b. The attention state (notifications-redesign, T13): the subject goes
  // idle and its epoch, its last turn and its history rows are seen in the
  // same step, so a closed chat never keeps the bell or the Dock at +1. Run on
  // an already archived topic too: re-archiving repairs.
  setClosed(topicSubject(topicId), { archived: true });

  // 6. Il fatto. Ultimo perche' e' l'unico passo che non ha conseguenze: e' la
  // riga su cui il riconcilio al boot decidera' che questo topic era chiuso
  // anche se qualcuno, un giorno, riuscira' a rimettere `archived` a 0 da una
  // strada che non passa di qui.
  deps.recordRetirement?.(topicId, now);
  deps.announceArchived(topicId);
  // 7. No last turn is left to undo, so the checkpoints go with the chat.
  if (topic.projectPath) deps.dropCheckpoints?.(topic.projectPath, topic.sessionKey);

  const repaired = alreadyArchived && stale;
  if (!purge.ok) return { ok: true, alreadyArchived, repaired, purgeError: purge.error, topic };

  return { ok: true, alreadyArchived, repaired, topic };
}

export interface ReopenTopicDeps {
  getTopicById: (id: string) => Topic | null;
  saveSingleTopic: (topic: Topic) => void;
  broadcastToAll: (message: OutboundMessage) => void;
  /** Retracts the close markers the purge left in `ui_state` (`restoreTopicInUiState`, routes/topics.ts). */
  restoreInUiState: (topicId: string) => void;
  /** Drops the retirement fact (`clearRetirement` bound to the db). */
  clearRetirement: (topicId: string) => void;
}

/**
 * The other half of `archiveTopicFully`: reopening undoes every mark the
 * archive left, in one place. A reopen that only cleared the flag left the
 * retirement fact behind, and the boot reconcile closed the chat again on the
 * next restart (a resumed sub-agent was re-archived, and its grandchild's wake
 * refused). The unarchive route and a sub-agent's resume both come through here.
 */
export function reopenTopicFully(deps: ReopenTopicDeps, topicId: string): Topic | null {
  const topic = deps.getTopicById(topicId);
  if (!topic) return null;
  topic.archived = false;
  topic.updatedAt = new Date().toISOString();
  deps.saveSingleTopic(topic);
  deps.broadcastToAll({ type: "topic:archived", topic });
  // Without it the client's hydrate strip deletes the tab on every load.
  deps.restoreInUiState(topicId);
  deps.clearRetirement(topicId);
  // Reopening relights nothing of before (T18): the turn seen at the
  // archiving makes no epoch.
  setClosed(topicSubject(topicId), { archived: false });
  return topic;
}
