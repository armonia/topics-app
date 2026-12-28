import { MACHINE_ROW_SQL } from "../../shared/prompt-number";
import { readableAnswers } from "../../shared/open-questions";
import { readableErrorText } from "../../shared/error-text";
import { receivedSessionMessage, withoutFormulas } from "../../shared/session-message";
import type { ContentBlock, MessageParty } from "../../shared/types";

/** Quanti caratteri grezzi leggere per ricavarne {@link PREVIEW_MAX_CHARS} puliti.
 *  Largo abbastanza da sopravvivere a un blocco di codice in testa al messaggio,
 *  stretto abbastanza da non far viaggiare il `content` intero: il messaggio più
 *  lungo in archivio è di 158.122 caratteri, e ne servono 120. GEMELLA di
 *  `TOPIC_PREVIEW_SOURCE_MAX` in `client/src/state/topicPreviews.ts`, dove taglia
 *  il testo che arriva dal WS prima della stessa potatura. */
const PREVIEW_SOURCE_CHARS = 600;
/** Quante righe indietro guardare quando la prima si pota a NIENTE (un turno di
 *  solo codice: in SQL ha `content`, dopo {@link topicPreviewText} non ha più
 *  prosa). Sull'archivio di oggi il ripiego non scatta mai — 0 topic su 456 —
 *  quindi il costo è zero query in più; serve perché la promessa «si prende la
 *  precedente che parla» sia vera anche quando il caso si presenta. */
const PREVIEW_FALLBACK_DEPTH = 6;
/** Per quanto vale una fotografia di boot già scattata. Pochi secondi: basta a
 *  coprire la raffica di N finestre che si idratano insieme dopo un reload, ed è
 *  il tetto alla staleness nel solo caso che il validatore della cache non vede
 *  (una modifica in place dell'ultimo messaggio). Vedi `previewCache`. */
const PREVIEW_CACHE_TTL_MS = 5_000;
/** Lunghezza dell'anteprima. GEMELLA di `TOPIC_PREVIEW_MAX` in
 *  `client/src/state/topicPreviews.ts`: le due pulizie devono restare in passo,
 *  perché il client ripassa sul testo che arriva di qui (l'operazione è
 *  idempotente, quindi su un testo già pulito non fa niente). */
const PREVIEW_MAX_CHARS = 120;
/** Il prefisso delle buste di contesto della chat — vedi `CHAT_CONTEXT_PREFIX`
 *  in `server/context/assemble.ts`. Qui serve come pattern SQL, quindi
 *  niente apici né `%` dentro: entra in un `LIKE` per concatenazione. */
const CONTEXT_ENVELOPE_PREFIX = "[Chat messages since your last reply";
/** A row the MACHINE wrote (goal continuation, goal stop, board envelope) is not
 *  "the last thing said", and in the sidebar it spoke over the person in English
 *  («Objective still open: ...», topic:33966f4e, 23/09). */
const NOT_MACHINE_ROW_SQL = `NOT ${MACHINE_ROW_SQL}`;

/**
 * Il testo di un messaggio ridotto a UNA riga da mostrare sotto il nome di una
 * chat in sidebar.
 *
 * Non è un troncamento: è una potatura. Sotto al nome c'è una riga da 11px, e
 * quasi tutto ciò che rende un messaggio leggibile in chat lì diventa rumore —
 * un blocco di codice occupa l'intera anteprima senza dire niente, un `#` a
 * inizio riga si legge come un carattere a caso, un a-capo diventa uno spazio
 * doppio. Si tiene solo la prosa.
 *
 * IDEMPOTENTE di proposito: il client applica la stessa pulizia al testo che
 * arriva dal WS, e quel testo può già essere passato di qui.
 *
 * Esportata per `topics-preview.test.ts`, che la esercita sugli STESSI casi del
 * test di `cleanPreviewText` lato client: sono due copie a mano, oggi identiche,
 * e finché solo una aveva un test potevano divergere in silenzio.
 */
export function topicPreviewText(raw: string): string {
  // Old rows hold the provider's raw JSON body: the row shows its sentence.
  // The answer to an open question reads «question → answer», as in the chat.
  let s = readableErrorText(readableAnswers(raw));
  // I blocchi di codice non stanno in una riga da 11px, e di solito SONO il
  // messaggio: via il blocco intero, resta la frase che lo introduceva. Anche la
  // recinzione APERTA — è così che arriva un turno tagliato a 600 caratteri.
  s = s.replace(/```[\s\S]*?```/g, " ");
  s = s.replace(/```[\s\S]*$/, " ");
  // Impalcatura iniettata: non l'ha scritta né l'umano né il modello.
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ");
  // Immagini via, link ridotti alla loro etichetta: l'URL non si legge comunque.
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Segni di struttura a inizio riga (titoli, citazioni, elenchi): quando le
  // righe vengono compresse in una sola non delimitano più niente.
  // `(?:…)+`, non `(?:…)`: i marcatori si IMPILANO — «> > citato», «## # x»,
  // «1. 2. x» — e togliendone uno solo per passata questa potatura smetteva di
  // essere IDEMPOTENTE, che è la proprietà su cui si regge il patto con la
  // gemella lato client (`cleanPreviewText`). Il testo che arriva dal WS fa UNA
  // passata, quello dell'idratazione ne fa DUE: la stessa chat mostrava due
  // testi diversi prima e dopo un ricarico. Consumandoli tutti in una volta, la
  // seconda passata non trova più niente da togliere.
  s = s.replace(/^[ \t]{0,3}(?:(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+)+/gm, "");
  // Righe orizzontali: una riga fatta di soli `---` è un separatore, e compressa
  // in una riga sola diventa il primo "carattere a caso" che si legge.
  s = s.replace(/^[ \t]{0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, " ");
  // Enfasi. `__` e `_` NON si toccano: qui dentro passano `session_key` e
  // `mcp__topics__browser_navigate`, e toglierli storpierebbe le parole. Il
  // corsivo si toglie solo a coppia CHIUSA sulla stessa riga e con l'interno
  // attaccato agli asterischi, così una moltiplicazione («2 * 3 * 4») resta com'è.
  s = s.replace(/\*\*|~~/g, "");
  s = s.replace(/\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*/g, "$1");
  s = s.replace(/`/g, "");
  // UNA riga: gli a-capo diventano spazi e gli spazi si comprimono.
  s = s.replace(/\s+/g, " ").trim();
  if (s.length <= PREVIEW_MAX_CHARS) return s;
  return s.slice(0, PREVIEW_MAX_CHARS - 1).trimEnd() + "…";
}

/** Topics read per synchronous slice of the previews build. */
const PREVIEW_SLICE_TOPICS = 25;

type PreviewSender = Pick<MessageParty, "kind" | "name">;
type TopicPreviewsBody = Record<string, { text: string; role: "user" | "assistant"; at: number; from?: PreviewSender }>;

/** The marks of a `user` row, the only ones that can name another session. Never compressed (`encodeCol`). */
const MARKS_SQL = (row: string) => `CASE WHEN ${row}role = 'user' AND typeof(${row}blocks) = 'text' THEN ${row}blocks END AS marks`;

/** The other session that wrote the row, or null for a person's. */
function senderOf(marks: string | null): PreviewSender | null {
  if (!marks) return null;
  const from = receivedSessionMessage(JSON.parse(marks) as ContentBlock[])?.from;
  return from ? { kind: from.kind, name: from.name } : null;
}
type PreviewCacheEntry = { until: number; stamp: string; body: TopicPreviewsBody };

/** The boot photograph of every chat's last message, with its own cache. */
export function createTopicPreviews(db: import("bun:sqlite").Database): { topicPreviewsPayload: (archived: boolean) => Promise<TopicPreviewsBody> } {
  /**
   * L'ultimo messaggio di OGNI chat, pronto per la riga di sidebar.
   *
   * PERCHÉ UNA SOTTOQUERY CORRELATA E NON UNA FINESTRA. La forma precedente
   * (`ROW_NUMBER() OVER (PARTITION BY session_key ORDER BY sort_order DESC)` su
   * tutta `messages`) faceva quello che il piano diceva: «SCAN messages USING
   * INDEX idx_messages_session» + «USE TEMP B-TREE FOR LAST TERM OF ORDER BY».
   * Cioè leggeva TUTTI i messaggi — content compreso, vedi sotto — e li
   * riordinava in un B-tree temporaneo, per tenerne uno per chat. Misurato
   * sull'archivio vero (13.348 messaggi, 514 topic, 7,66 MB di `content`):
   * 321-620 ms a cache fredda, 39-40 ms a caldo. Ed è una `.all()` SINCRONA:
   * quei millisecondi sono event loop FERMO, a ogni boot di ogni finestra.
   *
   * Questa forma chiede invece a ogni topic la SUA riga, e la trova con una
   * ricerca su `idx_messages_session_order (session_key, sort_order)` che si
   * ferma alla prima che passa i filtri: «SEARCH p USING INDEX
   * idx_messages_session_order (session_key=?)», nessun B-tree temporaneo.
   * 7,7-12 ms, e indifferente allo stato della cache — tocca così poche pagine
   * che scaldarle non cambia niente. Stesso risultato, riga per riga: 456
   * anteprime identiche.
   *
   * QUALI RIGHE NON CONTANO:
   *  · `content` vuoto — un turno di soli tool (il testo sta in `blocks` /
   *    `tool_calls`). Non si mostra il vuoto e non si prova a riassumere gli
   *    strumenti: «ha eseguito 4 comandi» non è un'anteprima, la frase che li
   *    introduceva sì. Si scarta la riga e si prende la precedente che parla.
   *  · `partial` — un turno in volo ha testo mozzo, e mentre vola la riga mostra
   *    comunque lo stato live (SessionActivity), non l'anteprima.
   *  · le buste di contesto della chat, che sono impalcatura, non messaggi.
   *
   * COSA FA DAVVERO IL `substr`. Non risparmia la LETTURA del `content`: i due
   * filtri di testo qui accanto (`trim(content) <> ''`, il `NOT LIKE` sulla
   * busta) obbligano SQLite a materializzare per intero il valore di ogni riga
   * che il filtro tocca — anche il messaggio da 158.122 caratteri. Il `substr`
   * accorcia solo ciò che ESCE: senza, {@link topicPreviewText} girerebbe ~10
   * regex su quei 158 KB per scriverne 120 caratteri. Il risparmio sulla lettura
   * lo compra la forma della query, non il `substr`: le righe toccate dai filtri
   * passano da tutte e 13.348 a una manciata per topic.
   */
  function topicPreviewsQuery(archived: boolean, afterRowid: number, limit: number): { rowid: number; topicId: string; sessionKey: string; role: string; text: string; at: string; marks: string | null }[] {
    return db.prepare(`
      SELECT t.rowid AS rowid, t.id AS topicId, t.session_key AS sessionKey,
             m.role AS role, substr(m.content, 1, ${PREVIEW_SOURCE_CHARS}) AS text, m.timestamp AS at, ${MARKS_SQL("m.")}
      FROM topics t
      JOIN messages m ON m.rowid = (
        SELECT p.rowid FROM messages p
        WHERE p.session_key = t.session_key
          AND COALESCE(p.partial, 0) = 0
          AND trim(p.content) <> ''
          AND p.content NOT LIKE '${CONTEXT_ENVELOPE_PREFIX}%'
          AND ${NOT_MACHINE_ROW_SQL.replaceAll("blocks", "p.blocks")}
        ORDER BY p.sort_order DESC
        LIMIT 1
      )
      WHERE t.archived = ? AND t.rowid > ?
      ORDER BY t.rowid
      LIMIT ?
    `).all(archived ? 1 : 0, afterRowid, limit) as { rowid: number; topicId: string; sessionKey: string; role: string; text: string; at: string; marks: string | null }[];
  }

  /** Le righe SUCCESSIVE alla prima, per il ripiego di {@link topicPreviewsPayload}.
   *  Stessi filtri, stesso indice: cambia solo il `LIMIT`. */
  function topicPreviewCandidates(sessionKey: string): { role: string; text: string; at: string; marks: string | null }[] {
    return db.prepare(`
      SELECT role, substr(content, 1, ${PREVIEW_SOURCE_CHARS}) AS text, timestamp AS at, ${MARKS_SQL("")}
      FROM messages
      WHERE session_key = ?
        AND COALESCE(partial, 0) = 0
        AND trim(content) <> ''
        AND content NOT LIKE '${CONTEXT_ENVELOPE_PREFIX}%'
        AND ${NOT_MACHINE_ROW_SQL}
      ORDER BY sort_order DESC
      LIMIT ${PREVIEW_FALLBACK_DEPTH}
    `).all(sessionKey) as { role: string; text: string; at: string; marks: string | null }[];
  }

  /**
   * La cache dell'endpoint. Non serve a rendere veloce UNA risposta — quello lo
   * fa già la query — ma a non ripagarla N volte: `/api/topics/previews` è una
   * fotografia di BOOT, e ogni finestra aperta la chiede all'avvio e a ogni
   * ricarico, tutte insieme dopo un reload del server.
   *
   * THE VALIDATOR is `total_changes()` + `PRAGMA data_version`. The former
   * counts every row this connection inserted, updated or deleted; the latter
   * moves when ANOTHER connection commits. Together they change on every write,
   * in-place edits included. The old `max(rowid) + count(*)` did not: `messages`
   * has no AUTOINCREMENT, so deleting a chat and filling another within the TTL
   * reused the same rowids, both numbers came back equal and the new chat never
   * got its preview (card 1bafe9da). The TTL stays as a cap on staleness.
   *
   * ONE SLOT PER VARIANT. The live previews and the archived ones are two
   * different bodies from the same validator, so they get one entry each: a
   * single slot would make the archived section, asked for once in a while,
   * evict the boot photograph that every window asks for.
   */
  const previewCache = new Map<string, PreviewCacheEntry>();

  function writeStamp(): string {
    const own = db.prepare("SELECT total_changes() AS c").get() as { c: number };
    const other = db.prepare("PRAGMA data_version").get() as { data_version: number };
    return `${own.c}:${other.data_version}`;
  }

  // One build at a time per variant: windows asking together after a reload share it.
  const inflight = new Map<string, Promise<TopicPreviewsBody>>();

  async function topicPreviewsPayload(archived: boolean): Promise<TopicPreviewsBody> {
    const slot = archived ? "archived" : "live";
    const stamp = writeStamp();
    const cached = previewCache.get(slot);
    if (cached && cached.until > Date.now() && cached.stamp === stamp) {
      return cached.body;
    }
    const running = inflight.get(slot);
    if (running) return running;
    const build = buildPreviews(archived, slot, stamp).finally(() => inflight.delete(slot));
    inflight.set(slot, build);
    return build;
  }

  /**
   * Built in slices of topics with the loop handed back between them. The
   * archived variant answers for ~1,500 topics in one synchronous `.all()` and
   * held the loop for seconds on a loaded machine (card 85900bf0); a slice is a
   * few milliseconds and every other request is served in between. The stamp is
   * read BEFORE the first slice, so a write that lands mid-build leaves the
   * cached body stale for the validator and the next call rebuilds it.
   */
  async function buildPreviews(archived: boolean, slot: string, stamp: string): Promise<TopicPreviewsBody> {
    const previews: TopicPreviewsBody = {};
    let after = 0;
    for (;;) {
      const rows = topicPreviewsQuery(archived, after, PREVIEW_SLICE_TOPICS);
      for (const r of rows) {
        after = r.rowid;
        let from = senderOf(r.marks);
        let text = topicPreviewText(from ? withoutFormulas(r.text) : r.text);
        let role = r.role;
        let at = r.at;
        // The row picked has `content` in SQL but may have no prose left after
        // the pruning (it was all a code block): show the previous one that speaks.
        if (!text) {
          for (const c of topicPreviewCandidates(r.sessionKey)) {
            const sender = senderOf(c.marks);
            const t = topicPreviewText(sender ? withoutFormulas(c.text) : c.text);
            if (!t) continue;
            text = t; role = c.role; at = c.at; from = sender;
            break;
          }
        }
        // No prose in {@link PREVIEW_FALLBACK_DEPTH} rows back: a mute row beats a noisy one.
        if (!text) continue;
        previews[r.topicId] = {
          text,
          role: role === "user" ? "user" : "assistant",
          at: Date.parse(at) || 0,
          ...(from ? { from } : {}),
        };
      }
      if (rows.length < PREVIEW_SLICE_TOPICS) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    previewCache.set(slot, { until: Date.now() + PREVIEW_CACHE_TTL_MS, stamp, body: previews });
    return previews;
  }

  return { topicPreviewsPayload };
}
