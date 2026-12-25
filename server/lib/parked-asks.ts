/**
 * WHICH CHATS ARE PARKED ON A QUESTION - read from the rows, not from memory.
 *
 * The quiescence gate needs a fourth source: the sessions whose panel is on
 * screen with nobody having answered it yet. The registry that the bridge keeps
 * (`hasPendingAsk` in `ask-user-bridge.ts`) is the obvious candidate and it is
 * not enough on its own: that map is IN MEMORY and empties on every restart,
 * while the child keeps polling and the question is still very much there. Read
 * only the map, and the deferral works for the first question and for no
 * question that survived an earlier restart - which is the same defect one
 * restart later.
 *
 * An open question is a fact of the ROW: a tool call left in a status that
 * waits for a human. `waiting-ask.ts` already reads exactly that, for the
 * sidebar, and it is reused here rather than written a second time: two
 * readings of "is a question on screen" would drift apart, and the one that
 * drifts is always the one nobody is looking at. A QUESTION OR A PERMISSION
 * prompt count the same, as they do in the sidebar: from outside they are one
 * fact - this chat is waiting for a person - and a restart takes both away.
 *
 * AND IT MUST STOP HOLDING. A deferral without an end is a block with a nicer
 * name: an answered question flips its status (so it stops matching by itself),
 * and since 11/10 the gate gives it the chat minute and then reloads
 * (`quiescenceVerdict`): a question has no life to protect from the clock, it
 * survives the reload on its row (its answer then reaches the model as the next
 * message, `lib/question-outlives-asker.ts`). The minute only spares an answer
 * being typed the detour. `PARKED_ASK_HOLD_MS` just drops rows too old to count.
 *
 * A question whose asking process is already gone (`askerGone`) holds nothing:
 * no process is blocked on it, so a restart cannot hurt it.
 */

import { waitingAskStartedAt } from "./waiting-ask";

/** How long a reload waits for a live question before going ahead anyway. */
export const PARKED_ASK_HOLD_MS = 24 * 60 * 60 * 1000;

/** One stored message, already decoded, with the session it belongs to. */
export interface ParkedAskRow {
  sessionKey: string | null | undefined;
  toolCalls: string | null | undefined;
  blocks: string | null | undefined;
  /**
   * The topic this session belongs to is archived. Such a question holds
   * nothing back: it has no row and no tab, so no person can reach it, and a
   * deferral that waits for an unreachable answer is a block until the ask TTL
   * runs out a whole day later.
   */
  archived?: boolean;
}

/**
 * @internal The rule over decoded rows, pinned by the tests. Production goes
 * through `chatsParkedOnQuestion`, which applies the same rule to cached
 * per-row verdicts: a change to one belongs in the other.
 *
 * The session keys sitting on an unanswered question, de-duplicated.
 *
 * `rows` is a window of recent messages, newest first or not - order does not
 * matter, because one open question anywhere in the window parks its session.
 * The caller narrows the window in SQL (cheap) and this decides (precise).
 */
export function sessionsParkedOnQuestion(
  rows: Iterable<ParkedAskRow>,
  opts: { now: number; ttlMs: number },
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.sessionKey;
    if (!key || seen.has(key)) continue;
    // An archived topic is off the screen: nobody can answer, so it does not
    // park anything.
    if (row.archived) continue;
    // No timestamp on the tool call: the question exists all the same, and
    // treating it as just opened is the only reading that does not invent an
    // age. It costs at most one TTL window of patience, once.
    const startedAt = waitingAskStartedAt(row.toolCalls, row.blocks, opts.now, { liveOnly: true });
    if (startedAt === null) continue;
    if (opts.now - startedAt >= opts.ttlMs) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/** The slice of a database handle this probe needs: prepared reads. */
export interface AskRowReader {
  prepare(sql: string): { iterate(...params: unknown[]): Iterable<unknown>; get?(...params: unknown[]): unknown };
}

/**
 * What one message row says about open questions, remembered between scans.
 *
 * `sig` is the byte length of the two compressed columns: SQLite reads it from
 * the record header without touching the blob pages. A row whose tool calls
 * change (a question asked, answered, a tool finishing) changes its blob, and
 * the blob changes its length in practice; a full rescan every
 * `PARKED_ROW_CACHE_MS` bounds the rare same-length change anyway, on the rows
 * where it can matter (still waiting, or written in the last
 * `PARKED_RECENT_MS`).
 * `startedAt` is `null` when the row holds no waiting question and `"now"`
 * when it holds one without a timestamp (read as "just opened", see below).
 */
interface RowVerdict { sig: string; sessionKey: string | null; ts: string | null; startedAt: number | "now" | null }
const rowVerdicts = new WeakMap<AskRowReader, { at: number; maxId: number; rows: Map<number, RowVerdict> }>();
export const PARKED_ROW_CACHE_MS = 10 * 60_000;
/**
 * Between two full rescans only rows this recent are read again (plus new,
 * partial and still-waiting rows): a turn writes its question on a row it is
 * still streaming, and an answer flips a row already known as waiting.
 */
export const PARKED_RECENT_MS = 60 * 60_000;

/**
 * The chats parked on a QUESTION nobody has answered yet, read from the db.
 *
 * THE PRICE. SQL narrows (a window of recent messages, index on the timestamp)
 * and JS decides, because the two columns are zstd-compressed and no `LIKE`
 * would find anything in them (see `shared/message-blob.ts`). The window is two
 * days in SQL and the exact ask TTL in JS: the comparison against SQLite's
 * `date()` is coarse, so it is left coarse, and the TTL check below cuts
 * precisely (same rules as `sessionsParkedOnQuestion`).
 *
 * ONLY NEW OR CHANGED ROWS ARE DECODED. The scan runs every few seconds (the
 * keep-awake tick and the restart gate ask "what is still working" on a 5 s
 * timer) and decoding two days of blobs each time was the second hottest path
 * of the idle server (profiled 2026-12-04: ~12% of a core). The window is now
 * read as ids and blob lengths only, and a row's verdict is decoded once and
 * kept until its length changes.
 *
 * `fastPathKeys` is the in-memory registry, for the window between "the panel
 * opened" and "the row is on disk". It adds nothing after a restart, which is
 * the whole reason the rows are read at all.
 *
 * ARCHIVED SESSIONS ARE READ FIRST AND SUBTRACTED FROM BOTH. The archived keys
 * are one small query (one row per closed chat, no blobs) and they cut the
 * message rows AND the in-memory registry: a question on an archived topic has
 * no row and no tab, so it can never be answered, and holding the restart for
 * it means holding it until the ask TTL expires a day later.
 *
 * @internal The one-go walk, pinned by the tests. Production reads through
 * `chatsParkedOnQuestionAsync`, the same walk handed out in slices.
 */
export function chatsParkedOnQuestion(
  db: AskRowReader,
  decode: (v: unknown) => string | null,
  opts: { now: number; ttlMs: number; fastPathKeys: readonly string[] },
): string[] {
  const walk = walkParkedChats(db, decode, opts);
  for (;;) {
    const step = walk.next();
    if (step.done) return step.value;
  }
}

/** Rows decoded between two hand-backs of the turn to the event loop. */
export const PARKED_DECODE_SLICE = 50;
/** Rows read, decoded or not, between two hand-backs. */
const PARKED_WALK_SLICE = 500;

const parkedInFlight = new WeakMap<AskRowReader, Promise<string[]>>();

/**
 * Same answer as `chatsParkedOnQuestion`, without holding the event loop: the walk gives the turn back every
 * `PARKED_DECODE_SLICE` decoded rows ([LAG] profile 2026-12-19: `whatIsStillWorking` blocked the loop for seconds at
 * load 70-81, the full pass decoding two days of blobs in one go). Callers that overlap share one walk, since the walk
 * mutates the row cache.
 */
export function chatsParkedOnQuestionAsync(
  db: AskRowReader,
  decode: (v: unknown) => string | null,
  opts: { now: number; ttlMs: number; fastPathKeys: readonly string[] },
): Promise<string[]> {
  const running = parkedInFlight.get(db);
  if (running) return running;
  const p = (async () => {
    const walk = walkParkedChats(db, decode, opts);
    for (;;) {
      const step = walk.next();
      if (step.done) return step.value;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  })().finally(() => { parkedInFlight.delete(db); });
  parkedInFlight.set(db, p);
  return p;
}

function* walkParkedChats(
  db: AskRowReader,
  decode: (v: unknown) => string | null,
  opts: { now: number; ttlMs: number; fastPathKeys: readonly string[] },
): Generator<void, string[]> {
  let decoded = 0;
  let walked = 0;
  let parked: string[] = [];
  const archived = archivedSessionKeys(db);
  try {
    let cache = rowVerdicts.get(db);
    const full = !cache || opts.now - cache.at >= PARKED_ROW_CACHE_MS || opts.now < cache.at;
    // THE FULL PASS RE-WALKS, IT DOES NOT RE-DECODE EVERYTHING. It used to drop
    // every verdict and decode two days of zstd blobs again (~7k rows) every
    // PARKED_ROW_CACHE_MS, synchronously: under CPU contention that single call
    // stalled the loop past a second from the keep-awake tick and the vacuum's
    // gate ([LAG] profile `whatIsStillWorking` -> `chatsParkedOnQuestion`,
    // 2026-12-16, load1 6-63). Its job is to bound a same-length change, and the
    // only rows where such a change can flip the answer are the ones still
    // waiting (an answer) and the recent ones (a question written on a row still
    // streaming). Those are decoded again; a settled old row whose blob length
    // did not move keeps its verdict.
    let settled: Map<number, RowVerdict> | null = null;
    if (full || !cache) {
      settled = cache && opts.now >= cache.at ? cache.rows : null;
      cache = { at: opts.now, maxId: 0, rows: new Map() };
      rowVerdicts.set(db, cache);
    }
    const recentCut = new Date(opts.now - PARKED_RECENT_MS).toISOString();
    const cols = `rowid AS id, session_key, timestamp AS ts, length(tool_calls) AS lt, length(blocks) AS lb`;
    const blobs = `(tool_calls IS NOT NULL OR blocks IS NOT NULL)`;
    type Head = { id: number; session_key: string | null; ts?: string | null; lt: number | null; lb: number | null };
    // The full pass walks two days of rows (~7k on 2026-12-14, ~40% of the
    // loop stalls under /api/machines/overview). The delta pass reads only
    // what can change between two full passes, through rowid and indexes.
    const heads: Iterable<Head>[] = [];
    const waitingIds: number[] = [];
    if (full) {
      heads.push(db.prepare(`SELECT ${cols} FROM messages WHERE timestamp >= date('now', '-2 days') AND ${blobs}`).iterate() as Iterable<Head>);
    } else {
      heads.push(db.prepare(`SELECT ${cols} FROM messages WHERE rowid > ? AND ${blobs}`).iterate(cache.maxId) as Iterable<Head>);
      heads.push(db.prepare(`SELECT ${cols} FROM messages WHERE timestamp >= ? AND ${blobs}`).iterate(recentCut) as Iterable<Head>);
      heads.push(db.prepare(`SELECT ${cols} FROM messages WHERE partial = 1 AND ${blobs}`).iterate() as Iterable<Head>);
      for (const [id, v] of cache.rows) if (v.startedAt !== null) waitingIds.push(id);
      if (waitingIds.length > 0) {
        heads.push(db.prepare(`SELECT ${cols} FROM messages WHERE rowid IN (${waitingIds.map(() => "?").join(",")})`).iterate(...waitingIds) as Iterable<Head>);
      }
    }
    const body = db.prepare(`SELECT tool_calls, blocks FROM messages WHERE rowid = ?`);
    const touched = new Set<number>();
    for (const rows of heads) {
      for (const r of rows) {
        // Rows whose verdict is kept cost a read too: hand the turn back by rows read, not only by rows decoded.
        if (++walked % PARKED_WALK_SLICE === 0) yield;
        if (touched.has(r.id)) continue;
        touched.add(r.id);
        if (r.id > cache.maxId) cache.maxId = r.id;
        const sig = `${r.lt ?? -1}:${r.lb ?? -1}`;
        const prev = cache.rows.get(r.id);
        if (prev && prev.sig === sig) continue;
        const old = settled?.get(r.id);
        if (old && old.sig === sig && old.startedAt === null && old.ts !== null && old.ts < recentCut) {
          cache.rows.set(r.id, old);
          continue;
        }
        const fullRow = body.get?.(r.id) as { tool_calls: unknown; blocks: unknown } | null | undefined;
        // fallback 0 marks "waiting, no timestamp": a real startedAt is > 0.
        const at = fullRow ? waitingAskStartedAt(decode(fullRow.tool_calls), decode(fullRow.blocks), 0, { liveOnly: true }) : null;
        cache.rows.set(r.id, { sig, sessionKey: r.session_key, ts: r.ts ?? null, startedAt: at === 0 ? "now" : at });
        if (++decoded % PARKED_DECODE_SLICE === 0) yield;
      }
    }
    // A waiting row the delta pass no longer finds was deleted (a cancelled
    // question, a cleared chat): it stops parking its chat now, not at the next
    // full rescan up to PARKED_ROW_CACHE_MS later.
    for (const id of waitingIds) if (!touched.has(id)) cache.rows.delete(id);
    // Rows that left the window leave the cache with it (same cut as the full pass's SQL).
    const windowStart = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    for (const [id, v] of cache.rows) if (v.ts !== null && v.ts < windowStart) cache.rows.delete(id);
    const verdicts = [...cache.rows.values()];
    const out = new Set<string>();
    for (const v of verdicts) {
      const key = v.sessionKey;
      if (!key || out.has(key) || archived.has(key) || v.startedAt === null) continue;
      const startedAt = v.startedAt === "now" ? opts.now : v.startedAt;
      if (opts.now - startedAt >= opts.ttlMs) continue;
      out.add(key);
    }
    parked = [...out];
  } catch { /* an unreadable table holds nothing back: the gate keeps its other sources */ }
  for (const key of opts.fastPathKeys) {
    if (archived.has(key)) continue;
    if (!parked.includes(key)) parked.push(key);
  }
  return parked;
}

/**
 * The session keys of the archived topics, as a set.
 *
 * Failing open (an empty set) keeps the previous behaviour on an unreadable
 * table: the gate defers, which is the safe direction for a live chat.
 */
export function archivedSessionKeys(db: AskRowReader): Set<string> {
  const out = new Set<string>();
  try {
    const rows = db.prepare(
      `SELECT session_key FROM topics WHERE archived = 1 AND session_key IS NOT NULL`,
    ).iterate() as Iterable<{ session_key: string | null }>;
    for (const r of rows) if (r.session_key) out.add(r.session_key);
  } catch { /* no readable topics table: nothing is known archived */ }
  return out;
}
