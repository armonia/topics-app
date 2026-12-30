/**
 * LA STORIA DEL RUNTIME NATIVO NON PUÒ VIVERE SOLO IN RAM.
 *
 * `NativeProvider` tiene le conversazioni in una `Map` di processo e dichiara
 * `contextStrategy = "inline-system"`, che alla rotta significa: «la storia me
 * la ricordo io, non mandarmela». Per una CLI residente è vero — il figlio
 * sopravvive al riavvio del server, sta nel broker. Per il runtime nativo NON è
 * vero: la Map muore col processo, e su questa macchina il processo si riavvia a
 * ogni salvataggio in `server/`.
 *
 * Il risultato misurato il 2026-08-18 su topic:9fe7a291: l'utente chiede «fammi
 * un report di fine giornata» in una conversazione con dentro un'analisi da
 * 2.396 caratteri, e si sente rispondere «Non ho trovato messaggi nel topic "New
 * Chat"». Non era un modello che sbaglia: era un modello a cui non era stato
 * dato niente. Stessa causa del saluto generico che compariva a ogni riadozione.
 *
 * Il pezzo che mancava non è il canale — `sendChat` accetta già
 * `options.history` e la fa vincere su quella in memoria — ma la FONTE: dopo un
 * riavvio nessuno gliela passa, perché la strategia dice che non serve. Qui la
 * sessione fresca si ricostruisce dal DB, che è l'unico posto dove la
 * conversazione è sopravvissuta.
 *
 * La funzione pura sta separata dal caricatore apposta: le regole di sotto sono
 * quattro decisioni vere, e vanno provate senza un database.
 */

import { isBlankForApi } from "./blank-text";
import type { ToolCall } from "../../../shared/types";
import { toolCallResultText } from "../../../shared/lean-tool-call";
import type { AgentMessage, Block } from "./agent-loop";
import { clipToolResult, compact, RESULT_HEAD_CHARS, RESULT_TAIL_CHARS } from "./compaction";
import { redactDeep, redactSecrets } from "../../lib/secret-redaction";
import { pathFromImageCaption } from "./image-normalize";
import { imagePlaceholderText } from "./image-views";
import { personWordsOfThread, type PersonWord } from "./compaction-user-words";

/** Una riga di conversazione come sta nel DB. */
export interface PersistedTurn {
  role: string;
  content: string;
  /** 1/true = turno tagliato a metà: non è una risposta, è un moncone. */
  partial?: number | boolean | null;
  /**
   * The tool calls of that row, as the route wrote them. Without them the
   * rebuilt history was PROSE ONLY: an agent resumed after a restart no
   * longer knew which files it had read or edited, and started over.
   */
  toolCalls?: ToolCall[] | null;
  /** The row's id: what a steered row's `steeredInto` names. */
  id?: string;
  /**
   * A person's row the turn of this assistant row read mid-turn (steer,
   * CHAT-QUEUE-08). It is stored after that row, and read in that order it
   * becomes an open question after the answer: it is put back before it.
   */
  steeredInto?: string | null;
  /** The row's marks (who wrote it) and its date: what `personWordsOfThread` reads. */
  blocks?: unknown;
  timestamp?: string | null;
}

/** Steered rows back before the turn that read them; a row whose turn is not in the thread stays where it is. */
export function placeSteeredRows<T extends PersistedTurn>(thread: readonly T[]): T[] {
  const out = thread.filter((r) => !(r.steeredInto && thread.some((x) => x.id === r.steeredInto)));
  for (const row of thread) {
    if (!row.steeredInto || out.includes(row)) continue;
    const at = out.findIndex((x) => x.id === row.steeredInto);
    if (at >= 0) out.splice(at, 0, row);
  }
  return out;
}

/** In the same shape the loop keeps in memory: prose or blocks. */
export type RehydratedTurn = AgentMessage;

/**
 * What a `tool_use` gets as its result when the row recorded none: the turn
 * was cut (restart, stop) before the call finished. Flagged as an error so the
 * model does not read silence as success.
 */
const NO_RESULT_RECORDED =
  "[no result recorded: the turn was interrupted before this call finished; run it again if its outcome matters]";

/**
 * The window a session's rebuilt history is compacted against, in ESTIMATED
 * tokens (4 characters per token). It is a window, not the size the history
 * comes back at. `compact` always empties the tool results between the
 * opening request and the last `KEEP_RECENT` messages, and cuts the oldest
 * turns until the history is at `COMPACT_TO` of it (about 44k); only past
 * `COMPACT_AT_UNMEASURED` of it (82.5k) does it also clip the recent results.
 * The last `KEEP_RECENT` messages are never cut, so a heavy recent tail can
 * stay above the target (74k estimated with eight 37k-character reads in the
 * last turn).
 *
 * Rehydration runs before a model is chosen for the resumed turn (`sessionFor`
 * calls it with only a session key), so it cannot size itself to that model's
 * real window the way live compaction does.
 *
 * Why 110k and not 200k: a tool-heavy history tokenizes far denser than the
 * estimate. Measured on 24/10 on a copy of the live database: at 200k the
 * rebuilt history of topic:5a02dfd5 was 79,918 estimated tokens and 194,874
 * real ones (1.64 characters per token), and every rebuild wrote about 250k
 * tokens cold to the cache on its first round. At 110k the same history
 * rebuilds to about 107k real tokens. That is the history alone: with the
 * system prompt and the tool schemas (about 61k) a 200k-window model sits at
 * 99% of `COMPACT_AT` and can still compact after its first round; the native
 * default (Sonnet 5.5, 1M) does not. The saving is on the cold write.
 *
 * This window is for a native session only. The handoff to a CLI session
 * (`providers/handoff.ts`) rebuilds the same thread without it and sizes the
 * text to its own budget, which is larger than what this window leaves.
 *
 * IT DOES REAL WORK, measured on the four heaviest native sessions in the live
 * database: expanding every tool call in full, with no cap, reached 414k,
 * 569k, 1,586k and 1,631k tokens, 3.8 to 14.8 times this window, and past the
 * 1M hard limit on two of them. `compact` is the same function the live loop
 * already uses under load: it keeps the opening request and the recent tail
 * whole, empties old tool results and long tool inputs first, and only cuts
 * the oldest turns away if that is still not enough.
 */
export const REHYDRATE_WINDOW_TOKENS = 110_000;

export type PersistedThreadLoader = (sessionKey: string) => PersistedTurn[];

let loadThread: PersistedThreadLoader | null = null;
let loadPersonRows: PersistedThreadLoader | null = null;

/**
 * Il server inietta qui il suo `loadActiveThread`. Senza, la riparazione è un
 * no-op silenzioso: il provider è usabile anche fuori dal server (test,
 * strumenti), e in quel caso «non c'è storia» è la risposta giusta.
 */
export function configureNativeHistorySource(fn: PersistedThreadLoader | null): void {
  loadThread = fn;
}

/** The same thread without the weight (no tool calls): read at every turn for the person's words. */
export function configureNativePersonRowsSource(fn: PersistedThreadLoader | null): void {
  loadPersonRows = fn;
}

/**
 * What the person wrote in this chat, by the sender recorded on each row, or
 * `undefined` when the store cannot say (no rows): a compaction then reads it
 * off the messages it removes.
 */
export function personWordsFor(sessionKey: string): PersonWord[] | undefined {
  const load = loadPersonRows ?? loadThread;
  if (!load) return undefined;
  try {
    const rows = load(sessionKey);
    return rows.length > 0 ? personWordsOfThread(rows) : undefined;
  } catch {
    return undefined;
  }
}

/** The thread without the rows of the message about to be sent: it is not quoted as removed. */
function beforeMessage(thread: readonly PersistedTurn[], messageRows: number): PersistedTurn[] {
  const out = [...thread];
  for (let i = 0; i < Math.max(1, messageRows) && out[out.length - 1]?.role === "user"; i++) out.pop();
  return out;
}

/**
 * The thread without the cut answers at its end whose message is being sent
 * again on its own row: behind them that row would read as history too.
 */
function withoutResentCut(thread: readonly PersistedTurn[]): readonly PersistedTurn[] {
  const resent = (r: PersistedTurn) => Array.isArray(r.blocks) && r.blocks.some((b) => (b as { kind?: unknown })?.kind === "ripreso");
  const empty = (r: PersistedTurn) => !r.toolCalls?.length && (!!r.partial || isBlankForApi(r.content ?? "") || resent(r));
  let end = thread.length;
  let cut = false;
  while (end > 0 && thread[end - 1]!.role === "assistant" && empty(thread[end - 1]!)) {
    cut ||= resent(thread[end - 1]!);
    end--;
  }
  return cut ? thread.slice(0, end) : thread;
}

/**
 * Da un thread persistito alla storia con cui far ripartire una sessione.
 *
 * Quattro regole, e ognuna è un modo in cui la trascrizione di Topics NON
 * coincide con quello che l'API accetta:
 *
 * 1. **Le righe vuote e i monconi si buttano.** Una riga `partial = 1` è un
 *    turno tagliato a metà (riavvio, stop, rete caduta); una riga senza testo è
 *    un segnaposto. Rimandarle non aggiunge contesto, e un `assistant` vuoto in
 *    mezzo confonde e basta.
 * 2. **Si comincia da `user`.** L'API rifiuta una conversazione che apre con
 *    l'assistente, e in Topics può succedere: un messaggio di sistema iniettato
 *    (`POST /api/topics/:id/system-message`) è una riga assistant senza domanda
 *    davanti.
 * 3. **L'ultima riga `user` si toglie, ed è ESATTAMENTE UNA.** È il messaggio
 *    del turno che sta per partire: la rotta lo scrive in DB *prima* di chiamare
 *    il provider, e `sendChat` lo rimette lui in fondo. Senza, il modello si
 *    vede la stessa domanda due volte e la seconda sembra un'insistenza.
 *    (Exactly `messageRows` when the caller says the message spans more than
 *    one row: the route writes the owed answers it carries in front of the
 *    person's words as rows of their own, and they travel in the message too,
 *    `lib/answer-relay.ts`. Kept, they were read twice on 30/09.)
 * 4. **I ruoli si alternano.** Due `assistant` di fila sono normali qui (una
 *    risposta più una nota di sistema) e non lo sono per l'API: si fondono in
 *    una riga sola, separate da una riga vuota.
 *    (One exception, in `joinContent`: when one of the two contains the other
 *    from its very first character it is the same turn written down twice, and
 *    the longer one wins.)
 *
 * L'ORDINE FRA 3 E 4 È IL PUNTO, e l'ho sbagliato al primo giro. Fondendo prima
 * di togliere, due `user` consecutivi — che qui capitano davvero: una domanda
 * rimasta senza risposta perché il turno è morto, poi la domanda nuova —
 * diventano UNA riga, e toglierla butta via anche la domanda vecchia. Il thread
 * `[user "domanda", assistant tagliato, user "altra domanda"]` restituiva `[]`:
 * cioè, proprio nel caso in cui la storia era stata interrotta, la riparazione
 * non riparava niente. Prima si toglie una riga sola, poi si fonde.
 *
 * Una `user` può quindi restare in coda, ed è voluto: chi chiama la fonde con il
 * messaggio nuovo (vedi `sendChat`), così la domanda rimasta senza risposta
 * arriva al modello invece di sparire.
 *
 * 5. **Tool calls come back as pairs, not as prose.** An assistant row with
 *    `toolCalls` is, for the API, a SEQUENCE: `assistant [text before,
 *    tool_use...]` -> `user [tool_result...]` -> ... -> `assistant [closing
 *    text]`. The text splits on the `contentOffset`s, which say where the
 *    cursor was when each call started; calls with the same offset are the
 *    same round and stay together. The result is read with
 *    `toolCallResultText`, NEVER from `result` alone: `leanToolCall` drops it
 *    from disk when `detail` carries a copy. A call with no outcome (turn cut,
 *    permission never granted) gets a synthetic `tool_result` flagged as an
 *    error, right after its `tool_use`: the API demands the pair, and silence
 *    must not read as success.
 *
 *    A stump WITH calls is not thrown away: the cut text is, but the calls are
 *    accomplished facts (files read, commands run) and precisely what the
 *    resumed agent has to know. It is the measured case: "Tutto committato...
 *    Consegno", turn interrupted, a resume that did not know it had already
 *    delivered.
 */
export function historyFromPersistedThread(
  thread: readonly PersistedTurn[],
  messageRows = 1,
  windowTokens: number | null = REHYDRATE_WINDOW_TOKENS,
): RehydratedTurn[] {
  // Rule 1 (+5): stumps and placeholders out; tool calls expand into pairs.
  const rows: RehydratedTurn[] = [];
  for (const row of placeSteeredRows(withoutResentCut(thread))) {
    const partial = row.partial === 1 || row.partial === true;
    const content = typeof row.content === "string" ? row.content : "";
    const calls = row.role === "assistant" && Array.isArray(row.toolCalls) ? row.toolCalls : [];
    if (calls.length > 0) {
      rows.push(...expandToolCalls(content, calls, partial));
      continue;
    }
    if (partial) continue;
    if (isBlankForApi(content)) continue;
    rows.push({ role: row.role === "assistant" ? "assistant" : "user", content });
  }
  // Regola 2: via tutto ciò che precede il primo `user`.
  const firstUser = rows.findIndex((m) => m.role === "user");
  if (firstUser < 0) return [];
  const fromUser = rows.slice(firstUser);
  // Rule 3: ONE row only, and only if it is the user's AND prose. A tail of
  // `tool_result` is not the question of the turn about to start: it is the
  // answer to the `tool_use` before it, and popping it would orphan them.
  for (let i = 0; i < Math.max(1, messageRows); i++) {
    const last = fromUser[fromUser.length - 1];
    if (!last || last.role !== "user" || typeof last.content !== "string") break;
    fromUser.pop();
  }
  // Regola 4: alternanza, fondendo i vicini di pari ruolo.
  const merged: RehydratedTurn[] = [];
  for (const m of fromUser) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) prev.content = joinContent(prev.content, m.content);
    else merged.push({ ...m });
  }
  // Rule 6: the rebuilt history is compacted against `windowTokens`. Every
  // rule above can only grow the payload (rule 5 turns a compact tool_calls
  // array back into full tool_use/tool_result pairs), and nothing upstream of
  // this point ever looked at the total. See REHYDRATE_WINDOW_TOKENS for the
  // measurement that makes this cap necessary. `null`: the caller sizes the
  // history itself (the CLI handoff).
  if (windowTokens === null) return merged;
  return compact(merged, { windowTokens, personWords: personWordsOfThread(beforeMessage(thread, messageRows)) }).messages;
}

/**
 * Two neighbours of the same role become one message. Prose joins prose with
 * a blank line, as before; anything with blocks becomes blocks, so a
 * `tool_result` message followed by a plain user line keeps the results FIRST,
 * which is where the API wants them inside a user message.
 *
 * WITH ONE EXCEPTION, AND IT IS NOT A TIDINESS ONE: when one of the two
 * CONTAINS the other from its first character, they are not two things said,
 * they are the same thing written down twice.
 *
 * That shape is left behind by a turn whose row is closed from outside — the
 * stale-stream sweeper, an external finalization — while the turn itself is
 * still alive in memory. The row stops being `partial`, so nobody can reuse it,
 * and the turn's next write opens a NEW row and replays itself into it from the
 * beginning. What lands in the database is a short row and, right after it, a
 * longer one that starts with those same characters. Measured on the live
 * database: 65 such pairs across 54 conversations.
 *
 * Joining them sends the API an assistant message that says its own opening
 * twice, and that is not merely wasteful. On 2026-09-08, topic:06519a5d, the
 * fused pair (887 characters repeated inside 2564) came back as HTTP 200 with
 * `stop_reason: "refusal"`, category `reasoning_extraction`, zero output
 * tokens: the request was read as an attempt to duplicate model output. From
 * that moment the conversation was unusable — the same history goes up on every
 * retry, so every retry bought the identical refusal. Isolated by bisection
 * against the real API: either row alone answers normally, the two fused do not.
 *
 * So the longer one wins. It is not a truncation: it already contains, letter
 * for letter, everything the shorter one said.
 */
function joinContent(a: string | Block[], b: string | Block[]): string | Block[] {
  if (typeof a === "string" && typeof b === "string") {
    if (a && b.startsWith(a)) return b;
    if (b && a.startsWith(b)) return a;
    return `${a}\n\n${b}`;
  }
  return [...toBlocks(a), ...toBlocks(b)];
}

function toBlocks(c: string | Block[]): Block[] {
  if (typeof c !== "string") return c;
  return isBlankForApi(c) ? [] : [{ type: "text", text: c }];
}

/** The persisted row of a turn with tool calls, back in the API's own shape. */
function expandToolCalls(content: string, calls: readonly ToolCall[], partial: boolean): RehydratedTurn[] {
  // Calls that started at the same cursor are one round: their `tool_use`
  // share an assistant message and their results share the user message
  // after it. A call with no offset joins the round before it.
  const rounds: Array<{ offset: number | null; calls: ToolCall[] }> = [];
  for (const tc of calls) {
    const offset = typeof tc.contentOffset === "number" ? tc.contentOffset : null;
    const current = rounds[rounds.length - 1];
    if (current && (offset === null || current.offset === offset)) current.calls.push(tc);
    else rounds.push({ offset, calls: [tc] });
  }
  const out: RehydratedTurn[] = [];
  let cursor = 0;
  for (const round of rounds) {
    const at = round.offset === null ? cursor : Math.min(Math.max(round.offset, cursor), content.length);
    const before = content.slice(cursor, at);
    cursor = at;
    const uses: Block[] = round.calls.map((tc) => ({
      type: "tool_use", id: apiToolId(tc.id), name: apiToolName(tc.name), input: redactDeep(tc.args ?? {}),
    }));
    out.push({ role: "assistant", content: [...toBlocks(before), ...uses] });
    out.push({ role: "user", content: round.calls.map(resultBlock) });
  }
  // The closing sentence: dropped on a cut turn, it is a stump, not an answer.
  const trailing = content.slice(cursor);
  if (!partial && !isBlankForApi(trailing)) out.push({ role: "assistant", content: trailing });
  return out;
}

/**
 * `read_file`'s own caption for an image result: `"<path> (WxH, image
 * attached)"`. The rehydrated row never carries the bytes (`toolCallResultText`
 * pulls back TEXT only, no image is persisted per call), so replaying this
 * caption verbatim tells the model an image sits right there in the tool
 * result when there is none — a lie about the model's own eyes, not a stale
 * fact. It matters because a resumed agent reasoning from "I can see this
 * screenshot" over a placeholder gets everything past that sentence wrong.
 */
function rewriteStaleImageCaption(text: string): string {
  const path = pathFromImageCaption(text);
  return path ? imagePlaceholderText(path, text, true) : text;
}

/**
 * A stored call's name and id as the API accepts them.
 *
 * The thread keeps what every engine recorded, and not every engine records an
 * API name: an ACP turn stores the row's TITLE (`"product-hunter": Find best
 * prices…`, `Searching the web for: …`). Sent back as `tool_use.name` it is a
 * 400 on the whole request, and since the history is rebuilt the same way on
 * every turn, the chat was dead for good, `/compact` included (11/10,
 * topic:11111111: «messages.331.content.0.tool_use.name: String should have at
 * most 200 characters»). The name only labels a past call here, so a slug of
 * it loses nothing the model needs; the id is mapped the same way on both the
 * call and its result, so the pair still matches.
 */
const API_TOOL_NAME = /^[a-zA-Z0-9_-]{1,128}$/;
export function apiToolName(name: string | undefined): string {
  if (name && API_TOOL_NAME.test(name)) return name;
  const slug = (name ?? "").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  return slug || "tool";
}
export function apiToolId(id: string): string {
  return /^[a-zA-Z0-9_-]+$/.test(id) ? id : id.replace(/[^a-zA-Z0-9_-]/g, "_") || "tool_call";
}

function resultBlock(tc: ToolCall): Block {
  const text = toolCallResultText(tc);
  const error = typeof tc.error === "string" && tc.error.length > 0 ? tc.error : undefined;
  if (text === undefined && error === undefined) {
    return { type: "tool_result", tool_use_id: apiToolId(tc.id), content: NO_RESULT_RECORDED, is_error: true };
  }
  const isError = tc.status === "error" || text === undefined;
  const body = redactSecrets(text !== undefined ? rewriteStaleImageCaption(text) : error!);
  return {
    type: "tool_result",
    tool_use_id: apiToolId(tc.id),
    // Capped like a live result: a 400k read stored on disk would rebuild the
    // very oversized tail the compaction has to defend against.
    content: clipToolResult(body, RESULT_HEAD_CHARS, RESULT_TAIL_CHARS),
    ...(isError ? { is_error: true } : {}),
  };
}

/**
 * La storia con cui ripartire per questa sessione, o vuota se non c'è modo di
 * saperlo. Non lancia mai: una riparazione che fallisce deve costare un turno
 * senza memoria, non un turno che non parte.
 */
export function rehydrateHistory(
  sessionKey: string,
  messageRows = 1,
  windowTokens: number | null = REHYDRATE_WINDOW_TOKENS,
): RehydratedTurn[] {
  if (!loadThread) return [];
  try {
    return historyFromPersistedThread(loadThread(sessionKey), messageRows, windowTokens);
  } catch {
    return [];
  }
}
