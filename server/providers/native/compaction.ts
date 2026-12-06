/**
 * Cosa succede quando la conversazione non ci sta più nella finestra.
 *
 * IL PROBLEMA, in concreto. Ogni giro del loop rimanda TUTTA la storia: il
 * turno cresce, e un agente che lavora davvero — legge cinque file, esegue dei
 * test, guarda l'output — arriva a centinaia di migliaia di token in una
 * sessione sola. Arrivato al tetto l'API risponde 400 e il turno muore, con il
 * lavoro fatto fin lì buttato. Le CLI compattavano da sole; togliendo la CLI,
 * questo è il pezzo che manca.
 *
 * COSA SI BUTTA, ed è tutta la decisione. Non i messaggi più vecchi in blocco:
 * il primo messaggio dell'utente è la RICHIESTA, e perderla trasforma l'agente
 * in uno che lavora senza sapere perché. Si buttano invece i RISULTATI DEI
 * TOOL vecchi, che sono il 90% del peso e il 10% del significato — il contenuto
 * di un file letto venti giri fa non serve più, mentre serve sapere che è stato
 * letto e cosa se n'è concluso.
 *
 * QUINDI: si tiene la richiesta iniziale, si tiene la coda recente per intero,
 * e in mezzo i risultati dei tool diventano un segnaposto. La forma della
 * conversazione resta valida — ogni `tool_use` ha ancora il suo `tool_result`,
 * che l'API pretende — ma smette di pesare.
 *
 * PERCHÉ NON SI CHIEDE AL MODELLO DI RIASSUMERE, che è l'altra strada
 * possibile: costa un turno intero (tempo e token) proprio nel momento in cui
 * si sta finendo il budget, e introduce un punto in cui il riassunto può
 * mentire. Buttare i risultati dei tool è deterministico, istantaneo e non
 * inventa niente. Se un domani servisse il riassunto, questo file è il posto.
 *
 * ── WHAT THIS FILE GOT WRONG, measured on the live database (card 18bdf214) ──
 * Two topics stopped answering for good: every send came back
 * `prompt is too long: 1000176 tokens > 1000000 maximum`. The compaction had
 * NOT been skipped: `compaction_markers` holds its own receipt for one of
 * them, `pre=1115713 → post=480494`. It ran, it reported success, and the
 * request it produced was still twice the ceiling. Two defects, and both of
 * them are in here:
 *
 *   1. ONLY THE RESULTS WERE LIGHTENED. After compacting, 77% of what was left
 *      sat in the `tool_use` INPUTS: the arguments of a write, the body of an
 *      edit. 1.53 MB of the 1.98 MB payload, untouched, because nobody had
 *      looked at what was heavy AFTER the results were gone.
 *   2. FOUR CHARACTERS PER TOKEN IS AN ASSUMPTION, and on this content it was
 *      out by a factor of two. The threshold was being read off a number that
 *      was not the real one, so "we fit" meant nothing.
 *
 * The answers are below: the arguments are lightened like the results; what is
 * left over is CUT, so a compaction can no longer end with "still too big";
 * and the characters-per-token ratio stops being assumed and gets CALIBRATED
 * on what the API says it counted — a successful round reports its own prompt
 * size, and even the 400 carries the exact number.
 */

import type { Block, AgentMessage } from "./agent-loop";
import { contextWindowFor } from "../../../shared/context-window";
import { imageShapeFromBuffer } from "../../services/image-shape";
import { pathFromImageCaption } from "./image-normalize";

/**
 * How much of the window may be used before compacting.
 *
 * The uncalibrated estimate stays at 0.75, not 0.95: before the first API
 * count, the token estimate can be wrong, and the margin covers that error
 * plus the response still to come. After a real API count calibrates the
 * estimate, it can safely use 0.85. On 11/10, 182 compactions cut only 15% on
 * average (168k to 138k), and chat 18b232ac compacted five times in 20 minutes.
 */
export const COMPACT_AT = 0.85;
export const COMPACT_AT_UNMEASURED = 0.75;

/**
 * Where compaction brings the conversation back to: BELOW the threshold, not
 * at it.
 *
 * Target equal to the threshold means no headroom: the history came out at
 * 149.6k on a 150k threshold and the next round compacted again. On
 * topic:64095902 (08/10), 68 compactions in 34 hours left 40 histories at
 * >=145k, including four compactions in seven minutes. Each changed the
 * request prefix, so the prompt cache never held; the 20% gap then bought a
 * few rounds before the next rewrite. The 11/10 measurement found 182
 * compactions with a 15% average cut; five rewrote about 115k tokens each on
 * chat 18b232ac, whose four turns read 6.3M cache tokens and wrote 1.21M.
 * The new 0.40 target leaves about 90k tokens of headroom in a 200k window.
 */
export const COMPACT_TO = 0.40;

/**
 * The trigger and the target of one compaction, as fractions of the window,
 * with an absolute ceiling in tokens applied when the chat has one.
 *
 * WHY AN ABSOLUTE CEILING. Both constants above are fractions of the window,
 * and on a 1M window they mean compacting at 850k and coming back to 400k.
 * Measured on the chats of the always-on agents (27/11, 10,046 calls in 46
 * hours): 183k tokens per call on average, p90 349k, max 636k, and not one
 * compaction. A request that long costs more per call and is answered worse:
 * what the person said in the last few turns is a thin slice of it, and those
 * chats were losing exactly that. `capTokens` (per agent, `agent-engine.json`)
 * makes the compaction fire there instead.
 *
 * ONLY EVER LOWER. A ceiling above the window's own trigger changes nothing:
 * that trigger is what keeps the request under the API limit, and a
 * configuration must not be able to push it past. The target keeps the ratio
 * the window already uses (`COMPACT_TO / COMPACT_AT`, about 47%).
 *
 * The target includes the system prompt and the tool schemas, and the recent
 * tail is never cut, so a heavy tail can leave the history above it. That is
 * why the loop applies the ceiling only when a turn starts (`agent-loop.ts`):
 * once per turn at most, with the person's message safe at the end.
 */
export function compactionThresholds(
  windowTokens: number,
  opts: { calibrated: boolean; capTokens?: number | null },
): { compactAt: number; compactTo: number } {
  const compactAt = opts.calibrated ? COMPACT_AT : COMPACT_AT_UNMEASURED;
  const cap = opts.capTokens;
  if (cap == null || !Number.isFinite(cap) || cap <= 0 || !(windowTokens > 0)) return { compactAt, compactTo: COMPACT_TO };
  const capAt = cap / windowTokens;
  if (capAt >= compactAt) return { compactAt, compactTo: COMPACT_TO };
  return { compactAt: capAt, compactTo: capAt * (COMPACT_TO / COMPACT_AT) };
}

/** Quanti messaggi in coda restano SEMPRE intatti. */
const KEEP_RECENT = 6;

/** Il testo che prende il posto di un risultato buttato. */
export const DROPPED = "[risultato rimosso per fare spazio: la conversazione era troppo lunga]"; // allow-italian: testo che legge il modello, non UI

function hasImageBlock(blocks: unknown[]): boolean {
  return blocks.some((b) => (b as { type?: string })?.type === "image");
}

/**
 * What replaces a pruned image: the path `read_file` / `browser_screenshot`
 * already wrote into the sibling text block, pulled back out of `read_file`'s
 * own caption (`imageCaption`), or a generic notice when no path can be
 * recovered.
 */
function pathFromCaption(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const plain = pathFromImageCaption(text);
  if (plain) return plain;
  // `browser_screenshot inline:true` does not write a prose caption: its
  // caption is the raw JSON the handler already produced (`{"path":...}`),
  // which the regex above never matches. Without this branch the path was
  // lost every time the block being pruned was exactly a screenshot.
  try {
    const parsed = JSON.parse(text) as { path?: unknown };
    return typeof parsed.path === "string" ? parsed.path : undefined;
  } catch {
    return undefined;
  }
}

function imagePlaceholder(blocks: unknown[]): string {
  const caption = blocks.find((b) => (b as { type?: string })?.type === "text") as { text?: string } | undefined;
  const path = pathFromCaption(caption?.text);
  return path ? `[immagine rimossa per fare spazio: ${path}]` : "[immagine rimossa per fare spazio]"; // allow-italian: testo che legge il modello, non UI
}

/**
 * How many characters we assume make a token until the API tells us better.
 *
 * Four is the usual rule of thumb on English prose. On what an agent actually
 * sends (JSON arguments, diffs, source, base64) it is out by up to a factor of
 * two, always in the dangerous direction: it says the conversation is half the
 * size it is. It stays as the STARTING value because it is right often enough,
 * and because the very first round of a session has nothing measured yet.
 */
export const DEFAULT_CHARS_PER_TOKEN = 4;

/**
 * The measured ratio never goes above the assumed one.
 *
 * Prose that really is 4.6 chars per token would let the estimate claim more
 * room than the assumption does, and being generous about the room left is the
 * exact mistake that killed those two chats. Below, on the other hand, we
 * follow the measurement all the way down: dense JSON at 1.9 is a fact.
 */
const MIN_CHARS_PER_TOKEN = 1;

/**
 * The ratio the API's own count implies, ready to hand to `estimateTokens`.
 *
 * `chars` must be the SAME number `estimateChars` produced for the payload
 * that was sent: it is a ratio between two measures of one request, so mixing
 * a char count from one place with a token count from another gives a number
 * that means nothing.
 */
export function charsPerTokenFrom(chars: number, realTokens: number): number {
  if (!Number.isFinite(chars) || !Number.isFinite(realTokens) || chars <= 0 || realTokens <= 0) {
    return DEFAULT_CHARS_PER_TOKEN;
  }
  return Math.min(DEFAULT_CHARS_PER_TOKEN, Math.max(MIN_CHARS_PER_TOKEN, chars / realTokens));
}

/**
 * The characters that reach the API, `overheadChars` (system + tool schemas)
 * included.
 *
 * COUNTED PER BLOCK, and one branch here is a bug that was paid for: a
 * `tool_result` whose content is an ARRAY of blocks (a browser screenshot, a
 * structured result) used to weigh ZERO, because only the string form was
 * counted. Whatever we do not count, the API counts anyway.
 */
export function estimateChars(messages: AgentMessage[], overheadChars = 0): number {
  let chars = overheadChars;
  for (const m of messages) {
    if (typeof m.content === "string") { chars += m.content.length; continue; }
    for (const b of m.content) {
      chars += (b.text?.length ?? 0) + (b.thinking?.length ?? 0);
      if (typeof b.content === "string") chars += b.content.length;
      else if (Array.isArray(b.content)) chars += charsOfNestedBlocks(b.content);
      else if (b.content != null) chars += JSON.stringify(b.content).length;
      if (b.input) chars += JSON.stringify(b.input).length;
    }
  }
  return chars;
}

/**
 * The text weight of a nested content array: a `tool_result` carrying an
 * image alongside its caption (`agent-loop.ts`'s `[{type:"text"},
 * {type:"image",...}]` shape).
 *
 * `image` blocks are SKIPPED here on purpose. Their `source.data` is base64,
 * not text, and `JSON.stringify`-ing it used to count every one of those
 * bytes as a character — a single screenshot could outweigh the rest of the
 * conversation in the estimate while costing the API a few hundred real
 * tokens. `estimateTokens` adds an image's real weight back afterwards, as a
 * fixed count per image instead of a character count that means nothing for
 * binary data.
 */
function charsOfNestedBlocks(blocks: unknown[]): number {
  let chars = 0;
  for (const b of blocks) {
    const block = b as { type?: string; text?: string };
    if (block?.type === "image") continue;
    chars += JSON.stringify(block).length;
  }
  return chars;
}

/**
 * How many base64 characters cover the 64 KB `imageShapeFromBuffer` reads:
 * decoding the WHOLE image just to read its header would mean base64-decoding
 * every megabyte of history on every round, for a number the header alone
 * already gives.
 */
const SHAPE_HEAD_B64_CHARS = Math.ceil((64 * 1024 / 3) * 4);

/**
 * Anthropic's own formula, from pixel dimensions: `ceil(w/28) * ceil(h/28)`.
 * The flat 1600-token guess this replaced was wrong in both directions (a
 * blank screenshot and a dense diagram at the same resolution cost the same
 * ballpark) and, worse, DOUBLE-COUNTED: `calibrateFrom` (`context-window.ts`)
 * already backs the real image cost out of the API's own token report before
 * calibrating the text ratio, so adding a second flat guess here inflated
 * every later estimate on top of that. Falls back to the flat guess only when
 * the bytes cannot be measured at all (RT-11 finding #6).
 */
const IMAGE_TOKEN_FALLBACK = 1600;

function estimateImageTokens(dataBase64: string): number {
  const head = dataBase64.length > SHAPE_HEAD_B64_CHARS ? dataBase64.slice(0, SHAPE_HEAD_B64_CHARS) : dataBase64;
  const shape = imageShapeFromBuffer(Buffer.from(head, "base64"));
  if (!shape) return IMAGE_TOKEN_FALLBACK;
  return Math.ceil(shape.width / 28) * Math.ceil(shape.height / 28);
}

/**
 * The real token cost of every `image` content block in the history, nested
 * inside `tool_result` arrays only (the one shape that produces them today).
 */
export function estimateImageTokensTotal(messages: AgentMessage[]): number {
  let tokens = 0;
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) {
      if (!Array.isArray(b.content)) continue;
      for (const sub of b.content as unknown[]) {
        const img = sub as { type?: string; source?: { data?: string } };
        if (img?.type === "image" && typeof img.source?.data === "string") tokens += estimateImageTokens(img.source.data);
      }
    }
  }
  return tokens;
}

/**
 * Una stima dei token, non un conteggio.
 *
 * Il conteggio vero richiede il tokenizer di Anthropic, che qui non abbiamo, o
 * una chiamata di rete per ogni controllo — inaccettabile a ogni giro del loop.
 *
 * `charsPerToken` IS THE CALIBRATION, and it is the difference between a
 * threshold and a guess: the caller passes back the ratio measured on the last
 * round (`charsPerTokenFrom`), so from the second round on this function is
 * reporting what the API counts rather than what we hoped.
 */
export function estimateTokens(
  messages: AgentMessage[],
  overheadChars = 0,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN,
): number {
  const ratio = charsPerToken > 0 ? charsPerToken : DEFAULT_CHARS_PER_TOKEN;
  const textTokens = Math.ceil(estimateChars(messages, overheadChars) / ratio);
  return textTokens + estimateImageTokensTotal(messages);
}

/**
 * Does the conversation need compacting?
 *
 * `overheadChars` IS THE WEIGHT THAT IS NOT IN THE MESSAGES: the system prompt
 * and the tool schemas travel with every request and count in the same
 * window. Left out, the estimate said "you fit" to a request the API refused:
 * with the MCP fleet mounted the schemas alone are tens of thousands of tokens.
 */
export function needsCompaction(
  messages: AgentMessage[],
  windowTokens: number,
  overheadChars = 0,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN,
  compactAt = COMPACT_AT_UNMEASURED,
): boolean {
  return estimateTokens(messages, overheadChars, charsPerToken) > windowTokens * compactAt;
}

/**
 * The token count the API reports when it refuses a prompt for being too long,
 * and the ceiling it measured it against. `null` when the error is anything
 * else.
 *
 * IT IS THE ONLY EXACT MEASUREMENT WE EVER GET of a payload we sent, and it
 * arrives precisely when we need it: the estimate that let this request through
 * can be corrected with it, on the spot, instead of being tuned by hand.
 */
export function promptTooLong(message: string): { tokens: number; max: number } | null {
  const m = /prompt is too long:\s*(\d+)\s*tokens?\s*>\s*(\d+)\s*maximum/i.exec(message);
  if (!m) return null;
  return { tokens: Number(m[1]), max: Number(m[2]) };
}

/**
 * How much of ONE tool result enters the history, head plus tail: about 12k
 * tokens. Of the same order as the CLI's own caps (2000 lines for a Read, 30k
 * chars for a shell) and small enough that one round cannot blow a 200k window
 * by itself: the calls per round are bounded by the output cap, and each one
 * is bounded here.
 */
export const RESULT_HEAD_CHARS = 40_000;
export const RESULT_TAIL_CHARS = 8_000;

/** How much of a recent result survives when the tail is the problem. */
const TAIL_RESULT_HEAD = 6_000;
const TAIL_RESULT_TAIL = 2_000;

/**
 * A tool result cut to head and tail, with a notice in between that says HOW
 * MUCH is missing and HOW to get it back.
 *
 * One function for two uses: the loop applies it to every result as it enters
 * the history (`agent-loop`), and the compaction applies it again, tighter,
 * to the tail when lightening the middle was not enough. Head AND tail, not
 * the head alone: the end of an output (the exit code, the real error, the
 * last lines of a test run) is often worth more than its beginning.
 */
export function clipToolResult(text: string, head: number, tail: number): string {
  if (text.length <= head + tail) return text;
  const cut = text.length - head - tail;
  return `${text.slice(0, head)}\n\n[... ${cut} chars omitted: read a slice with offset/limit or max_chars ...]\n\n${text.slice(-tail)}`;
}

/**
 * Alleggerisce la conversazione, restituendone una nuova.
 *
 * NON muta l'originale: chi chiama tiene la storia vera e decide se sostituirla.
 * Restituisce anche quanto si è risparmiato, perché una compattazione che non
 * libera niente è un'informazione (vuol dire che il peso sta altrove, nei
 * messaggi recenti, e allora il tetto arriverà lo stesso).
 */
export function compact(
  messages: AgentMessage[],
  opts?: {
    windowTokens?: number; overheadChars?: number; charsPerToken?: number; compactAt?: number; compactTo?: number;
    /** Where clipping the recent results starts, as a fraction of the window; defaults to `compactAt`. */
    clipAt?: number;
  },
): { messages: AgentMessage[]; before: number; after: number; droppedMessages: number } {
  const overhead = opts?.overheadChars ?? 0;
  const ratio = opts?.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
  const compactAt = opts?.compactAt ?? COMPACT_AT_UNMEASURED;
  const compactTo = opts?.compactTo ?? COMPACT_TO;
  const before = estimateTokens(messages, overhead, ratio);
  // The target the history has to get back under, when the caller says so.
  // Without one, the only signal left is "it freed nothing".
  // Two numbers, not one: the CEILING is the trigger (the window's own when
  // `clipAt` says a lower agent ceiling fired), the TARGET sits below it so
  // the next round does not compact again (see `COMPACT_TO`).
  const ceiling = opts?.windowTokens != null ? opts.windowTokens * (opts.clipAt ?? compactAt) : null;
  const target = opts?.windowTokens != null ? opts.windowTokens * compactTo : null;

  let next = messages;
  if (messages.length > KEEP_RECENT + 1) {
    next = lightenMiddle(messages);
  }
  let after = estimateTokens(next, overhead, ratio);

  // THE TAIL IS THE WEIGHT, and lightening the middle did not help.
  //
  // This is two huge reads in the same round: the history is short, or the
  // middle is already empty, and the weight sits in the results that JUST
  // arrived. Here nothing used to happen, "and the API was left to say no":
  // but that no is a 400 the loop does not retry, and the history that caused
  // it stayed in memory unchanged, so EVERY later turn of the session repeated
  // the same 400 until somebody reset the chat. A readable error, once, is
  // fine; the same error forever is not.
  //
  // The tail results are cut to head and tail, with the notice that says how
  // to re-read the missing piece: the model has not consumed them yet, so it
  // loses nothing it had already used, and it can re-read in slices what it
  // needs.
  // Against the CEILING, not the target: clipping results the model has not
  // read yet is the emergency measure, not the way to buy headroom. And the
  // WINDOW's ceiling when an agent's lower one triggered the compaction
  // (`clipAt`): a preference must not cut what the model fetched; dropping old
  // turns below does that job.
  const stillOver = ceiling != null ? after > ceiling : after >= before;
  if (stillOver) {
    next = clipTailResults(next);
    after = estimateTokens(next, overhead, ratio);
  }

  // AND IF IT STILL DOES NOT FIT, THE OLDEST TURNS GO.
  //
  // Everything above LIGHTENS: it keeps every message and empties what is
  // inside them. That has a floor, and the floor can sit above the ceiling —
  // measured on the live database (card 18bdf214): a compaction that reported
  // 480k estimated tokens produced a request the API counted at 1,000,176 and
  // refused. Reporting success on a request that cannot be sent is worse than
  // failing, because nobody goes looking.
  //
  // So when a target exists and the lightening did not reach it, the oldest
  // turns are CUT. It is the one operation that always converges, and it is
  // last because it is the only one that loses something the model could still
  // have used.
  let droppedMessages = 0;
  if (target != null && after > target) {
    const cut = dropOldest(next, target, overhead, ratio);
    droppedMessages = cut.dropped;
    if (cut.dropped > 0) {
      next = cut.messages;
      after = estimateTokens(next, overhead, ratio);
    }
  }
  return { messages: next, before, after, droppedMessages };
}

/**
 * Compacts to an explicit budget instead of a window: the budget IS the
 * target. For a history that is not about to be sent to this loop (the
 * handoff to a CLI session, `providers/handoff.ts`), there is no window to
 * leave headroom in.
 */
export function compactToBudget(
  messages: AgentMessage[],
  budgetTokens: number,
): ReturnType<typeof compact> {
  return compact(messages, { windowTokens: budgetTokens / COMPACT_TO });
}

/** The notice left on the initial request when turns have been cut away. */
function droppedNotice(n: number, recentUser: string[] = []): string {
  const base = `\n\n[${n} earlier messages of this conversation were removed to fit the context window. `
    + `What came before is gone: ask again for anything you need from it.]`;
  if (!recentUser.length) return base;
  // The person's own words from the removed part, verbatim: a term they used
  // (an abbreviation, a name) was read in the wrong sense once it was gone and
  // they had to repeat it. Re-read these BEFORE asking them to clarify.
  const quoted = recentUser.map((t, i) => `${i + 1}. ${t}`).join("\n");
  return `${base}\n[The last ${recentUser.length} messages the person wrote in the removed part, verbatim. `
    + `Re-read them before you ask for any clarification: the answer is probably there.\n${quoted}]`;
}

/** How many of the person's messages from a removed stretch are quoted back. */
export const RECOVERED_USER_MESSAGES = 3;
const RECOVERED_USER_CHARS = 300;

/** The plain text the person typed in one message; tool results and empty turns give nothing. */
function userTypedText(m: AgentMessage): string {
  if (m.role !== "user") return "";
  if (typeof m.content === "string") return m.content.trim();
  return m.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n").trim();
}

/** The last few things the person said inside `removed`, each clipped. */
export function recentUserWords(removed: AgentMessage[]): string[] {
  const texts = removed.map(userTypedText).filter((t) => t.length > 0).slice(-RECOVERED_USER_MESSAGES);
  return texts.map((t) => (t.length > RECOVERED_USER_CHARS ? `${t.slice(0, RECOVERED_USER_CHARS)}...` : t));
}

/**
 * Drops the oldest turns until the conversation fits the target.
 *
 * THREE INVARIANTS, and each one is a way of breaking the very turn we were
 * trying to save:
 *
 *  · the INITIAL REQUEST stays, with a notice saying how much is gone: an
 *    agent that no longer knows what it was asked keeps working, which is
 *    worse than stopping;
 *  · the cut lands only on an `assistant` boundary, so what is left does not
 *    open with orphan `tool_result` blocks: the API refuses a result without
 *    its request exactly as it refuses the opposite;
 *  · after the initial request (which is `user`) the first kept message is an
 *    `assistant`, so the role alternation the API demands still holds.
 *
 * If cutting everything cuttable is still not enough, the deepest possible cut
 * is kept: it is the smallest request this conversation can produce anyway,
 * and the caller learns from `after` that it did not get there.
 */
function dropOldest(
  messages: AgentMessage[],
  target: number,
  overhead: number,
  ratio: number,
): { messages: AgentMessage[]; dropped: number } {
  const head = messages[0];
  if (!head || messages.length <= KEEP_RECENT + 1) return { messages, dropped: 0 };

  // The possible boundaries: the indices of an `assistant`, stopping before
  // the recent tail, which stays intact by contract.
  const lastCut = messages.length - KEEP_RECENT;
  let best: { messages: AgentMessage[]; dropped: number } | null = null;
  for (let i = 1; i < lastCut; i++) {
    if (messages[i]!.role !== "assistant") continue;
    const dropped = i - 1;
    if (dropped <= 0) continue;
    const kept: AgentMessage[] = [withNotice(head, dropped, recentUserWords(messages.slice(1, i))), ...messages.slice(i)];
    best = { messages: kept, dropped };
    if (estimateTokens(kept, overhead, ratio) <= target) return best;
  }
  return best ?? { messages, dropped: 0 };
}

/** The initial request with the notice appended. Does not mutate the original. */
function withNotice(head: AgentMessage, dropped: number, recentUser: string[] = []): AgentMessage {
  const notice = droppedNotice(dropped, recentUser);
  if (typeof head.content === "string") return { ...head, content: head.content + notice };
  return { ...head, content: [...head.content, { type: "text", text: notice }] };
}

function clipTailResults(messages: AgentMessage[]): AgentMessage[] {
  const head = messages[0]!;
  const rest = messages.slice(1).map((m) => {
    if (typeof m.content === "string") return m;
    let touched = false;
    const blocks = m.content.map((b): Block => {
      if (b.type === "tool_result" && typeof b.content === "string"
          && b.content.length > TAIL_RESULT_HEAD + TAIL_RESULT_TAIL) {
        touched = true;
        return { ...b, content: clipToolResult(b.content, TAIL_RESULT_HEAD, TAIL_RESULT_TAIL) };
      }
      return b;
    });
    return touched ? { ...m, content: blocks } : m;
  });
  return [head, ...rest];
}

function lightenMiddle(messages: AgentMessage[]): AgentMessage[] {
  const head = messages[0]!;               // la richiesta: non si tocca mai
  const tail = messages.slice(-KEEP_RECENT); // la coda recente: intatta
  const middle = messages.slice(1, -KEEP_RECENT);

  const lightened = middle.map((m) => {
    if (typeof m.content === "string") return m;
    const blocks = m.content.map((b): Block => {
      // Si svuota SOLO il contenuto dei risultati. Il blocco resta, con il suo
      // `tool_use_id`: toglierlo romperebbe l'accoppiamento che l'API pretende
      // fra ogni `tool_use` e il suo `tool_result`, e la richiesta verrebbe
      // rifiutata — un modo molto efficace di trasformare una compattazione in
      // un guasto.
      if (b.type === "tool_result" && typeof b.content === "string" && b.content.length > DROPPED.length) {
        return { ...b, content: DROPPED };
      }
      // AN IMAGE NEVER LEAVES ON ITS OWN, one prune at a time is not enough:
      // `typeof b.content === "string"` above is false for an image-bearing
      // result (its content is `[text, image]`), so without this branch an old
      // screenshot or a `read_file` on a picture would survive every pass this
      // function makes and just sit there at full weight forever. It is
      // replaced by the same kind of placeholder as a text result, built from
      // the caption `read_file` / `browser_screenshot` already wrote alongside
      // it, so the model still knows WHAT was there even after the pixels go.
      if (b.type === "tool_result" && Array.isArray(b.content) && hasImageBlock(b.content)) {
        return { ...b, content: imagePlaceholder(b.content) };
      }
      // THE ARGUMENTS WEIGH MORE THAN THE RESULTS, and this file never acted
      // like it until now.
      //
      // The result of a `write_file` is "ok, written"; its ARGUMENT is the
      // whole file. Same for an `edit_file` (the old text plus the new one)
      // and for a task created with a long description. Measured on the two
      // dead topics (card 18bdf214): after every result had been emptied, 77%
      // of what was left were `tool_use.input`, 1.53 MB out of 1.98 MB. We
      // were compacting the light part and leaving the heavy one untouched.
      if (b.type === "tool_use" && b.input) {
        const light = lightenInput(b.input as Record<string, unknown>);
        if (light) return { ...b, input: light };
      }
      return b;
    });
    return { ...m, content: blocks };
  });

  return [head, ...lightened, ...tail];
}

/**
 * How long an argument may stay before it is emptied. Under this threshold a
 * value is a path, an id, a flag: things that do not weigh anything and that
 * still say what the agent was doing.
 */
const ARG_KEEP_CHARS = 200;

/**
 * The arguments of an old call, lightened.
 *
 * THE SHAPE STAYS AND THE BULK GOES: every key survives, and so does the
 * beginning of each long value. A `write_file` still says which file it wrote
 * (the `path` is short and survives whole) and loses the content, which is
 * what weighs and which the model already watched go by twenty rounds ago.
 *
 * The structure is left alone: a value that is not a long string (a number, a
 * boolean, a small object) passes as it is. Returns `null` when there was
 * nothing to lighten, so the caller does not rebuild the block for nothing.
 */
/**
 * An argument this function already lightened: its own notice at the end.
 * Lightening it again kept the same 200 characters but rewrote the notice
 * with the length of the notice itself ("45 chars dropped" for a value that
 * had lost thousands), so every compaction changed the request prefix from
 * the first old call on and the prompt cache could not hold.
 */
const LIGHTENED_ARG = /… \[\d+ chars dropped to fit the context window\]$/;

function lightenInput(input: Record<string, unknown>): Record<string, unknown> | null {
  let touched = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === "string" && v.length > ARG_KEEP_CHARS && !LIGHTENED_ARG.test(v)) {
      touched = true;
      out[k] = `${v.slice(0, ARG_KEEP_CHARS)}… [${v.length - ARG_KEEP_CHARS} chars dropped to fit the context window]`;
      continue;
    }
    // A big object or array (a todo list, a nested payload) weighs as much as
    // a long string and gets the same treatment, without pretending the result
    // is still that structure: it becomes a note.
    if (v !== null && typeof v === "object") {
      const json = JSON.stringify(v);
      if (json.length > ARG_KEEP_CHARS) {
        touched = true;
        out[k] = `[${json.length} chars dropped to fit the context window]`;
        continue;
      }
    }
    out[k] = v;
  }
  return touched ? out : null;
}

/**
 * La finestra di contesto di un modello, in token.
 *
 * Numeri dichiarati e non scoperti: l'API non li espone, e sbagliarli per
 * ECCESSO significa non compattare in tempo. Un modello sconosciuto prende il
 * valore più prudente invece del più generoso.
 */
export function windowFor(model: string): number {
  // LA VARIANTE A FINESTRA LUNGA SI GUARDA PER PRIMA, e l'ordine non e' uno
  // stile: era l'ultimo dei quattro rami, quindi `claude-opus-4[1m]` cadeva
  // nel ramo `opus-4` e usciva a 200k senza mai arrivarci. Misurato il 17/08:
  // due famiglie su quattro dichiaravano un quinto della finestra che avevano,
  // e la conversazione veniva compattata buttando contesto che c'era ancora.
  //
  // Il suffisso e' una nostra convenzione (`providers/claude-models.ts`) e
  // vince su qualunque famiglia: dice «questo modello, con la finestra lunga».
  if (/\[1m\]$|-1m$/.test(model)) return 1_000_000;
  // ONE TABLE, the one the context ring reads too (`shared/context-window.ts`):
  // a second list here said 200k for the whole 5.5 family, which has a million
  // as standard (11/10), and compacted at a fifth of the window. An unknown
  // model still gets the cautious number, not the generous one.
  const known = contextWindowFor(model);
  return known.known ? known.tokens : 200_000;
}

/**
 * A budget over the WHOLE history, not just what `lightenMiddle` reaches.
 *
 * WHY A SEPARATE BUDGET. `lightenMiddle` only fires once token estimation says
 * the window is nearly full, and it never touches the recent tail. Images do
 * not need a full context window to become a problem: 14 Darkroom screenshots
 * at 1.87 MB each (already resized, already under the pixel cap) reached
 * 34.5 MB of base64 in one request and got a flat `413 request_too_large`
 * — a request-body ceiling, unrelated to the token window this file otherwise
 * reasons about. This budget runs on every round, independent of and before
 * `compactIfNeeded`, so the body never gets there.
 *
 * WHY BYTES, MEASURED ON THE BASE64 ITSELF. The API bills the request body,
 * not the decoded pixels; the base64 string length is what actually crosses
 * the wire.
 */
export const IMAGE_HISTORY_BYTE_BUDGET = 20 * 1024 * 1024;
export const IMAGE_HISTORY_COUNT_BUDGET = 20;

/**
 * Where a prune stops: half of each budget, not just under it.
 *
 * WHY HALF. Every prune rewrites the history from the first pruned image on,
 * and the prompt cache only hits on a prefix that did not change: the round
 * after a prune writes everything past that image to the cache again. Pruning
 * to just under the budget made that happen on every round that brought a new
 * image, once the history held 20 of them. Going down to half buys half a
 * budget of new images before the next prune. With small images ten rounds
 * pass untouched and the eleventh prunes. With 1.87 MiB of base64 per image
 * (what the budget measures, not the file's size) the bytes decide: five
 * stay, five rounds pass untouched and the sixth prunes. One rewrite every 6
 * to 11 image rounds instead of every round.
 *
 * The price: right after a prune the model sees half the images it saw
 * before. The newest one always stays, and the others leave a placeholder
 * with their path.
 */
export const IMAGE_HISTORY_COUNT_TARGET = 10;
export const IMAGE_HISTORY_BYTE_TARGET = 10 * 1024 * 1024;

interface ImageBlockRef { messageIndex: number; blockIndex: number; count: number; bytes: number }

/** One entry per tool_result that carries at least one image block. */
function collectImageBlockRefs(messages: AgentMessage[]): ImageBlockRef[] {
  const refs: ImageBlockRef[] = [];
  messages.forEach((m, mi) => {
    if (typeof m.content === "string") return;
    m.content.forEach((b, bi) => {
      if (b.type !== "tool_result" || !Array.isArray(b.content)) return;
      const images = (b.content as Array<{ type?: string; source?: { data?: string } }>).filter((c) => c?.type === "image");
      if (images.length === 0) return;
      const bytes = images.reduce((sum, c) => sum + (c.source?.data?.length ?? 0), 0);
      refs.push({ messageIndex: mi, blockIndex: bi, count: images.length, bytes });
    });
  });
  return refs;
}

function replaceImageBlocks(messages: AgentMessage[], targets: Set<string>): AgentMessage[] {
  return messages.map((m, mi) => {
    if (typeof m.content === "string") return m;
    let touched = false;
    const blocks = m.content.map((b, bi): Block => {
      if (targets.has(`${mi}:${bi}`) && b.type === "tool_result" && Array.isArray(b.content) && hasImageBlock(b.content)) {
        touched = true;
        return { ...b, content: imagePlaceholder(b.content) };
      }
      return b;
    });
    return touched ? { ...m, content: blocks } : m;
  });
}

/**
 * Once the history goes over either budget, prunes the OLDEST images to
 * placeholders until it is down to both targets, always keeping the single
 * most recent image-bearing result intact — the model can still see what it
 * just looked at, even mid-prune.
 */
export function enforceImageHistoryBudget(messages: AgentMessage[]): AgentMessage[] {
  const refs = collectImageBlockRefs(messages);
  if (refs.length === 0) return messages;

  let remainingCount = refs.reduce((s, r) => s + r.count, 0);
  let remainingBytes = refs.reduce((s, r) => s + r.bytes, 0);
  if (remainingCount <= IMAGE_HISTORY_COUNT_BUDGET && remainingBytes <= IMAGE_HISTORY_BYTE_BUDGET) return messages;

  const keepNewest = refs[refs.length - 1]!;
  const targets = new Set<string>();
  for (const ref of refs) {
    if (ref === keepNewest) continue;
    if (remainingCount <= IMAGE_HISTORY_COUNT_TARGET && remainingBytes <= IMAGE_HISTORY_BYTE_TARGET) break;
    targets.add(`${ref.messageIndex}:${ref.blockIndex}`);
    remainingCount -= ref.count;
    remainingBytes -= ref.bytes;
  }
  if (targets.size === 0) return messages;
  return replaceImageBlocks(messages, targets);
}

/**
 * Strips EVERY image from the history, keeping the text captions. The last
 * resort for a `413` or a `400` naming an image (see `recoverFromImageFailure`
 * in `context-window.ts`): at that point the request has already been
 * rejected once, so there is no room left to be selective about which image
 * is the culprit — the retry has to be image-free, or it repeats the same
 * failure forever.
 */
export function stripAllImages(messages: AgentMessage[]): AgentMessage[] {
  const targets = new Set<string>();
  messages.forEach((m, mi) => {
    if (typeof m.content === "string") return;
    m.content.forEach((b, bi) => {
      if (b.type === "tool_result" && Array.isArray(b.content) && hasImageBlock(b.content)) targets.add(`${mi}:${bi}`);
    });
  });
  if (targets.size === 0) return messages;
  return replaceImageBlocks(messages, targets);
}
