/**
 * KEEPING A TURN INSIDE THE MODEL'S WINDOW, from the three places it is
 * decided: before sending, after a refusal, after a round that went well.
 *
 * `compaction.ts` knows HOW to make a conversation lighter. This file knows
 * WHEN, and what to tell whoever is watching: it is the policy layer, and it
 * was worth its own file because the three moments only make sense together.
 *
 *  · BEFORE SENDING (`compactIfNeeded`) the threshold is checked, and it is
 *    checked against a MEASURED characters-per-token ratio rather than an
 *    assumed one;
 *  · AFTER A 400 (`recoverFromFullContext`) the exact count the API just
 *    stated is used to correct the estimate, the history is recompacted
 *    against the real ceiling, and the round is redone;
 *  · AFTER A GOOD ROUND (`calibrateFrom`) the prompt the API says it counted
 *    updates the ratio, which is the part that AVOIDS the 400 rather than
 *    repairing it.
 *
 * Card 18bdf214: two topics died of a full context and stayed dead for hours,
 * because the first of those three existed and the other two did not.
 */

import type { AgentMessage } from "./agent-loop";
import type { PersonWord } from "./compaction-user-words";
import type { StreamHandler } from "../types";
import {
  COMPACT_AT, COMPACT_AT_UNMEASURED, COMPACT_TO,
  needsCompaction, compact, compactionThresholds, charsPerTokenFrom, promptTooLong, stripAllImages, estimateImageTokensTotal,
} from "./compaction";
import { CODING_TOOLS as DEFAULT_TOOLS } from "./tools";
import { ApiHttpError } from "./retry";

/**
 * How many times a turn may save itself from a "prompt is too long" by
 * compacting again.
 *
 * Two, not one: the first recompaction works on the freshly corrected
 * calibration and usually suffices; the second covers the case where the cut
 * did not reach the target on the first go. Beyond that the weight is not
 * where we are looking for it, and insisting means spinning, one network round
 * at a time.
 */
export const MAX_COMPACT_RECOVERY_ATTEMPTS = 2;

/**
 * HOW MANY CHARACTERS MAKE A TOKEN IN THIS CONVERSATION, measured.
 *
 * Mutable and owned by the SESSION, not by the turn: living inside a turn,
 * every turn would restart from the assumed 4, and the turn that dies of a
 * full context is precisely the FIRST round, the one the assumed 4 had
 * declared harmless.
 */
export interface Calibration { charsPerToken: number; calibrated: boolean }

/** How many recompactions this turn has already spent. */
export interface RecoveryState { attempts: number }

/**
 * The notice for when compacting is not enough any more.
 *
 * Giving up has to be readable too: `API 400: {"type":"error"...}` sends the
 * reader hunting for a network fault that is not there, and does not say the
 * one useful thing: that the conversation has run out of room, and that they
 * can open a new one or pick a model with a wider window.
 */
export function contextFullMessage(measured: { tokens: number; max: number }, attempts: number): string {
  return (
    `Contesto pieno: la conversazione non entra nella finestra del modello ` // allow-italian: user-facing chat text, the UI is in Italian
    + `(${measured.tokens} token contro un tetto di ${measured.max}) nemmeno dopo ` // allow-italian: user-facing chat text, the UI is in Italian
    + `${attempts} compattazione/i. Apri una chat nuova per ripartire leggero, ` // allow-italian: user-facing chat text, the UI is in Italian
    + `oppure scegli un modello con la finestra lunga.` // allow-italian: user-facing chat text, the UI is in Italian
  );
}

/**
 * Lightens the history IN PLACE when it is close to the ceiling.
 *
 * In place because `history` is the session's memory and the caller holds the
 * same array: handing it a new one would leave the compaction inside this
 * turn and let the next one start heavy again.
 */
export function compactIfNeeded(ctx: {
  history: AgentMessage[];
  windowTokens: number;
  overheadChars: number;
  calibration: Calibration;
  /** The chat's absolute ceiling in tokens (`compactionThresholds`); absent = the window's own. */
  capTokens?: number | null;
  personWords?: readonly PersonWord[];
  sessionId?: string;
  handler: Pick<StreamHandler, "onCompaction">;
}): boolean {
  const { history, windowTokens, overheadChars, calibration } = ctx;
  const { compactAt, compactTo } = compactionThresholds(windowTokens, { calibrated: calibration.calibrated, capTokens: ctx.capTokens });
  if (!needsCompaction(history, windowTokens, overheadChars, calibration.charsPerToken, compactAt)) return false;
  const windowAt = calibration.calibrated ? COMPACT_AT : COMPACT_AT_UNMEASURED;
  // `cap=` names the compactions the ceiling caused, which is what its
  // measurement counts; a window compaction prints none, and neither does one
  // the window would have made anyway (a chat already past its own trigger).
  // Read before the history is replaced: afterwards it is under both.
  const capped = compactAt < windowAt && !needsCompaction(history, windowTokens, overheadChars, calibration.charsPerToken, windowAt);
  const c = compact(history, { windowTokens, overheadChars, charsPerToken: calibration.charsPerToken, compactAt, compactTo, clipAt: windowAt, personWords: ctx.personWords });
  if (c.after >= c.before) return false;
  history.length = 0;
  history.push(...c.messages);
  console.log(
    `[native] contesto compattato: at=${new Date().toISOString()} session_key=${ctx.sessionId ?? "unknown"} `
    + `pre_tokens=${c.before} post_tokens=${c.after}${capped ? ` cap=${ctx.capTokens}` : ""} (~${c.before} → ~${c.after} token stimati)`,
  ); // allow-italian: server log, not UI
  ctx.handler.onCompaction?.({ trigger: "auto", preTokens: c.before, postTokens: c.after });
  return true;
}

/**
 * "PROMPT IS TOO LONG" IS NOT A FAILURE: IT IS A MEASUREMENT.
 *
 * It is the only error that carries the EXACT count of a payload we sent
 * ourselves, and it is also the only one that, left alone, kills the chat for
 * good: `classifyFailure` rules 400s as "give-up" (rightly so, resending the
 * same request would earn the same error), the in-memory history stays
 * identical, and EVERY later send repeats that same 400. Measured on two
 * topics (card 18bdf214): dead for hours, with a "provider error" in the chat
 * that says nothing.
 *
 * Returning normally means "recompacted, redo the round". Anything that is not
 * a full context, or a full context we can no longer do anything about, is
 * THROWN: this function never swallows an error it did not resolve.
 */
export function recoverFromFullContext(err: unknown, ctx: {
  history: AgentMessage[];
  windowTokens: number;
  overheadChars: number;
  /** The characters we had sent: half of the ratio the API just completed. */
  sentChars: number;
  calibration: Calibration;
  personWords?: readonly PersonWord[];
  sessionId?: string;
  state: RecoveryState;
  aborted: boolean;
  handler: Pick<StreamHandler, "onCompaction" | "onRetry">;
}): void {
  const detail = err instanceof Error ? err.message : String(err);
  const tooLong = promptTooLong(detail);
  if (!tooLong || ctx.aborted) throw err;
  if (ctx.state.attempts >= MAX_COMPACT_RECOVERY_ATTEMPTS) throw new Error(contextFullMessage(tooLong, ctx.state.attempts));
  ctx.state.attempts++;

  if (ctx.sentChars > 0) {
    ctx.calibration.charsPerToken = charsPerTokenFrom(ctx.sentChars, tooLong.tokens);
    ctx.calibration.calibrated = true;
  }
  const c = compact(ctx.history, {
    windowTokens: Math.min(ctx.windowTokens, tooLong.max),
    overheadChars: ctx.overheadChars,
    charsPerToken: ctx.calibration.charsPerToken,
    compactAt: ctx.calibration.calibrated ? COMPACT_AT : COMPACT_AT_UNMEASURED,
    compactTo: COMPACT_TO,
    personWords: ctx.personWords,
  });
  // Nothing was freed: insisting is spinning, and whoever is reading has a
  // right to know the road has ended and what they can do about it.
  if (c.after >= c.before) throw new Error(contextFullMessage(tooLong, ctx.state.attempts));
  ctx.history.length = 0;
  ctx.history.push(...c.messages);
  console.log(
    `[native] prompt troppo lungo (${tooLong.tokens} > ${tooLong.max}): at=${new Date().toISOString()} session_key=${ctx.sessionId ?? "unknown"} ` // allow-italian: server log, not UI
    + `pre_tokens=${c.before} post_tokens=${c.after}, `
    + `ricalibrato a ${ctx.calibration.charsPerToken.toFixed(2)} char/token, ` // allow-italian: server log, not UI
    + `compattato ~${c.before} → ~${c.after}, rifaccio il giro`, // allow-italian: server log, not UI
  );
  // TWO NOTICES, because they are two different things: `onCompaction` leaves
  // the permanent divider in the transcript, `onRetry` is the live line that
  // tells whoever is watching WHY nothing is moving right now. Without the
  // second, a recompaction is a hole of silence mid-turn.
  ctx.handler.onCompaction?.({ trigger: "auto", preTokens: c.before, postTokens: c.after });
  ctx.handler.onRetry?.({
    attempt: ctx.state.attempts,
    maxAttempts: MAX_COMPACT_RECOVERY_ATTEMPTS,
    delayMs: 0,
    reason: "contesto pieno: compatto e riprovo", // allow-italian: user-facing chat text, the UI is in Italian
  });
}

/** Matches a 400 whose message names an image, from a media-type mismatch. */
const IMAGE_MISMATCH = /\bimage\b/i;

/**
 * THE FAILURE `recoverFromFullContext` DOES NOT KNOW ABOUT: too many BYTES in
 * the request body (413), or a mislabelled image the API refuses by NAME
 * (400, "specified using image/png ... appears to be image/jpeg").
 *
 * Neither is in `TRANSIENT_STATUSES`, so `classifyFailure` calls both
 * "give-up" and rethrows unchanged: with the history untouched, the very next
 * round sends the identical oversized or mislabelled request and fails the
 * same way, forever. Measured: 13 reads of Darkroom PNGs reached 31.6 MB,
 * 14 reached 34.5 MB and got a flat 413; a `v47.png` that is really JPEG
 * bytes got a 400 naming the mismatch on every retry.
 *
 * The only sound recovery once the request has ALREADY been rejected is to
 * stop being selective: strip every image from the history (captions stay)
 * and retry the round exactly once. `normalizeImage` (`image-normalize.ts`)
 * and `enforceImageHistoryBudget` exist to keep this from firing in the
 * ordinary case; this is the backstop for what slips past both — an image
 * `sips` cannot resize, or a media type the API rejects for a reason the
 * normalizer did not anticipate.
 *
 * Returning normally means "images stripped, redo the round". Anything that
 * is not a 413 or an image-naming 400, or a turn that already stripped once,
 * is THROWN.
 */
export function recoverFromImageFailure(err: unknown, ctx: {
  history: AgentMessage[];
  state: RecoveryState & { imagesStripped?: boolean };
  aborted: boolean;
  handler: Pick<StreamHandler, "onRetry">;
}): void {
  if (ctx.aborted || ctx.state.imagesStripped) throw err;
  const isOversized = err instanceof ApiHttpError && err.status === 413;
  const namesAnImage = err instanceof ApiHttpError && err.status === 400 && IMAGE_MISMATCH.test(err.message);
  if (!isOversized && !namesAnImage) throw err;

  ctx.state.imagesStripped = true;
  // A copy: with nothing to strip the same array comes back, and clearing it would empty the conversation.
  const stripped = [...stripAllImages(ctx.history)];
  ctx.history.length = 0;
  ctx.history.push(...stripped);
  console.log(`[native] immagine rifiutata dall'API (${(err as ApiHttpError).status}): tolte tutte le immagini dalla storia, rifaccio il giro`); // allow-italian: server log, not UI
  ctx.handler.onRetry?.({
    attempt: 1,
    maxAttempts: 1,
    delayMs: 0,
    reason: "immagine rifiutata dall'API: tolgo le immagini e riprovo", // allow-italian: user-facing chat text, the UI is in Italian
  });
}

/**
 * THE CALIBRATION IS ALSO TAKEN FROM THE ROUNDS THAT GO WELL, and this is the
 * part that AVOIDS the 400 instead of repairing it.
 *
 * The real prompt is `input + cacheRead + cacheWrite`: the API counts the
 * tokens read from cache and the ones written separately, but they all sit in
 * the same window. Compared with the characters we had sent, it gives how many
 * characters make a token IN THIS conversation, which on agent content (JSON,
 * diffs, source) is ~2 rather than the assumed 4.
 *
 * IMAGES ARE BACKED OUT FIRST (RT-11 finding #6). `sentChars` comes from
 * `estimateChars`, which already SKIPS image blocks entirely — but
 * `promptTokens` is the API's real total, INCLUDING whatever it actually
 * charged for the images. Dividing chars-without-images by tokens-with-images
 * understates the true chars/token ratio, which then overstates every later
 * TEXT-only estimate — on top of `estimateTokens` separately adding its own
 * image-token estimate. Two additions for one cost. Subtracting the same
 * per-image formula `estimateTokens` uses keeps the calibration text-only,
 * matching what `sentChars` actually measured.
 */
export function calibrateFrom(
  calibration: Calibration,
  sentChars: number,
  usage: { input: number; cacheRead: number; cacheWrite: number },
  history: AgentMessage[],
): void {
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const textTokens = promptTokens - estimateImageTokensTotal(history);
  if (textTokens > 0 && sentChars > 0) {
    calibration.charsPerToken = charsPerTokenFrom(sentChars, textTokens);
    calibration.calibrated = true;
  }
}

/**
 * The characters of a request that are NOT in the messages: the system prompt
 * and the tool schemas.
 *
 * They travel with EVERY request and count in the same window: with the MCP
 * fleet mounted the schemas alone are tens of thousands of tokens. Left out,
 * the estimate said "you fit" to requests the API refused.
 *
 * The identity line is passed in rather than imported: it belongs to the turn
 * loop, and importing it here would close a cycle between the two files.
 */
export function overheadCharsFor(
  opts: { tools?: () => unknown[]; system?: string },
  identity: string,
): number {
  // A deferred tool is sent but kept out of the context until loaded.
  const tools = (opts.tools?.() ?? DEFAULT_TOOLS).filter((t) => (t as { defer_loading?: boolean })?.defer_loading !== true);
  return identity.length
    + (opts.system?.length ?? 0)
    + (tools.length > 0 ? JSON.stringify(tools).length : 0);
}
