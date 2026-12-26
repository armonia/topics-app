/**
 * Una riadozione non può SOTTRARRE.
 *
 * Quando il server riparte e si riattacca a un turno sopravvissuto, la route
 * riusa la riga che quel turno stava scrivendo — e per riusarla la SVUOTA
 * (`reuseOrCreatePartialForReattach`), perché nel caso normale il replay
 * ri-emette tutto da capo e riempirla due volte darebbe testo doppio.
 *
 * Il caso normale però non è l'unico. `ClaudeCodeProvider.reattach` ha tre
 * uscite, e solo la prima ri-emette:
 *   • coda APERTA  → replay completo (testo + tool + domande in sospeso);
 *   • coda CHIUSA con un risultato → ri-consegna SOLO il testo finale;
 *   • niente da adottare → non ri-emette niente.
 * Nelle ultime due lo svuotamento è una perdita secca: la riga aveva un turno
 * intero di tool — magari un `ask_user_question` ancora a schermo — e dopo il
 * riattacco ha solo del testo, o niente. È così che il 4 agosto un pannello
 * domande è sparito sei volte di fila, una per ricarica del server, lasciando
 * ogni volta una copia dello stesso messaggio.
 *
 * Qui la regola, pura: si tiene quello che il riattacco ha PRODOTTO, e per ogni
 * cosa che non ha prodotto si rimette quella di prima. Se non ha prodotto
 * niente di nuovo, la riga torna esattamente com'era — riattaccarsi non è un
 * evento che merita una bolla.
 */

/** La riga com'era un attimo prima di svuotarla per il riattacco. */
export interface RowSnapshot {
  content: string;
  thinking: string | null;
  /** Colonna `tool_calls` grezza (JSON array) o null. */
  toolCallsJson: string | null;
  /** Colonna `blocks` grezza (JSON array) o null. */
  blocksJson: string | null;
}

/** Quello che il turno riadottato ha messo insieme prima di finalizzare. */
export interface ReattachProduced {
  content: string;
  thinking?: string;
  /** Quanti tool ha visto QUESTO handler (0 = replay muto o niente da adottare). */
  trackedTools: number;
  /** I blocchi accumulati da questo handler. */
  blocks: unknown[];
}

export interface ReattachMerge {
  content: string;
  thinking: string | undefined;
  /** `undefined` = non toccare la colonna (tiene quella che c'è). */
  toolCallsJson: string | undefined;
  blocks: unknown[] | undefined;
  /**
   * Il riattacco non ha aggiunto NIENTE: stesso testo di prima e nessun tool
   * nuovo. La riga va rimessa com'era e basta — nessun broadcast, nessuna
   * bolla nuova. È il caso che generava i doppioni.
   */
  nothingNew: boolean;
}

function countTools(json: string | null): number {
  if (!json) return 0;
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    // Illeggibile ma presente: c'è QUALCOSA lì dentro, e la regola è non
    // sottrarre. Contarlo come uno basta a farlo conservare.
    return 1;
  }
}

function countToolBlocks(blocks: unknown[]): number {
  return blocks.filter((b) => (b as { kind?: string } | null)?.kind === "tool").length;
}

type ToolBlock = { kind: "tool"; toolCall: { id?: string; userInputSchema?: unknown; userResponse?: unknown } };
const isToolBlock = (b: unknown): b is ToolBlock => (b as { kind?: string } | null)?.kind === "tool";

/**
 * The person's side of a question, the form it asked with and the answer it
 * got, is written by routes (`onUserInputRequired`, `/api/chat/tool-response`),
 * never by the provider: a replay rebuilds the tool without it. A tool the
 * replay re-emitted takes back what it lacks from the row as it was. Without
 * this an answer given before the restart was gone from the row as soon as the
 * replay re-emitted its tool (third review of PR #135, point 3).
 */
function withHumanSide(blocks: unknown[], snapshotBlocks: unknown[] | null): unknown[] {
  const before = new Map((snapshotBlocks ?? []).filter(isToolBlock).map((b) => [b.toolCall.id, b.toolCall]));
  let carried = false;
  const out = blocks.map((b) => {
    const was = isToolBlock(b) ? before.get(b.toolCall.id) : undefined;
    if (!isToolBlock(b) || !was) return b;
    const missing = {
      ...(was.userInputSchema && !b.toolCall.userInputSchema ? { userInputSchema: was.userInputSchema } : {}),
      ...(was.userResponse && !b.toolCall.userResponse ? { userResponse: was.userResponse } : {}),
    };
    if (Object.keys(missing).length === 0) return b;
    carried = true;
    return { ...b, toolCall: { ...b.toolCall, ...missing } };
  });
  return carried ? out : blocks;
}

/**
 * The marks a row OPENS with: a wake's `woken` header and the route's
 * `ripreso` banner on a resent turn (`cartelloRisveglio` and the resume
 * attempt, routes/chat.ts). A reattach route is neither a wake nor a resend,
 * so its replay never writes them and the row's are the only copy. The resume
 * reads both: `woken` keeps an outage cut of a wake from resending a message
 * already answered (`outageCutNotResent`), and a leading `ripreso` is what makes
 * a probe into an API still down free (`probedApiStillDown`). The sweep's own
 * `ripreso` sits after the row's verdict, never in front, so it is not one.
 */
const OPENING_MARKS = new Set(["woken", "ripreso"]);

function openingMarks(blocks: unknown[]): unknown[] {
  const end = blocks.findIndex((b) => !OPENING_MARKS.has((b as { kind?: string } | null)?.kind ?? ""));
  return end < 0 ? [...blocks] : blocks.slice(0, end);
}

/**
 * What a re-adopted turn SHOWS while its replay runs: only what has been
 * re-emitted, with the two things no replay writes (the row's opening marks
 * and the person's side of a question). The opposite of the rule for the row,
 * which may not lose anything: a view that keeps the old body gets the replay
 * appended to it.
 */
export function replayedView<T>(snapshot: RowSnapshot | null, blocks: readonly T[]): T[] {
  let before: unknown[] = [];
  try {
    const parsed = JSON.parse(snapshot?.blocksJson ?? "[]");
    if (Array.isArray(parsed)) before = parsed;
  } catch { /* unreadable row: nothing to carry over */ }
  return withHumanSide([...openingMarks(before), ...blocks], before) as T[];
}

/** Quando si sta scrivendo.
 *
 *  `final` è il verdetto del turno: quello che il riattacco ha prodotto è tutto
 *  quello che produrrà, e vince anche se è più corto.
 *
 *  `progress` è un salvataggio a metà replay (ogni 10 chunk, o dopo un evento
 *  di tool). Lì il testo prodotto è un turno A METÀ, e scriverlo sopra quello
 *  di prima è una sottrazione temporanea che diventa definitiva se proprio in
 *  quell'istante il server muore di nuovo. Quindi il testo nuovo sostituisce
 *  quello vecchio solo quando lo ha già RAGGIUNTO. */
export type MergePhase = "progress" | "final";

/**
 * Cosa scrivere sulla riga di un turno RIADOTTATO.
 *
 * Il testo prodotto vince se c'è; se il riattacco è tornato a mani vuote resta
 * quello di prima. I tool si tengono se questo handler non ne ha visti — cioè
 * se il replay era muto — perché in quel caso l'unica copia che esiste è quella
 * già in riga. Stessa logica per i blocchi, ma misurata sui tool che portano:
 * una timeline nuova che ha perso per strada le righe dei tool non è un
 * aggiornamento, è una perdita.
 */
export function mergeReattachedRow(
  snapshot: RowSnapshot,
  produced: ReattachProduced,
  phase: MergePhase = "final",
): ReattachMerge {
  const producedText = produced.content.trim();
  const previousText = snapshot.content.trim();
  const snapshotTools = countTools(snapshot.toolCallsJson);

  const keepOldTools = produced.trackedTools === 0 && snapshotTools > 0;
  const producedToolBlocks = countToolBlocks(produced.blocks);
  const snapshotBlocks = (() => {
    if (!snapshot.blocksJson) return null;
    try {
      const parsed = JSON.parse(snapshot.blocksJson);
      return Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  })();
  // A replay that brought no block at all keeps the row's too: the route
  // appends its verdict to what the merge hands back, and handed nothing it
  // wrote the verdict alone over the row.
  const keepOldBlocks = !!snapshotBlocks && snapshotBlocks.length > 0
    && (produced.blocks.length === 0 || producedToolBlocks < countToolBlocks(snapshotBlocks));

  // Il VERDETTO non è mai «vecchio»: è quello che sappiamo ADESSO su come è
  // finito il turno, e lo snapshot per definizione non ce l'ha. Tenere i
  // blocchi vecchi e basta lo butterebbe via — e con esso l'unica cosa che
  // spiega perché la riadozione è fallita, visto che a quel punto `content`
  // porta il testo rifuso e non prende più il cartello. È la regola di questo
  // modulo applicata a sé stessa: aggiungere, mai togliere.
  const verdetti = produced.blocks.filter((b) => (b as { kind?: string }).kind === "error");
  const marks = openingMarks(snapshotBlocks ?? []);
  const blocchiTenuti = keepOldBlocks && snapshotBlocks
    ? [...snapshotBlocks, ...verdetti]
    : produced.blocks.length === 0 ? undefined
    : withHumanSide(marks.length > 0 ? [...marks, ...produced.blocks] : produced.blocks, snapshotBlocks);

  // A metà replay il testo nuovo prende il posto del vecchio solo quando lo ha
  // raggiunto: prima di allora quello che c'è in riga è ancora il turno intero
  // di prima, e vale più di un replay a un terzo.
  const newTextWins = phase === "final"
    ? !!producedText
    : producedText.length >= previousText.length && !!producedText;

  return {
    content: newTextWins ? produced.content : snapshot.content,
    thinking: produced.thinking || snapshot.thinking || undefined,
    toolCallsJson: keepOldTools ? (snapshot.toolCallsJson ?? undefined) : undefined,
    blocks: blocchiTenuti,
    // Niente di nuovo: nessun tool visto e il testo è quello che c'era già
    // (compreso il caso «il riattacco non ha prodotto una riga»).
    nothingNew: produced.trackedTools === 0 && (producedText === "" || producedText === previousText),
  };
}
