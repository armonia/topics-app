/**
 * IL BOOT RIPRENDE I TURNI CHE HA UCCISO LUI — non chiede all'utente di farlo.
 *
 * ── Perché esiste ───────────────────────────────────────────────────────────
 * «Al più ci dovrebbe essere Riprendi, ma dovrebbe riprendere da solo» (20/08).
 *
 * Un turno di `claude-code` sopravvive già: gira in un processo figlio che il
 * SIGTERM non tocca, e `reattachSurvivingChatTurns` lo riadotta al boot. Un
 * turno del runtime nativo `topics` no: vive DENTRO il server, e quando il
 * processo muore non resta niente da riadottare. Stessa app, stesso gesto
 * dell'utente, due destini opposti — e quello brutto non lo diceva nemmeno.
 *
 * ── Cosa fa ─────────────────────────────────────────────────────────────────
 * Trova le chat il cui ULTIMO turno è morto interrotto senza che nessuno lo
 * riprendesse, e rimanda l'ultimo messaggio dell'utente per conto suo — che è
 * esattamente ciò che farebbe il bottone «Riprova», ma senza aspettare che
 * qualcuno se ne accorga.
 *
 * ── I freni, che sono la parte importante ───────────────────────────────────
 * Una ripresa automatica sbagliata costa un turno vero, a pagamento, e in un
 * ciclo li costa tutti. Quindi:
 *
 *   · only a turn carrying the verdict of an interruption of OURS (the
 *     `error` block written by `avvisoPerTurno`/`bonificaTurniMuti`) is
 *     resumed. For an answer row a Stop is kept out by construction, since
 *     `cancelledNotice` writes no block for it. A person's message nobody
 *     answered carries no block at all, so there the Stop is read from the
 *     turn-end registry (`readTurnEnd`) and, since the registry dies with
 *     every reload, from `activity_log`: a Stop recorded at or after the
 *     message means they stopped it (topic c5d57a41, 24/09);
 *   · and only if nothing was produced after the LAST such verdict: a late
 *     answer of a closed turn is saved on its own row, under the verdict, and
 *     a row that carries one was answered whatever the verdict above it says.
 *     Resending it runs the message a second time (the 3019832f shape);
 *   · never while a provider still holds a send for the chat
 *     (`sessionHasPendingSend`): a send queued behind a stuck turn is live
 *     even with no stream and no process (topic 3019832f, 24/09);
 *   · never under a hold on the chat's own provider (a spent plan window, an
 *     API not answering);
 *   · a cut by an outage (the API down, the ai-bridge daemon dead) only on the
 *     direct answer to the person's message (`outageCutNotResent`);
 *   · at most MAX_RESUME_ATTEMPTS times per MESSAGE (a resend that met the
 *     API still down spends none), counted per message in the DB
 *     (`resend_counts`, lib/resend-count.ts) and not read off the thread; in
 *     the DB and not in memory, or two restarts in a row would resume the
 *     same turn twice. Once the cap is hit it is WRITTEN in the chat, with
 *     the retry button;
 *   · solo l'ULTIMO turno della chat: più indietro non è «interrotto», è
 *     storia, e l'utente ci ha già parlato sopra;
 *   · solo se l'ultimo messaggio è dell'assistente. Se dopo c'è già scritto
 *     l'utente, ha ripreso lui e a modo suo;
 *   · una finestra stretta (30 minuti): riprendere un turno di ieri vorrebbe
 *     dire far comparire una risposta a una domanda che chi legge non ha più
 *     in mente.
 */
import { NOT_STEERED_ROW } from "./steered-row";
import { automation, holdUntilResumed, projectIdOfTopic, turnGate } from "../services/turn-gate";
import { turnSlots } from "../services/turn-slots";
import type { ContentBlock } from "../types";
import { cancelled } from "../providers/stop-reason";
import { readTurnEnd, type RecordedTurnEnd } from "../providers/turn-end-registry";
import {
  eCartelloDiInterruzione, isOutage, isOutsideCause, isRestartNotice, isResumableCause, outageCutNotResent,
  STOP_PRESSED_LOG_TITLE, USER_ABORT_LOG_TITLE,
} from "./cancelled-notice";
import { unansweredNotice, capNotice, capLastCut,
} from "./resume-notices";

/** Quanto indietro si va a riprendere. Oltre, è storia. */
// 24 hours, not 30 minutes (2026-09-04, asked out loud: every interrupted
// topic must resume). A turn cut last night is still the last thing that
// happened in that chat, and whoever opens it wants the answer, not a banner.
export const FINESTRA_RIPRESA_MS = 24 * 60 * 60 * 1000;

/**
 * How many resends the same MESSAGE gets, across different boots, before the
 * boot stops and says so in the chat.
 *
 * Counted on the CHAIN, not on the row. It used to be a per-row count of
 * `ripreso` blocks, and the row is the wrong unit: a resumed turn that gets
 * cut by the NEXT restart is a new row (the resend's answer), and the notice
 * the boot writes to explain it is a newer row still. Every link started from
 * zero, and the cap was never reached. Read on the live DB, topic:6b9605e5,
 * 2026-09-02 08:46 to 09:27: the same message resent FIVE times, each answer
 * redoing every tool round from scratch, five banners in the chat, and every
 * resumed turn holding the next restart. A watcher restarting the server every
 * thirty seconds turns that into a loop that buys the same turn until the
 * thirty-minute window closes.
 *
 * And counted per MESSAGE, not read off the thread: the chain walk that
 * replaced the per-row count stopped at the first row with no trace, and a
 * sub-agent's report or a background notice under a resent answer is one. The
 * count is a number in the DB (`resend_counts`, card 069f823e).
 *
 * Two: the resume itself, plus one automatic retry for the resend that got cut
 * (the topic:0299ac2d case, which a yes/no switch used to lose). A third cut
 * on the same message says the problem is not the moment, and from there the
 * user gets the ⚠️ notice with "Riprova" and decides.
 */
// Four, not two: three planned restarts in forty minutes hit the old cap and
// left the retry banner on chats nobody had touched. The cap still exists for
// the message that crashes its turn every time.
export const MAX_RESUME_ATTEMPTS = 4;

/**
 * How many resends into an API still down a message gets without spending an
 * attempt (`probedApiStillDown`). Each resend is a row of its own, so the
 * 24-hour window moves with the chain: without a ceiling, a failure that reads
 * as an outage on one chat only, or a reload that forgets the last answer,
 * resent the message about once an hour for good, each probe reopening the
 * hold that stops every other chat and the board. Eight covers about six
 * hours of holds doubling from ten minutes to an hour; the 25/09 blackout
 * lasted eighty minutes.
 */
export const MAX_FREE_PROBES = 8;

/**
 * THE QUESTION NOBODY ANSWERED. A chat whose LAST row is the person's message,
 * with no answer row after it, used to be read as "they resumed by hand" and
 * skipped. But that is also what a turn looks like when the server died BEFORE
 * the answer row was born, or when the boot swept an empty answer away: the
 * person wrote, nothing came, and nothing ever would. Measured 2026-09-04 on
 * topic:6b9605e5, a message sent at 09:58 under a restart and unanswered for
 * five hours while every sweep read it as "already resumed". A live turn writes
 * its answer row within seconds, so a person's row older than this grace, with
 * no stream on the chat, is an interruption of ours that never got its notice.
 */
export const USER_TAIL_GRACE_MS = 2 * 60_000;
// The words the sweep writes in a chat: lib/resume-notices.ts.
export { unansweredNotice };
function resumeCapNotice(opts: { restarted: boolean; cause?: unknown }): string {
  return capNotice(MAX_RESUME_ATTEMPTS, capLastCut(opts));
}

/** An interruption verdict of ours: recognised by its text or by its cause. */
function isInterruptionVerdict(b: ContentBlock | null | undefined): boolean {
  if (b?.kind !== "error") return false;
  const text = (b as { text?: unknown }).text;
  return eCartelloDiInterruzione(typeof text === "string" ? text : "")
    || isResumableCause((b as { cause?: unknown }).cause);
}

/** Where the last interruption verdict sits among a row's blocks, or -1. */
function lastInterruptionIndex(blocks: ContentBlock[] | null): number {
  if (!Array.isArray(blocks)) return -1;
  for (let i = blocks.length - 1; i >= 0; i--) if (isInterruptionVerdict(blocks[i])) return i;
  return -1;
}

/** The row's last cut is an outage's: the one verdict that reads `answersMessage`. */
function lastCutIsOutage(blocks: ContentBlock[] | null): boolean {
  const cut = lastInterruptionIndex(blocks);
  return cut >= 0 && isOutage((blocks![cut] as { cause?: unknown }).cause);
}

/** The row's last cut is an outage's and nothing was produced after it: the
 *  turn it cut was never answered. */
export function outageCutUnanswered(blocks: ContentBlock[] | null): boolean {
  return lastCutIsOutage(blocks) && !blocks!.slice(lastInterruptionIndex(blocks) + 1).some(isProducedContent);
}

/** Something a turn produced: prose with words in it, or a tool call. The
 *  resend trace (`ripreso`) and an empty text block are not an answer. */
function isProducedContent(b: ContentBlock | null | undefined): boolean {
  if (b?.kind === "tool") return true;
  const text = (b as { text?: unknown } | null | undefined)?.text;
  return b?.kind === "text" && typeof text === "string" && text.trim() !== "";
}

export interface RigaDaValutare {
  sessionKey: string;
  /** L'ultimo messaggio della chat: ruolo, blocchi, quando. */
  ruolo: string;
  blocks: ContentBlock[] | null;
  timestampMs: number;
  /**
   * Resends the message has already spent since it was last answered. The
   * caller reads the count (`resendChainOf`, lib/resend-count.ts); the rule
   * stays pure.
   */
  attempts: number;
  /** A turn is live on this chat right now (`ctx.isStreaming`). */
  streaming?: boolean;
  /** A provider still holds a send for this chat, in flight or queued
   *  (`sessionHasPendingSend`), which a live stream alone does not show. */
  providerBusy?: boolean;
  /** The last turn end recorded for this session and when (`readTurnEnd`);
   *  empty after a restart. */
  lastTurnEnd?: RecordedTurnEnd | null;
  /** The chat belongs to a board card: the dispatcher resumes those itself. */
  boundToCard?: boolean;
  /** ...and that card is done or archived, with none left on the board: its
   *  work landed, and a cut turn there has nothing left to resume. */
  cardLanded?: boolean;
  /** ...or that card is in progress: the dispatcher resumes its turns. */
  cardInProgress?: boolean;
  /** The row answers the person's message (`answersPersonsMessage`). Absent
   *  reads as no, and an outage's cut on the row is then not resent
   *  (`outageCutNotResent`). */
  answersMessage?: boolean;
  /** The person's message is a /compact the CLI carried out: a `manual`
   *  compaction marker is anchored on it (`compactionCarriedOut`). Read for a
   *  person's message only. */
  compacted?: boolean;
  /**
   * A question of this chat is still open, waiting for its person
   * (`sessionHasOpenQuestion`). The turn that asked it was cut, but it is not
   * a turn to resume: resent, the model asks the same question again in a
   * second panel. It resumes when the person answers, through the answer
   * itself (`lib/question-outlives-asker.ts`).
   */
  openQuestion?: boolean;
}

/** The person pressed Stop on this message's turn, or on a later one. A Stop
 *  recorded before the message belongs to the turn before it. */
function stoppedByPerson(r: RigaDaValutare): boolean {
  const e = r.lastTurnEnd;
  return !!e && e.info.end === "cancelled" && e.info.cause === "user" && e.atMs >= r.timestampMs;
}

/** The message's turn ran and ended normally, and its answer was empty and
 *  discarded: a manual /compact, a CLI sentinel. It was answered. Only
 *  `end_turn` counts: a cancellation or an error left it unanswered. The
 *  registry that records it dies with every reload, so a /compact's own
 *  marker (`compacted`) counts as that end. */
function endedNormallyAfter(r: RigaDaValutare): boolean {
  const e = r.lastTurnEnd;
  return r.compacted === true || (!!e && e.info.end === "end_turn" && e.atMs >= r.timestampMs);
}

/** The rule's answer: resend, stop AND say so, leave the row alone - or, for a
 *  person's message nobody answered, write the notice first and then resend. */
export type ResumeVerdict = "resend" | "capped" | "no" | "unanswered";

/**
 * Questa chat va ripresa adesso?
 *
 * Pura: chi chiama decide COME riprendere. Qui si decide SE, e ogni «no» ha
 * un test suo — perché sono i «no» che tengono questa macchina innocua.
 *
 * `capped` is a "no" with a duty attached: the row DESERVED the resend and the
 * chain has already had its share, so the chat has to be told, once.
 */
export function resumeVerdict(r: RigaDaValutare, oraMs: number): ResumeVerdict {
  // Waiting for a person is not an interruption to repair.
  if (r.openQuestion) return "no";
  if (r.ruolo === "user") {
    // The last word is the person's. Either they resumed by hand and a turn
    // is running, or the row is fresh and its answer is on the way - or nobody
    // ever answered (see USER_TAIL_GRACE_MS). A card's chat is the
    // dispatcher's, which re-sends its own kickoff. Window and cap apply as
    // for any other interruption of ours.
    // A send still queued on the provider is the answer on its way, and a
    // message the person stopped stays unanswered because they chose so.
    // A normal end after the message is an answer nobody kept: a /compact
    // ends with an empty result and the route discards the empty row.
    if (r.streaming || r.providerBusy || r.boundToCard) return "no";
    if (stoppedByPerson(r)) return "no";
    if (endedNormallyAfter(r)) return "no";
    if (oraMs - r.timestampMs < USER_TAIL_GRACE_MS) return "no";
    if (oraMs - r.timestampMs > FINESTRA_RIPRESA_MS) return "no";
    if (r.attempts >= MAX_RESUME_ATTEMPTS) return "capped";
    return "unanswered";
  }
  if (r.ruolo !== "assistant") return "no";
  // A turn is live on this chat: whatever the last row says, it is being
  // answered right now. Without this the capped branch below fired on EVERY
  // sweep while the resumed turn was still working: topic 3019832f on 24/09
  // got «Ripresa automatica sospesa» six times in 30 minutes, one each 5 min,
  // under an agent that was answering. A send still waiting in the provider's
  // queue is the same case with no stream to show it (3019832f again: four
  // resends behind the send the watchdog had orphaned).
  if (r.streaming || r.providerBusy) return "no";
  // A landed or archived card's chat: after a land the sweep resent the card's
  // last envelope, and an agent redid work already on main (third review of
  // PR #135). A card still on the board keeps main's rule (fourth review).
  if (r.cardLanded) return "no";
  if (!Array.isArray(r.blocks) || r.blocks.length === 0) return "no";
  // Fuori finestra: una risposta che arriva domani a una domanda di ieri è
  // rumore, non un recupero.
  if (oraMs - r.timestampMs > FINESTRA_RIPRESA_MS) return "no";
  // E soprattutto: c'è il verdetto di un'interruzione NOSTRA? Un turno chiuso
  // dall'utente non ce l'ha (`cancelledNotice` tace su `user`), quindi questo
  // controllo è anche il modo in cui il suo Ferma viene rispettato.
  // NON basta «c'è un blocco error»: in quel blocco ci finisce OGNI verdetto di
  // guasto. Misurato sul db vivo, sugli ultimi messaggi di ogni sessione con un
  // blocco `error`: 25 «ai-bridge: ack timeout», 4 «Process exited with code»,
  // 1 «API 400» — nessuno e' un'interruzione nostra. Sono guasti
  // deterministici: rimandare il messaggio ricompra lo stesso fallimento, e su
  // un turno lungo riapre tutti i giri di tool gia' fatti.
  //
  // Il testo del cartello lo riconosce chi lo scrive (`cancelled-notice.ts`),
  // dove le frasi vivono: cosi' chi ne cambia una vede subito chi la legge.
  // The cap notice below is written with the same ⚠️ shape and is NOT in that
  // list: that is what keeps it from being resumed in turn.
  // Text OR cause. The text is what reaches rows written before the block
  // carried a `cause` (2026-09-03) and the notices whose wording is stable; the
  // cause is what reaches every cut of ours whatever sentence it wore. The
  // sweeper's cut (`INTERRUPTED_MARKER` in lib/stale-stream-sweep.ts) was
  // recognised by neither until 05/09/2026: no chat it closed was ever resumed.
  const lastCut = lastInterruptionIndex(r.blocks);
  if (lastCut < 0) return "no";
  // AN OUTAGE'S CUT ON ANY ROW BUT THE DIRECT ANSWER to the person's message:
  // resent, it could run a message already answered (`outageCutNotResent`,
  // where the rule and its notice live). The row is the chat's last word by
  // construction: it is the one the sweep picked.
  const cause = (r.blocks[lastCut] as { cause?: unknown }).cause;
  if (outageCutNotResent(cause, r.blocks, () => r.answersMessage === true)) return "no";
  // A CARD IN PROGRESS OWNS ITS TURNS THAT ENDED IN ERROR: the dispatcher's
  // `onTurnEnd` resumes each one, lean, past its backoff. Resent from here too,
  // the card ran its envelope again at full context, and the dispatcher's own
  // resume met a 409 behind it. Its cuts that are ours keep main's rule.
  if (r.cardInProgress && isOutsideCause(cause)) return "no";
  // ANSWERED AFTER THE CUT. A late answer of a closed turn is saved on its own
  // row, under the verdict: prose or a tool after the LAST verdict means the
  // message was answered, and a resend would run it a second time. Past the
  // cap too: an answered chain gets no cap notice. A resumed row that is cut
  // again ends with its own verdict, so only the last one is read.
  if (r.blocks.slice(lastCut + 1).some(isProducedContent)) return "no";
  // Resumed TOO MANY times, per message. The count is written BEFORE the
  // resend, with the trace, on purpose: written after, a resend that dies
  // halfway would be retried at every boot forever. And it is a counter, not a
  // switch: a resend that got CUT by the next restart must get one more try
  // (topic:0299ac2d, 2026-08-29, where the switch left two chats stuck under a
  // notice promising they would resume on their own). Past the cap the row is
  // still an interruption of ours, so the answer is not silence: it is
  // `capped`.
  if (r.attempts >= MAX_RESUME_ATTEMPTS) return "capped";
  return "resend";
}

/**
 * THE READER OF THE FIELD THIS FILE WRITES.
 *
 * The resend goes out as `{ ripresa: <attempt> }` on the chat route's body,
 * and two things downstream have to know: the `ripreso` block on the row, and
 * the `resumedBy: "server"` marker on `stream:start`, which is what lets the
 * chat say "resuming" instead of leaving the reader under a banner whose only
 * advice is to press Retry.
 *
 * `true` still means one, because the field was a boolean before it was a
 * counter and an old caller must not silently mean zero.
 */
export function resumeAttemptOf(body: { ripresa?: unknown } | null | undefined): number {
  const value = body?.ripresa;
  if (typeof value === "number" && value > 0) return value;
  return value === true ? 1 : 0;
}

/**
 * A RESEND THAT MET THE API STILL DOWN SPENDS NO ATTEMPT (card e30f35e4).
 *
 * The api-down hold ends by time, so the resend it lets through is also the
 * probe that says whether the API is back. When it is not, the resend's CLI
 * retries until it gives up, its answer row (the one opening with the route's
 * `ripreso` banner) is cut `api-unavailable` again, and no child anywhere got
 * an answer since that row began. Counted, a 5xx blackout of an hour (ten
 * retries in a few minutes, then the hold) spent all four attempts before the
 * API came back. The probes stay few: every hold the outage outlives doubles
 * the next one (`holdForApiDown`). A row this sweep already traced (`ripreso`
 * after the cut) counts as before: its resend never wrote a row, and
 * uncounted it would be resent every five minutes.
 */
function probedApiStillDown(blocks: ContentBlock[] | null, rowStartMs: number, lastAnswerMs: number): boolean {
  const cut = lastInterruptionIndex(blocks);
  if (cut < 0 || !blocks || (blocks[cut] as { cause?: unknown }).cause !== "api-unavailable") return false;
  const marked = (from: number, to?: number) => blocks.slice(from, to).some((b) => b?.kind === "ripreso");
  return marked(0, cut) && !marked(cut + 1) && lastAnswerMs < rowStartMs;
}

/**
 * The count once a resend of a cut row goes out: one more attempt than its
 * chain has spent, or one more free probe when the row is a resend that met
 * the API still down, up to MAX_FREE_PROBES of them. The sweep's resends and
 * a command wake's copies (`outageResendAttempt`) both count through here.
 */
function nextResend(chain: ResendChain, blocks: ContentBlock[] | null, rowStartMs: number): ResendChain {
  const free = chain.freeProbes < MAX_FREE_PROBES && probedApiStillDown(blocks, rowStartMs, lastApiAnswerMs());
  return free ? { ...chain, freeProbes: chain.freeProbes + 1 } : { ...chain, attempts: chain.attempts + 1 };
}

/**
 * Il GIRO della ripresa. La REGOLA — chi merita di essere ripreso — sta sopra,
 * in `chatDaRiprendere`, e si prova senza toccare un database.
 *
 * Vive qui e non in `server.ts` perché tocca il DB di produzione e manda turni
 * veri: dentro un file da cinquemila righe nessun test ci arriva, e una
 * macchina che spende soldi da sola non può essere l'unica cosa non provata.
 */
import type { Database } from "bun:sqlite";
import { decodeCol, encodeCol } from "../../shared/message-blob";
import { insertRestartNotification, restartNotificationFrame, threadChangedFrame, type PartialSweepDb } from "./boot-partial-sweep";
import { ORPHAN_ERRORS } from "./orphan-tool-sweep";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { isBackgroundNoticeRow, rowsBack } from "./background-notice";
import { lastApiAnswerMs, providerHold } from "./provider-hold";
import { attemptsInChain, attemptsOnRow, chatHasCounts, recordResend, resendChainOf, type ResendChain } from "./resend-count";
import { providerHoldKey } from "../../shared/provider-hold";
import { MACHINE_ROW_SQL } from "../../shared/prompt-number";
import { waitingAskStartedAt } from "./waiting-ask";
import { getSubagentBySessionKey, isAdoptedSubagent } from "./subagent-store";
import type { ResumeRefusal } from "./quiet-mode";
import { sweepRefused } from "./resume-gate";

/**
 * Does one of the chat's last rows carry a question still waiting for its
 * person? A few rows, not one: a boot notice or a background line is often
 * written under the question's own row.
 */
export function sessionHasOpenQuestion(db: Pick<Database, "query">, sessionKey: string): boolean {
  try {
    const rows = db.query(
      `SELECT tool_calls, blocks FROM messages WHERE session_key = ? ORDER BY rowid DESC LIMIT 6`,
    ).all(sessionKey) as Array<{ tool_calls: unknown; blocks: unknown }>;
    return rows.some((row) => waitingAskStartedAt(decodeCol(row.tool_calls), decodeCol(row.blocks), 0) !== null);
  } catch { return false; }
}

/** A chat's last row, as the sweep reads it. */
export interface LastRow { sk: string; id: string; ruolo: string; blocks: unknown; ts: string }

/** The row before a run of background notices: the chat's real last word. */
export function previousConversationRow(db: Database, row: LastRow): LastRow | null {
  const below = (db.query(`SELECT rowid FROM messages WHERE id = ?`).get(row.id) as { rowid: number } | null)?.rowid;
  for (const r of below == null ? [] : rowsBack(db, row.sk, below)) {
    if (!isBackgroundNoticeRow(r.decoded)) return { sk: row.sk, id: r.id, ruolo: r.role, blocks: r.blocks, ts: r.timestamp };
  }
  return null;
}

/**
 * The row answers the person's message: its parent_id is a user row, not one
 * the machine wrote (`MACHINE_ROW_KINDS`: a command's wake, a goal's
 * continuation, the board's envelope, whose answer is a wake's: resent, the
 * wake went back in the person's place), and that message is not a /compact
 * the CLI already carried out. A /compact's own row is dropped once the
 * compaction ends (it has nothing to show, routes/chat.ts `discardIfEmptyTurn`),
 * so the next turn the CLI opens by itself, a wake, hangs from the "/compact"
 * message as if it answered it: resent, it would compact a second time. The
 * compaction's receipt is its `manual` marker, anchored on the message of the
 * turn that made it.
 */
export function answersPersonsMessage(db: Pick<Database, "query">, sessionKey: string, rowId: string): boolean {
  const parent = db.query(
    `SELECT p.id AS id, p.role AS role, ${MACHINE_ROW_SQL.replaceAll("blocks", "p.blocks")} AS machine FROM messages m JOIN messages p ON p.id = m.parent_id WHERE m.id = ? AND m.session_key = ?`,
  ).get(rowId, sessionKey) as { id: string; role: string; machine: number } | undefined | null;
  if (parent?.role !== "user" || parent.machine) return false;
  return !compactionCarriedOut(db, sessionKey, parent.id);
}

/** The person's message is a /compact the CLI carried out: its `manual`
 *  compaction marker is anchored on it, and it outlives a reload. */
export function compactionCarriedOut(db: Pick<Database, "query">, sessionKey: string, messageId: string): boolean {
  return !!db.query(
    `SELECT 1 FROM compaction_markers WHERE session_key = ? AND after_message_id = ? AND trigger = 'manual' LIMIT 1`,
  ).get(sessionKey, messageId);
}

/**
 * Whether the sweep, reading the chat as it is now, takes this row for the
 * direct answer to the person's message, the only row an outage's cut is
 * resent from (`outageCutNotResent`): it answers that message
 * (`answersPersonsMessage`), and it is the chat's last word as the sweep picks
 * it (the newest row, read past background notices, as
 * `previousConversationRow` does). Read by the writers of the notice when they
 * write it. A row that lands under the cut afterwards still turns the sweep's
 * answer to no, under a notice that promised: a sub-agent's report, or a wake
 * the CLI opens when the turn's background work ends. That chat is left to the
 * person, and nothing is resent.
 */
export function directAnswerNow(db: Database, sessionKey: string, rowId: string): boolean {
  return answersPersonsMessage(db, sessionKey, rowId) && isChatsLastWord(db, sessionKey, rowId);
}

/** The row is the chat's last word as the sweep picks it: the newest row,
 *  read past background notices (`previousConversationRow`). */
export function isChatsLastWord(db: Pick<Database, "query">, sessionKey: string, rowId: string): boolean {
  for (const r of rowsBack(db, sessionKey)) if (!isBackgroundNoticeRow(r.decoded)) return r.id === rowId;
  return false;
}

/**
 * Whether an outage's cut on this row is picked up without the person, read
 * by the writers of the notice: the sweep resends it (`directAnswerNow`), or a
 * card in progress is bound to the chat and the dispatcher resumes its turns
 * that ended in error, which the sweep leaves to it (`resumeVerdict`). The
 * board's envelope is a row the machine wrote, so its answer is never the
 * direct one: read off that alone, the notice of a card at work asked the
 * person to write while the dispatcher resumed it.
 */
export function outageCutPickedUp(db: Database, sessionKey: string, rowId: string, topicId: string | undefined): boolean {
  return (!!topicId && dispatcherResumesTopic(db, topicId)) || directAnswerNow(db, sessionKey, rowId);
}

/**
 * The card bound to this chat is in progress and the dispatcher resumes its
 * turns: read as the sweep reads it (`cardHold`, assigned_topic_id), and never
 * for a fan-out. A fan-out attempt is ONE turn the dispatcher judges when it
 * ends and does not resume (task-dispatcher.ts runAttempt), whether its chat is
 * the card's assigned topic (attempt 1) or only an attempt's (2..N), which is
 * why `runningTaskOwnsTopic`, true for both, promised a resume nobody made.
 */
function dispatcherResumesTopic(db: Pick<Database, "query">, topicId: string): boolean {
  if (!cardHold(db, topicId).inProgress) return false;
  try {
    const fanOut = db.query(
      `SELECT 1 FROM task_attempts a JOIN tasks t ON t.id = a.task_id WHERE t.assigned_topic_id = ? LIMIT 1`,
    ).get(topicId);
    return !fanOut;
  } catch { return true; }
}

/**
 * The chat owes the person's message the resend its notice promised: its last
 * word (past background notices) is cut by an outage with nothing after the
 * cut, and the sweep, reading the chat as it is now, would resend it
 * (`resumeVerdict`: the direct answer to that message, inside the window, on a
 * chat no card resumes or has landed, the topic not archived). A command's
 * wake waits behind it (`lib/process-exit-wake.ts`): landed under the cut, it
 * became the last word and the promised resend never went. Only while the
 * sweep would keep the promise: on a cut it never resends, the wake waited
 * for good. Past the cap the sweep still owes the chat its cap notice, which
 * then becomes the last word, so the count is not read (attempts 0).
 */
export function outageResendOwed(
  db: Database, sessionKey: string, topic: { id: string; archived?: boolean }, nowMs = Date.now(),
): boolean {
  if (topic.archived) return false;
  for (const r of rowsBack(db, sessionKey)) {
    if (isBackgroundNoticeRow(r.decoded)) continue;
    if (r.role !== "assistant" || !outageCutUnanswered(r.decoded)) return false;
    const card = cardHold(db, topic.id);
    return resumeVerdict({
      sessionKey, ruolo: r.role, blocks: r.decoded, timestampMs: Date.parse(r.timestamp), attempts: 0,
      boundToCard: card.bound, cardLanded: card.landed, cardInProgress: card.inProgress,
      answersMessage: answersPersonsMessage(db, sessionKey, r.id),
    }, nowMs) === "resend";
  }
  return false;
}

/**
 * The count a copy of a command's wake goes out with once an outage cut its
 * turn on `row` (`lib/process-exit-wake.ts`), written before the copy goes,
 * as the sweep writes its own. The sweep leaves a wake's cut alone
 * (`answersPersonsMessage`), so the wake sends itself again on the sweep's
 * count (`resend_counts`), keyed by the wake's row (`wakeId`): a wake the
 * sweep resent after a restart and copied after an outage spends one budget.
 * Null once the chain has spent it.
 */
export function outageResendAttempt(
  db: Pick<Database, "query" | "prepare">, sessionKey: string,
  row: { id: string; wakeId: string; blocks: ContentBlock[] | null; timestampMs: number },
): ResendChain | null {
  const chain = resendChainOf(db, sessionKey, row.wakeId) ?? uncountedChain(db, sessionKey, row, row.wakeId);
  if (chain.attempts >= MAX_RESUME_ATTEMPTS) return null;
  const next = nextResend(chain, row.blocks, row.timestampMs);
  recordResend(db, sessionKey, next);
  return next;
}

/**
 * HAD THE CUT TURN ALREADY DONE SOMETHING? At least one tool that reached an
 * outcome (`success` or `error`) in the assistant rows after the user's last
 * message: that work is in the history the resumed turn reads back
 * (`native/history-rehydrate.ts`), so resuming is not repeating.
 */
export function cutTurnProgressed(rows: ReadonlyArray<ContentBlock[] | null>): boolean {
  return rows.some((blocks) => Array.isArray(blocks) && blocks.some((b) => {
    if (b?.kind !== "tool") return false;
    const call = (b as { toolCall?: { status?: unknown; error?: unknown } }).toolCall;
    if (call?.status === "success") return true;
    // A call the boot closed as orphan (`ORPHAN_ERRORS`) was cut, not done.
    return call?.status === "error" && !ORPHAN_ERROR_TEXTS.includes(call.error as string);
  }));
}

const ORPHAN_ERROR_TEXTS: readonly unknown[] = Object.values(ORPHAN_ERRORS);

/**
 * How many restarts in a row a turn at work is continued without spending an
 * attempt. A turn that does a tool and is cut again, under a watcher that
 * restarts the server every thirty seconds, would otherwise be continued for
 * good: past this many continuation notes in a row the chain counts its
 * attempts again (MAX_RESUME_ATTEMPTS), and then stops in the chat.
 */
export const MAX_RESTART_CONTINUATIONS = 10;

const CONTINUATION_OPENING = "[Topics] The server restarted in the middle of your previous turn.";
/** The opening of the note that continues a turn an error cut, not a restart. */
const ERROR_CONTINUATION_OPENING = "[Topics] Your previous turn was cut by an error before it finished.";
const CONTINUATION_OPENINGS = [CONTINUATION_OPENING, ERROR_CONTINUATION_OPENING] as const;


/** The chat's last user rows that are continuation notes, counted back to the first that is not. */
function continuationsInARow(db: Pick<Database, "query">, sessionKey: string): number {
  const rows = db.query(
    `SELECT content FROM messages WHERE session_key = ? AND role = 'user' AND ${NOT_STEERED_ROW} ORDER BY rowid DESC LIMIT ?`,
  ).all(sessionKey, MAX_RESTART_CONTINUATIONS + 1) as Array<{ content: unknown }>;
  let n = 0;
  for (const row of rows) {
    const text = decodeCol(row.content as never) ?? "";
    if (!CONTINUATION_OPENINGS.some((o) => text.startsWith(o))) break;
    n++;
  }
  return n;
}

/**
 * What is sent instead of the question when the turn cut by a restart had
 * already done work. Resending the original question made the model start
 * over, with its earlier calls above and nobody telling it why the same
 * question had arrived twice. In English like Topics' other notices in the
 * user turn: the language directive tells the model they do not change the
 * language of the answer.
 */
export function restartContinuationNote(commands: ReadonlyArray<{ description: string; processId: string }>, cutBy: "restart" | "error" = "restart"): string {
  const running = commands.length
    ? `Background commands still running: ${commands.map((c) => `${c.description} (${c.processId})`).join("; ")}.`
    : "No background command of this chat is still running.";
  return [
    `${cutBy === "restart" ? CONTINUATION_OPENING : ERROR_CONTINUATION_OPENING} Your history is intact:`,
    `the tool calls you made before ${cutBy === "restart" ? "the restart" : "the cut"} are above with their results; a call with no recorded result was cut and must be checked or run again.`,
    running,
    cutBy === "restart"
      ? "Commands that ended while the server was down report as usual."
      : "Commands that ended meanwhile report as usual.",
    "Continue the task from where you stopped, without redoing work already done.",
  ].join(" ");
}

/** The cut was a restart of the server, by its notice's text or by its cause. */
/** Whether the last turn of the chat ended on the API's request limit (429). */
function cutByRateLimit(
  blocks: ContentBlock[] | null, role: string, lastEnd: { atMs: number; info: { cause?: unknown } } | null | undefined, rowMs: number,
): boolean {
  if (role !== "user") return lastInterruption(blocks)?.cause === "rate-limit";
  return !!lastEnd && lastEnd.atMs >= rowMs && lastEnd.info.cause === "rate-limit";
}
function cutByRestart(cut: { cause?: unknown; text?: string } | undefined): boolean {
  return !!cut && (isRestartNotice(cut.text) || cut.cause === "server-shutdown");
}

/** Quel poco del contesto del server che serve al giro. */
export interface CtxRipresa {
  db: Database;
  getTopicBySessionKey(sessionKey: string): { id?: string; archived?: boolean | number; provider?: string | null } | undefined | null;
  /** The provider a chat with none pinned runs on (the registry's default);
   *  claude-code when absent. Read to pick the hold that walls the chat. */
  defaultProvider?(): string | undefined;
  /** Truthy when a turn is live on that chat (`ctx.isStreaming` in production). */
  isStreaming?(sessionKey: string): unknown;
  /** True when the turn ledger holds a turn open on that chat, from a source
   *  other than the boot hold: the same question the chat route asks before
   *  it answers 409. A CLI turn adopted after a restart and parked on a
   *  question is open there and absent from `activeStreams`: read only the
   *  map, the sweep resent into it four times, each 409 spent an attempt, and
   *  the cap notice hid the question (topic 085fc6ec, 13/11). */
  turnOpen?(sessionKey: string): boolean;
  /** Whether a provider still holds a send for that chat, in flight or queued
   *  (`sessionHasPendingSend` in production). Absent means nobody can tell.
   *  It must answer from memory, with no I/O: see the loop that awaits it. */
  providerBusy?(sessionKey: string): boolean | Promise<boolean>;
  /** The last recorded turn end and when; defaults to the process registry.
   *  A person's Stop is also read from `activity_log`, which survives a restart. */
  lastTurnEnd?(sessionKey: string): RecordedTurnEnd | undefined;
  /** When this server process started: a person's message older than this
   *  lived through a restart. Defaults to the process start. */
  bootedAtMs?: number;
  /** A frame to every window (`ctx.broadcastToAll`, which filters guests).
   *  Absent: the notices reach the database only, and a window open on the
   *  chat shows them on its next history read. */
  broadcast?(msg: OutboundMessage): void;
  /** Called once, with the sessions this sweep is about to resend: every other one is decided. */
  decided?(resuming: string[]): void;
  /** Called when a resend's route has answered (or will not): from then on the route holds the turn, or nothing does. */
  resendStarted?(sessionKey: string): void;
  /** The chat's `run_command`s still running (re-adopted at boot): named in the
   *  continuation note. Absent: the note says nothing about them. */
  backgroundCommands?(sessionKey: string): Array<{ description: string; processId: string }>;
  /** The sweep will never resend this chat's last turn (cap, archive, window,
   *  a verdict of no): a native sub-agent's cut turn gets its one result, `lost`,
   *  or `failed` with `failure` when the route refused the resend for good. */
  abandonCut?(sessionKey: string, failure?: string): void;
  /** The free probe for a rate-limit wall (`engineHasFreeAccount` in production):
   *  `false` while the limit still stands, `true` when it is lifted, `null` when
   *  nobody can tell. Absent or `null` means no probe: the resend goes as before. */
  rateLimitFree?(): Promise<boolean | null>;
  /** Why this process may not resend now (MACHINE-27, `resume-gate.ts`); absent = it may. */
  mayResume?(): ResumeRefusal | null;
}

/** The blocks of the assistant rows after the user row `lastUserId`: the turn that answered it. */
function turnRowsAfter(db: Pick<Database, "query">, sessionKey: string, lastUserId: string): Array<ContentBlock[] | null> {
  const rows = db.query(
    `SELECT blocks FROM messages
      WHERE session_key = ?1 AND role = 'assistant'
        AND rowid > (SELECT rowid FROM messages WHERE id = ?2 AND session_key = ?1)`,
  ).all(sessionKey, lastUserId) as Array<{ blocks: unknown }>;
  return rows.map((row) => {
    try { return JSON.parse(decodeCol(row.blocks as never) ?? "null") as ContentBlock[] | null; } catch { return null; }
  });
}

/** The last interruption verdict of a row: the cut, with its cause and its text. */
function lastInterruption(blocks: ContentBlock[] | null): { cause?: unknown; text?: string } | undefined {
  const i = lastInterruptionIndex(blocks);
  if (i < 0 || !blocks) return undefined;
  const b = blocks[i] as { cause?: unknown; text?: unknown };
  return { cause: b.cause, text: typeof b.text === "string" ? b.text : undefined };
}

/**
 * The newest DURABLE trace of a person's Stop on this session at or after
 * `sinceIso`, as a turn end. The registry is memory and the server reloads on
 * every save: on the first boot after a Stop it is empty, and the stopped
 * message would be resent as "unanswered" (topic c5d57a41, 24/09). A database
 * without `activity_log` is no evidence, not an error.
 */
export function durableStopSince(db: Pick<Database, "query">, sessionKey: string, sinceIso: string): RecordedTurnEnd | undefined {
  try {
    const row = db.query(
      `SELECT timestamp FROM activity_log
        WHERE session_key = ? AND category = 'stream' AND title IN (?, ?) AND timestamp >= ?
        ORDER BY timestamp DESC LIMIT 1`,
    ).get(sessionKey, USER_ABORT_LOG_TITLE, STOP_PRESSED_LOG_TITLE, sinceIso) as { timestamp: string } | undefined | null;
    const atMs = row ? Date.parse(row.timestamp) : NaN;
    return Number.isFinite(atMs) ? { info: cancelled("user", "activity_log"), atMs } : undefined;
  } catch {
    return undefined;
  }
}

/** Of two recorded ends, the latest. */
function latestEnd(a: RecordedTurnEnd | undefined, b: RecordedTurnEnd | undefined): RecordedTurnEnd | undefined {
  if (!a || !b) return a ?? b;
  return b.atMs > a.atMs ? b : a;
}

/** Stops already reported in the log, per session, by the time of the Stop:
 *  without it a stopped chat would repeat the same line every sweep for a day. */
const stopsLogged = new Map<string, number>();

/** The row and hold kind a deferral was said for, per session: a weekly hold
 *  said it for every cut chat at every sweep, for days. */
const heldLogged = new Map<string, string>();

/** The row whose queued-send line was already said, per session. An episode
 *  ends at the first sweep that finds the provider idle, or when the cut row
 *  changes: a chat that never goes idle can get stuck again on a new row, and
 *  that is news. Without it a send stuck for half an hour said the same line
 *  every five minutes. */
const busyLogged = new Map<string, string>();

/** Whether a board card owns this topic (those chats are the dispatcher's to
 *  resume: it re-sends its own kickoff), whether its work has landed (a card
 *  done or archived, none left on the board), and whether it is in progress. */
export function cardHold(db: Pick<Database, "query">, topicId: string): { bound: boolean; landed: boolean; inProgress: boolean } {
  try {
    const cards = db.query(
      `SELECT status, archived FROM tasks WHERE assigned_topic_id = ?
          AND (status IN ('todo','in_progress','review','done') OR archived = 1)`,
    ).all(topicId) as Array<{ status: string; archived: number }>;
    const onBoard = cards.some((c) => !c.archived && c.status !== "done");
    return { bound: cards.length > 0, landed: cards.length > 0 && !onBoard, inProgress: cards.some((c) => !c.archived && c.status === "in_progress") };
  } catch { return { bound: false, landed: false, inProgress: false }; }
}

/**
 * THE COUNT OF A MESSAGE THE TABLE HAS NO ROW FOR (`resend_counts`, migration
 * 20260928170113): the resend number on the row judged, the banner a resend
 * opened the answer with (the goal continuation's too, which resends through
 * the same route and keeps no count here). A message the person wrote
 * carries none, and starts from zero.
 *
 * Every resend of this sweep writes its count in the transaction of its
 * trace, and every copy of a command's wake before it goes
 * (`outageResendAttempt`), so in a chat the table has never seen, the resend
 * numbers on the rows were written before the table, by a chain in flight at
 * deploy, and none of them may buy that chain more resends than main gave it.
 * There the count is main's own, the walk up the thread (`attemptsInChain`),
 * and its free probes, which nothing counted, are spent. In a chat the table
 * has seen, the rows above belong to a counted chain, and a message with no
 * count under them is a new one.
 */
function uncountedChain(
  db: Pick<Database, "query">, sessionKey: string, row: { id: string; blocks: ContentBlock[] | null }, messageId: string,
): ResendChain {
  if (chatHasCounts(db, sessionKey)) return { messageId, attempts: attemptsOnRow(row.blocks), freeProbes: 0 };
  const attempts = attemptsInChain(db, sessionKey, row.id);
  return { messageId, attempts, freeProbes: attempts > 0 ? MAX_FREE_PROBES : 0 };
}

/** La route della chat, iniettata: è la STESSA porta di un messaggio umano. */
export type RouterChat = (
  req: Request, url: URL, path: string, method: string,
) => Promise<Response | undefined | null> | Response | undefined | null;

/**
 * HOW LONG THE ROUTE MAY TAKE TO HAND BACK A RESPONSE, and why there is a
 * ceiling at all.
 *
 * Measured on 2026-08-29, topic:0299ac2d: the log printed "1 turno/i
 * interrotto/i da riprendere" and then nothing. Not the success line, not the  allow-italian: quoted log line
 * refusal line, not even `[HTTP] POST /api/chat received`, which is the first
 * statement of the chat handler, before any await. So `await router(...)` had
 * not returned, and it never would: an await with no ceiling is not "slow",
 * it is a stop, and it takes the last link of the boot chain down with it.
 *
 * A ceiling does not repair whatever hangs down there. It does two things the
 * hang denied us: the resume loop keeps going for the OTHER sessions, and the
 * log gains the line that says where it stopped. A resume that fails loudly
 * costs one turn; a resume that hangs mutely costs every later one.
 *
 * The route only has to produce the response HEADERS inside this window: the
 * turn itself streams afterwards, and has its own, far wider ceiling below.
 */
export const RESPONSE_CEILING_MS = 60_000;

/**
 * And the stream has one too. Draining it is how we learn the turn ended, so
 * this window has to hold a whole real turn (tool rounds included), which is
 * why it is minutes and not seconds. Past it we stop WATCHING the resend, we
 * do not stop it: the turn keeps running inside the server and its rows keep
 * being written. We only give up on being able to say how it went.
 */
export const STREAM_CEILING_MS = 15 * 60 * 1000;

/** The two ceilings, injectable so a test does not have to wait a minute. */
export interface ResumeCeilings {
  responseMs?: number;
  streamMs?: number;
}

/** What a ceiling returns when it fires. Not a value the work could produce. */
const EXPIRED = Symbol("expired");

/**
 * Await `work`, but never longer than `ms`.
 *
 * The loser of the race is left running on purpose: aborting a resend that is
 * merely slow would throw away a turn the user is waiting for. What we abandon
 * is the WAIT, not the work. `Promise.race` already attaches a handler to the
 * loser, so a late rejection cannot surface as an unhandled one.
 */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | typeof EXPIRED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alarm = new Promise<typeof EXPIRED>((resolve) => {
    timer = setTimeout(() => resolve(EXPIRED), ms);
  });
  try {
    return await Promise.race([work, alarm]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A chat's last row, read the way the sweep reads it, with the sweep's verdict on it. */
interface AssessedRow {
  r: LastRow;
  blocks: ContentBlock[] | null;
  topic: NonNullable<ReturnType<CtxRipresa["getTopicBySessionKey"]>>;
  lastUser: { id: string; content: unknown };
  chain: ResendChain;
  continuation: boolean;
  /** The continuation answers an error cut, not a restart (the note says which). */
  continuationByError?: boolean;
  row: RigaDaValutare;
  verdict: ResumeVerdict;
}

/**
 * The sweep's reading of one chat's last row. Null: the chat is out of the
 * resume for good (no topic, archived, a stopped sub-agent, a native sub-agent
 * whose cut turn is no longer owed, nothing to resend). No side effect: the
 * sweep and `cutTurnResumable` ask the same question here.
 */
async function assessLastRow(ctx: CtxRipresa, found: LastRow, ora: number): Promise<AssessedRow | null> {
  let blocks: ContentBlock[] | null = null;
  try { blocks = JSON.parse(decodeCol(found.blocks) ?? "null") as ContentBlock[] | null; } catch { return null; }
  // A background notice is a service line, not the chat's last word: the
  // turn it follows is the one that may have been cut (second review of
  // 25/09: a stall recycle of a person's message was never resent).
  const r = isBackgroundNoticeRow(blocks) ? previousConversationRow(ctx.db, found) : found;
  if (!r) return null;
  if (r !== found) {
    try { blocks = JSON.parse(decodeCol(r.blocks) ?? "null") as ContentBlock[] | null; } catch { return null; }
  }
  const topic = ctx.getTopicBySessionKey(r.sk);
  if (!topic || topic.archived) return null;
  // The message a resend sends, which keys its count (lib/resend-count.ts).
  const lastUser = ctx.db.query(
    `SELECT id, content FROM messages WHERE session_key = ? AND role = 'user' AND ${NOT_STEERED_ROW} ORDER BY rowid DESC LIMIT 1`,
  ).get(r.sk) as { id: string; content: unknown } | undefined | null;
  if (!lastUser) return null;
  // A native sub-agent's turn is resent only while it is `running`: a child
  // its parent stopped gets no turn from the machine, only a person's message
  // or `send_to_agent` resumes it (SUBAGENT-19); a retired one has reported its
  // last turn, and a resend would be a second result.
  const child = getSubagentBySessionKey(ctx.db as never, r.sk);
  // An adopted chat is a person's: its cut turn is resent like any chat's (card 43ff321b).
  if (child?.runtime === "topics" && child.state !== "running" && !isAdoptedSubagent(ctx.db as never, child.id)) return null;
  let chain = resendChainOf(ctx.db, r.sk, lastUser.id) ?? uncountedChain(ctx.db, r.sk, { id: r.id, blocks }, lastUser.id);
  // A RESTART THAT CUT A TURN AT WORK SPENDS NO ATTEMPT. The cap is for the
  // message that crashes its turn every time; a turn that got through some
  // tools and was then cut by a restart is work in progress. Counted, a long
  // chat (topic:d740f8ae, hours per turn) would hit the cap after four
  // planned restarts now that the gate cuts it instead of waiting. A new
  // chain starts on the last user row, the same shape as a chain whose copy
  // was answered (`resendChainOf`), and the resend says why it comes.
  const cut = r.ruolo === "assistant" ? lastInterruption(blocks) : undefined;
  const byRestart = cutByRestart(cut);
  // A cut that is not a restart (an error, a dropped stream) that already did
  // work is continued with a note too: resending the question made the model
  // read the same request twice and redo its steps. It spends attempts, so a
  // deterministic error still reaches the cap. An outage or a rate limit keeps
  // its probe and its wait (they run before the resend); once the resend goes,
  // it carries the note too, not the question again.
  const byError = !!cut && !byRestart;
  const continuation = (byRestart || byError)
    && cutTurnProgressed(turnRowsAfter(ctx.db, r.sk, lastUser.id))
    && continuationsInARow(ctx.db, r.sk) < (byRestart ? MAX_RESTART_CONTINUATIONS : MAX_RESUME_ATTEMPTS);
  if (continuation && byRestart) chain = { messageId: lastUser.id, attempts: 0, freeProbes: 0 };
  const card = topic.id ? cardHold(ctx.db, topic.id) : { bound: false, landed: false, inProgress: false };
  const row: RigaDaValutare = {
    sessionKey: r.sk, ruolo: r.ruolo, blocks, timestampMs: Date.parse(r.ts), attempts: chain.attempts,
    streaming: Boolean(ctx.isStreaming?.(r.sk)) || Boolean(ctx.turnOpen?.(r.sk)),
    // Settles in microtasks (a queue tail, no I/O), so reading the rows
    // and writing the traces still happen inside one macrotask, and a
    // second sweep started by a timer cannot pick the same row.
    providerBusy: Boolean(await ctx.providerBusy?.(r.sk)),
    // Newest wins between the registry and, for a person's message, the
    // durable Stop: after a restart only the second is left.
    lastTurnEnd: latestEnd(
      ctx.lastTurnEnd ? ctx.lastTurnEnd(r.sk) : readTurnEnd(r.sk),
      r.ruolo === "user" ? durableStopSince(ctx.db, r.sk, r.ts) : undefined,
    ) ?? null,
    boundToCard: card.bound,
    cardLanded: card.landed,
    cardInProgress: card.inProgress,
    // Read off the database only for an outage's cut, the one verdict
    // that asks (`outageCutNotResent`).
    answersMessage: r.ruolo === "assistant" && lastCutIsOutage(blocks) && answersPersonsMessage(ctx.db, r.sk, r.id),
    // A /compact that ended leaves no answer row, and after a reload no
    // recorded end either: its marker is what says it was answered.
    compacted: r.ruolo === "user" && compactionCarriedOut(ctx.db, r.sk, r.id),
    openQuestion: sessionHasOpenQuestion(ctx.db, r.sk),
  };
  return { r, blocks, topic, lastUser, chain, continuation, continuationByError: continuation && !byRestart, row, verdict: resumeVerdict(row, ora) };
}

/**
 * When a resume is not possible (the cap, the notice the chat gets), the card
 * bound to this chat gets the reason in its own thread too, so whoever reads
 * the card learns why the turn did not pick up again. Best effort: a database
 * with no task tables decides nothing.
 */
function noteCardThread(db: Pick<Database, "query" | "run">, topicId: string | undefined, text: string): void {
  if (!topicId) return;
  try {
    const card = db.query("SELECT id FROM tasks WHERE assigned_topic_id = ? LIMIT 1").get(topicId) as { id: string } | undefined | null;
    if (!card) return;
    db.run(
      "INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES (?, ?, 'system', ?, ?, 'service')",
      [crypto.randomUUID(), card.id, `Resume not possible: ${text}`, new Date().toISOString()],
    );
  } catch { /* no task tables: nothing to write */ }
}

/** A "no" that a later sweep can turn around: a live turn, or a send still queued on the provider. */
function stillPending(row: RigaDaValutare, ora: number): boolean {
  return !!row.streaming || (!!row.providerBusy && resumeVerdict({ ...row, providerBusy: false }, ora) !== "no");
}

/**
 * Is this chat's cut turn still one the sweep can resend? Yes while its
 * verdict is a resend (a provider hold only defers it) or a "no" a later sweep
 * can turn around; no once it is capped, archived, out of the window, or not
 * owed. The one answer the native sub-agents' adoption, this sweep and their
 * `send_to_agent` share: a suspended turn gets one result, never a `lost` and
 * then its resend.
 */
export async function cutTurnResumable(ctx: CtxRipresa, sessionKey: string): Promise<boolean> {
  const found = ctx.db.query(
    `SELECT session_key AS sk, id, role AS ruolo, blocks, timestamp AS ts FROM messages
      WHERE session_key = ? AND timestamp >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-25 hours') AND ${NOT_STEERED_ROW}
      ORDER BY rowid DESC LIMIT 1`,
  ).get(sessionKey) as LastRow | null;
  if (!found) return false;
  const ora = Date.now();
  const assessed = await assessLastRow(ctx, found, ora);
  if (!assessed) return false;
  if (assessed.verdict === "no") return stillPending(assessed.row, ora);
  return assessed.verdict !== "capped";
}

/**
 * The last message of every chat written in the last 25 hours, the only ones a
 * resume can concern. It used to take the last message of EVERY chat and then
 * keep the recent ones: a walk of the whole message index plus one table read
 * per chat, every 5 minutes (374 ms on the live database of 15/10/2026, under
 * memory pressure). Now the recent messages come first, through the timestamp
 * index, and each keeps itself only if it is the last row of its chat, one seek
 * in `idx_messages_session`. Same rows: a chat whose last row is recent has a
 * recent row. No INDEXED BY: the only usable constraint is the timestamp range,
 * and a database without that index still answers (db-sweep-plans.test.ts
 * checks the plan and the rows). The window's cut is a bound parameter taken from the
 * caller's clock (`lastRecentMessages`): the sweep passes its own now, the counter its own.
 */
export const LAST_RECENT_MESSAGES_AT_SQL = `SELECT m.session_key AS sk, m.id AS id, m.role AS ruolo, m.blocks AS blocks, m.timestamp AS ts
  FROM messages m
 WHERE m.timestamp >= ?
   AND m.rowid = (SELECT MAX(rowid) FROM messages WHERE session_key = m.session_key
                    AND ${NOT_STEERED_ROW})`;

/** How far back a chat's last row can still be one a resume concerns. */
export const RECENT_MESSAGES_WINDOW_MS = 25 * 60 * 60 * 1000;

/** Last row of every chat written in the window that ends at `nowMs`. */
export function lastRecentMessages(db: Pick<Database, "query">, nowMs: number): LastRow[] {
  const cutoff = new Date(nowMs - RECENT_MESSAGES_WINDOW_MS).toISOString();
  return db.query(LAST_RECENT_MESSAGES_AT_SQL).all(cutoff) as LastRow[];
}

/**
 * The pause gate for one chat's resume. True when the chat's project is paused:
 * the resume is parked under the project (one slot per chat, a repeated sweep
 * replaces it) and runs again, for that chat alone, once the pause closes.
 * Fails open: a topic whose project cannot be read is never held.
 */
function holdForPause(ctx: CtxRipresa, router: RouterChat, ceilings: ResumeCeilings, sessionKey: string, topicId: string | undefined): boolean {
  try {
    const projectId = projectIdOfTopic(ctx.db, topicId);
    if (!projectId || turnGate(ctx.db, automation("boot-resume"), projectId).allowed) return false;
    holdUntilResumed(projectId, `boot-resume:${sessionKey}`, () => riprendiTurniInterrotti(ctx, router, ceilings, sessionKey));
    console.log(`[ripresa] ${sessionKey}: il progetto è in pausa, la ripresa aspetta Continua`);
    return true;
  } catch { return false; }
}

/** Chats whose resume is waiting for a place under the machine ceiling. */
const queuedResumes = new Set<string>();

/**
 * I TURNI CHE ABBIAMO UCCISO NOI, RIPRESI DA NOI.
 *
 * Un turno di `claude-code` sopravvive al riavvio (gira in un figlio, il broker
 * lo tiene, `reattachSurvivingChatTurns` lo riadotta). Un turno del runtime
 * nativo no: vive dentro questo processo, e quando muore la chat resta ferma a
 * metà frase — e il bottone «Riprova» non copre il caso, perché il client lo
 * mostra solo su un turno SENZA lavoro, mentre quello morto a metà lavoro è la
 * forma normale del guasto.
 *
 * So the server resumes it. Who deserves the resume is `resumeVerdict`'s call,
 * tested on its own: only the last turn, only an interruption of OURS, never a
 * message the person stopped (read from the turn-end registry and from
 * `activity_log`, because an unanswered message has no block to say so),
 * never while a provider still holds a send for the chat, at most
 * MAX_RESUME_ATTEMPTS times per message, inside FINESTRA_RIPRESA_MS, and only
 * if the person has not resumed it.
 *
 * Il rimando passa dalla STESSA route della chat: qui non si fabbrica un turno,
 * si rimanda il messaggio che era rimasto senza risposta.
 */
export async function riprendiTurniInterrotti(
  ctx: CtxRipresa, router: RouterChat, ceilings: ResumeCeilings = {}, only?: string,
): Promise<void> {
  const responseCeilingMs = ceilings.responseMs ?? RESPONSE_CEILING_MS;
  const streamCeilingMs = ceilings.streamMs ?? STREAM_CEILING_MS;
  // `chain`: the count once this resend is made, written with its trace.
  // `fresh`: the resend is traced on a notice this sweep just wrote, which the
  // open windows have not seen yet.
  const candidati: Array<{ sessionKey: string; messaggio: string; idTurno: string; blocks: ContentBlock[]; chain: ResendChain; fresh?: { topicId: string; text: string } }> = [];
  if (sweepRefused(ctx.mayResume?.() ?? null)) return;
  try {
    // L'ULTIMO messaggio di ogni chat, che è l'unico che possa essere
    // «interrotto»: più indietro è storia, e l'utente ci ha già parlato sopra.
    const ora = Date.now();
    const righe = lastRecentMessages(ctx.db, ora).filter((f) => !only || f.sk === only);
    const bootedAtMs = ctx.bootedAtMs ?? ora - process.uptime() * 1000;
    for (const found of righe) {
      // Already in line from an earlier sweep: that one resends it.
      if (queuedResumes.has(found.sk)) continue;
      const assessed = await assessLastRow(ctx, found, ora);
      if (!assessed) { ctx.abandonCut?.(found.sk); continue; }
      const { r, blocks, topic, lastUser, chain, continuation, continuationByError, row } = assessed;
      const attempts = chain.attempts;
      if (!row.providerBusy) busyLogged.delete(r.sk);
      let verdict: ResumeVerdict = assessed.verdict;
      if (verdict === "no") {
        if (!stillPending(row, ora)) ctx.abandonCut?.(r.sk);
        // Said only when that reason alone changed the verdict: a live stream
        // or a card already says "no" without anybody's help.
        if (row.providerBusy && resumeVerdict({ ...row, providerBusy: false }, ora) !== "no") {
          if (busyLogged.get(r.sk) !== r.id) {
            busyLogged.set(r.sk, r.id);
            console.log(`[ripresa] ${r.sk}: un invio per questa chat è ancora in coda sul provider, non lo rimando`);
          }
        } else if (row.lastTurnEnd && stoppedByPerson(row) && stopsLogged.get(r.sk) !== row.lastTurnEnd.atMs
          && resumeVerdict({ ...row, lastTurnEnd: null }, ora) !== "no") {
          stopsLogged.set(r.sk, row.lastTurnEnd.atMs);
          console.log(`[ripresa] ${r.sk}: il turno l'ha fermato l'utente, il messaggio resta senza risposta e non lo rimando`);
        }
        continue;
      }
      // A HOLD DEFERS THE CHATS IT WALLS, in every sweep: after a reload
      // mid-blackout the hold comes back from disk, and the boot resent every
      // cut Claude chat into it. Only its own provider's: a Codex chat is not
      // held by the Claude API being down. Said once per row and hold kind.
      const holdKey = providerHoldKey(topic.provider || ctx.defaultProvider?.() || "claude-code");
      const hold = holdKey ? providerHold(ora, holdKey) : null;
      if (hold && heldLogged.get(r.sk) !== `${r.id}:${hold.window}`) console.log(`[ripresa] ${r.sk}: rinviato, ${hold.reason}`);
      if (hold) { heldLogged.set(r.sk, `${r.id}:${hold.window}`); continue; }
      // A 429 FROM THE REQUEST LIMIT IS A HOLD OF THE PROVIDER (card 62f299be).
      // Resending the message into a wall that still stands copies it into the
      // chat on every sweep and spends an attempt each time (228 copies in 24 h
      // on 04/12, then «Ripresa automatica sospesa»). A free probe says when the
      // wall is down; until then the chat waits untouched and the sweep is not
      // counted. Placed before the notice the "unanswered" path writes.
      // The probe reads the Claude accounts only: a chat the usage fallback
      // moved to another provider is not walled by a spent Claude plan.
      if (verdict !== "capped" && holdKey === "claude" && ctx.rateLimitFree && cutByRateLimit(blocks, r.ruolo, row.lastTurnEnd, row.timestampMs)) {
        let free: boolean | null = null;
        try { free = await ctx.rateLimitFree(); } catch { /* an unreadable probe decides nothing */ }
        if (free === false) {
          if (heldLogged.get(r.sk) !== `${r.id}:rate-limit`) console.log(`[ripresa] ${r.sk}: limite di richieste ancora saturo, aspetto senza rimandare`);
          heldLogged.set(r.sk, `${r.id}:rate-limit`);
          continue;
        }
      }
      // PROJECT PAUSE (quota brake): a resume is an automatic turn, so it does
      // not start while the project of the chat is paused. Not lost: it is
      // parked under the project and re-judged for THIS chat when "Continua"
      // closes the pause (`fireProjectResumed`). The parking lives in memory;
      // after a real restart it is rebuilt by the next sweep (the boot one or
      // the periodic one, lib/resume-sweep-clock.ts), which finds the pause
      // still on and parks again. A pause that closed while the server was
      // down needs nothing: the boot sweep sees an open project and resumes.
      // Placed before the notice and the trace below: a held chat is left
      // exactly as the cut left it. The cap notice (no turn) is not held.
      if (verdict !== "capped" && holdForPause(ctx, router, ceilings, r.sk, topic.id)) continue;
      // A person's message that predates this process lived through a restart:
      // the fallback evidence for their notices when no cause is known. Unless
      // a turn ended for it after the boot: then its answer started after the
      // restart, and the restart is not what left it unanswered. Never used
      // for an answer row, whose cut says what cut it.
      const endedSinceBoot = !!row.lastTurnEnd && row.lastTurnEnd.atMs >= Math.max(bootedAtMs, row.timestampMs);
      const restartLeftItUnanswered = row.timestampMs < bootedAtMs && !endedSinceBoot;
      // The recorded end speaks for this message only if it came after it.
      const ownEnd = row.lastTurnEnd && row.lastTurnEnd.atMs >= row.timestampMs ? row.lastTurnEnd.info : null;
      let resendRowId = r.id;
      let rowBlocks: ContentBlock[] = blocks ?? [];
      let fresh: { topicId: string; text: string } | undefined;
      if (verdict === "unanswered") {
        // RESUME-02: the explanation goes in the thread FIRST. The notice has
        // the boot's own shape, parented to the person's row, and it becomes
        // the row the resend is traced on: the next sweep counts this chain
        // like any other, and a second boot does not resend it again.
        const text = unansweredNotice({ restarted: restartLeftItUnanswered, lastEnd: ownEnd });
        try {
          insertRestartNotification(ctx.db as unknown as PartialSweepDb, r.sk, { text });
        } catch (err) {
          console.warn(`[ripresa] ${r.sk}: messaggio senza risposta, ma non riesco a scrivere il cartello, lo salto:`, err);
          continue;
        }
        const notice = ctx.db.query(
          `SELECT id, blocks FROM messages WHERE session_key = ? ORDER BY sort_order DESC, rowid DESC LIMIT 1`,
        ).get(r.sk) as { id: string; blocks: unknown } | undefined;
        if (!notice || notice.id === r.id) continue;
        try { rowBlocks = JSON.parse(decodeCol(notice.blocks) ?? "[]") as ContentBlock[]; } catch { rowBlocks = []; }
        resendRowId = notice.id;
        if (topic.id) fresh = { topicId: topic.id, text };
        console.log(`[ripresa] ${r.sk}: messaggio dell'utente senza risposta da ${Math.round((ora - Date.parse(r.ts)) / 60_000)} min, cartello scritto, lo rimando`);
        verdict = "resend";
      }
      // THE CAP IS SAID, NOT SUFFERED. The row is an interruption of ours and
      // the chain has had its resends: stopping here in silence would leave
      // the chat under a notice promising it resumes on its own, which is the
      // one lie this file exists to remove. The notice goes in the thread with
      // the same shape as the boot's own (⚠️, error block only), so the client
      // shows the amber banner and "Riprova"; and being the last row, and not  allow-italian: button label
      // an interruption text, it is what stops the next boot from resuming
      // this chain again. Written once: the boot after finds it and says "no".
      if (verdict === "capped") {
        try {
          const cut = lastInterruption(blocks);
          const text = r.ruolo === "user"
            ? resumeCapNotice({ restarted: restartLeftItUnanswered, cause: ownEnd?.cause })
            // An answer row carries its cut: the block's cause, or a restart
            // notice's text (the boot sweep writes a hard kill's with no cause).
            : resumeCapNotice({ restarted: isRestartNotice(cut?.text), cause: cut?.cause });
          const id = insertRestartNotification(ctx.db as unknown as PartialSweepDb, r.sk, { text });
          // The chat's last word, and nothing starts after it: an open window
          // has no other way to learn of it.
          if (topic.id) ctx.broadcast?.(restartNotificationFrame(topic.id, r.sk, id, text));
          noteCardThread(ctx.db, topic.id, text);
          console.warn(`[ripresa] ${r.sk}: ripreso gia' ${attempts} volte su questo messaggio, mi fermo e lo scrivo in chat`);
        } catch (err) {
          console.warn(`[ripresa] ${r.sk}: tetto raggiunto ma non riesco a scriverlo in chat:`, err);
        }
        ctx.abandonCut?.(r.sk);
        continue;
      }
      // Il messaggio da rimandare è l'ultimo dell'utente: è ciò che farebbe il
      // bottone «Riprova» (`handleRetry`, ChatPane), e la stessa cosa fatta
      // senza aspettare che qualcuno se ne accorga.
      const messaggio = continuation
        ? restartContinuationNote(ctx.backgroundCommands?.(r.sk) ?? [], continuationByError ? "error" : "restart")
        : (decodeCol(lastUser.content) ?? "").trim();
      if (!messaggio) continue;
      if (continuation) console.log(`[ripresa] ${r.sk}: ${continuationByError ? "un errore" : "il riavvio"} ha tagliato un turno che aveva già lavorato, lo continuo con la nota invece di rimandare la domanda`);
      candidati.push({ sessionKey: r.sk, messaggio, idTurno: resendRowId, blocks: rowBlocks, chain: nextResend(chain, blocks, row.timestampMs), fresh });
    }
  } catch (err) {
    console.warn("[ripresa] non riesco a cercare i turni interrotti:", err);
    ctx.decided?.([]);
    return;
  }
  ctx.decided?.(candidati.map((c) => c.sessionKey));
  if (candidati.length === 0) return;
  console.log(`[ripresa] ${candidati.length} turno/i interrotto/i da riprendere`);
  // ONE RESEND DOES NOT WAIT FOR THE ONE BEFORE IT.
  //
  // This was a `for` that awaited the answer (up to a minute) and then DRAINED
  // the stream, which is a whole turn: fifteen minutes of ceiling. Candidate
  // N+1 did not start until turn N had finished, while the notice on every one
  // of those chats reads "Riprendo da solo: non serve che tu faccia niente" allow-italian: quoted notice text
  // (lib/cancelled-notice.ts). True for the first, a lie for the rest, and the
  // same SIGTERM kills them all together. Each resend is independent (its own
  // session, its own row, its own trace), so they go at once and the boot chain
  // is as long as the slowest one instead of their sum.
  await Promise.all(candidati.map((c) => resumeOne(c)));

  /** After a wait in line: nothing was written or closed in the chat meanwhile. */
  function stillOwed(c: (typeof candidati)[number]): boolean {
    const last = ctx.db.query(
      `SELECT id FROM messages WHERE session_key = ? AND ${NOT_STEERED_ROW} ORDER BY rowid DESC LIMIT 1`,
    ).get(c.sessionKey) as { id: string } | null;
    const topic = ctx.getTopicBySessionKey(c.sessionKey);
    return last?.id === c.idTurno && !!topic && !topic.archived && !holdForPause(ctx, router, ceilings, c.sessionKey, topic.id);
  }

  async function resumeOne(c: (typeof candidati)[number]): Promise<void> {
    // THE MACHINE CEILING, before the trace: a resume still in line spends no
    // attempt, so a restart while it waits resumes it again.
    if (turnSlots().wouldWait(c.sessionKey)) {
      // The boot hold goes first: whoever writes in this chat meanwhile starts at once.
      ctx.resendStarted?.(c.sessionKey);
      queuedResumes.add(c.sessionKey);
      try { await turnSlots().admit(c.sessionKey, "boot-resume"); }
      finally { queuedResumes.delete(c.sessionKey); }
      if (!stillOwed(c)) return;
    } else {
      await turnSlots().admit(c.sessionKey, "boot-resume");
    }
    // LA TRACCIA PRIMA DEL LAVORO. Se il rimando fallisce a metà — o il server
    // muore di nuovo mentre lo fa — la traccia c'è comunque, e il boot dopo non
    // lo riprende una seconda volta. Al contrario si costruirebbe un ciclo che
    // brucia token da solo, che è l'unico modo in cui questa funzione può fare
    // più danno del guasto che cura.
    //
    // The trace carries the resend NUMBER, and so does the banner the route
    // pushes on the answer, for the chat to read. The count the next sweep
    // reads is `resend_counts` (lib/resend-count.ts), written in the same
    // transaction: a trace whose count were lost would let that sweep resend
    // from the count before it.
    try {
      const conTraccia: ContentBlock[] = [...c.blocks, { kind: "ripreso", attempt: c.chain.attempts }];
      ctx.db.transaction(() => {
        ctx.db.prepare(`UPDATE messages SET blocks = ? WHERE id = ?`)
          .run(encodeCol(JSON.stringify(conTraccia)) ?? null, c.idTurno);
        recordResend(ctx.db, c.sessionKey, c.chain);
      })();
      // With its trace, as the row now is, and before the resend's own frames:
      // after them it would land under the answer's live bubble.
      if (c.fresh) ctx.broadcast?.(restartNotificationFrame(c.fresh.topicId, c.sessionKey, c.idTurno, c.fresh.text, conTraccia));
    } catch (err) {
      console.warn(`[ripresa] ${c.sessionKey}: non riesco a segnare il turno, lo salto:`, err);
      return;
    }
    // The instant before the resend, so afterwards we can tell whether
    // anything was born of it.
    const beforeResend = new Date().toISOString();
    // ONE LINE BEFORE THE CALL, and it is not decoration. On 2026-08-29 the log
    // went from "N turni da riprendere" straight to silence, and that silence  allow-italian: quoted log line
    // could mean two different things: the loop never reached the route, or the
    // route never came back. Reading the log could not tell them apart, so the
    // hunt had to start from the source. With this line the next occurrence
    // says which of the two it is, before anyone opens an editor.
    console.log(`[ripresa] ${c.sessionKey}: rimando il messaggio alla route della chat (attempt ${c.chain.attempts} di ${MAX_RESUME_ATTEMPTS})`);
    let resumed = false;
    try {
      const url = new URL("http://localhost/api/chat");
      const body = JSON.stringify({
        sessionKey: c.sessionKey,
        messages: [{ role: "user", content: c.messaggio }],
        ripresa: c.chain.attempts,
        // The key of the count: the route writes its copy of the message on it.
        resendOf: c.chain.messageId,
      });
      const answered = await withDeadline(
        Promise.resolve(router(
          new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body }),
          url, "/api/chat", "POST",
        )),
        responseCeilingMs,
      );
      ctx.resendStarted?.(c.sessionKey);
      // THE ROUTE NEVER ANSWERED. This is the measured failure, and the only
      // thing that makes it survivable is that we say so and move on: the next
      // candidate still gets its resend, and the boot chain still finishes.
      if (answered === EXPIRED) {
        console.warn(
          `[ripresa] ${c.sessionKey}: la route non ha risposto entro ${responseCeilingMs} ms, smetto di aspettarla: il turno NON è ripreso`,
        );
        return;
      }
      const resp = answered;
      // THE STATUS GETS READ, or "resumed" is a word and not a fact.
      //
      // Before, the body was drained and success declared whatever came back: a
      // 400 and a working turn left the identical log line. On 2026-08-29, on
      // topic:0299ac2d, the resume wrote its trace, said "turno ripreso" and
      // NOTHING appeared in the chat - zero rows after that boot, while four
      // other sessions were writing normally. The cause cannot be reconstructed
      // afterwards, because the one piece of evidence that would settle it -
      // what the route answered - was read by nobody.
      if (!resp || !resp.ok) {
        console.warn(
          `[ripresa] ${c.sessionKey}: la route ha rifiutato il rimando (HTTP ${resp?.status ?? "nessuna risposta"}), il turno NON è ripreso`,
        );
        // A refusal the route will give again (no engine, a routing it cannot
        // do, the chat not the machine's to turn): the resume gives up for good.
        // Only another turn holding the chat passes. A native sub-agent's cut
        // turn then gets its one result, `failed` with the route's reason;
        // without it the child stayed `running` for the 24-hour window.
        const refusal = resp ? await resp.json().catch(() => null) as { error?: unknown; code?: unknown } | null : null;
        if (resp && refusal?.code !== "stream_in_flight") {
          const reason = typeof refusal?.error === "string" ? refusal.error : `HTTP ${resp.status}`;
          ctx.abandonCut?.(c.sessionKey, `the resume was refused: ${reason}`);
        }
        return;
      }
      // Lo stream si consuma fino in fondo: la route finalizza la riga quando
      // il turno finisce, non quando parte.
      if (resp.body) {
        const reader = resp.body.getReader();
        const drained = await withDeadline((async () => {
          while (true) { const { done } = await reader.read(); if (done) break; }
        })(), streamCeilingMs);
        // A stream that never ends is the same stop as above, one step later.
        // The reader is deliberately NOT cancelled: cancelling the body is how
        // the route learns the caller left, and the turn we are trying to save
        // would die of it. We stop looking; the drain finishes on its own.
        if (drained === EXPIRED) {
          console.warn(
            `[ripresa] ${c.sessionKey}: lo stream non è finito entro ${streamCeilingMs} ms, smetto di guardarlo: il turno può essere vivo, ma non lo dichiaro ripreso`,
          );
          return;
        }
      }
      // AND A 200 IS NOT ENOUGH EITHER. The route can answer and then end the
      // turn without depositing a row, which is exactly the measured case. So
      // the session is asked whether it gained a message, and the answer is
      // said out loud when it did not.
      const gained = ctx.db.prepare(
        `SELECT COUNT(*) AS n FROM messages WHERE session_key = ? AND timestamp > ?`,
      ).get(c.sessionKey, beforeResend) as { n: number } | undefined;
      if (!gained?.n) {
        console.warn(
          `[ripresa] ${c.sessionKey}: la route ha risposto ${resp.status} ma la sessione non ha guadagnato nessun messaggio: il turno NON è ripreso`,
        );
        return;
      }
      console.log(`[ripresa] ${c.sessionKey}: turno ripreso`);
      resumed = true;
    } catch (err) {
      console.warn(`[ripresa] ${c.sessionKey}: la ripresa non è riuscita:`, err);
    } finally {
      ctx.resendStarted?.(c.sessionKey);
      // A resend with no answer has no end to reload the traced row; a fresh notice went out traced (card edf3c4db).
      const topic = !resumed && !c.fresh ? ctx.getTopicBySessionKey(c.sessionKey) : null;
      if (topic?.id) ctx.broadcast?.(threadChangedFrame({ ...topic, id: topic.id }, c.sessionKey));
    }
  }
}
