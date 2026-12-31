/**
 * The messages of a chat that wait for a turn.
 *
 * Whoever cannot start now (queued until idle, not read by the running turn,
 * held under the machine ceiling) is listed here. The next turn that opens on
 * the chat takes the whole list: one row each, in order of arrival, and one
 * request to the model. Each keeps sending itself by its own key, and finds its
 * row already stored.
 *
 * The list is written to `waiting_messages`: a message answered with 202
 * survives a restart. A turn that takes one binds it to its row and keeps it
 * listed until the model speaks (`holdBatch`); a turn that never gets there
 * gives it back, and the next one carries it again without writing a second row.
 * The Rust twin is `server-chat-api/src/intake/waiting.rs`.
 */
import type { Database } from "bun:sqlite";

export interface WaitingMessage {
  /** The id the sender asks `GET /api/chat/steer` about. */
  id: string;
  /** Its row is stored under this key, so sending it again stores nothing. */
  key: string;
  text: string;
  author: unknown;
  /** Who sent it (`route`, `cards`, `byPerson`), as worked out when it arrived. */
  sender: { route?: unknown; cards?: unknown; byPerson?: boolean };
  /** The fields of its request: the row's marks and the turn's options. */
  body: Record<string, unknown>;
  /** Its row, once a turn has written it. */
  row?: string;
  /** A turn has it and the model has not spoken yet. */
  taken?: boolean;
  /** Written to the agent CLI's stdin: the uuid its `command_lifecycle` names, and what its row needs. */
  wire?: { uuid: string; meta: unknown };
  /** Read back with a `wire` and not yet claimed by the turn that survived with the CLI. */
  restored?: boolean;
  /** A person's Stop came before the running turn read it. The chat's next turn carries it; after a restart it opens none by itself. */
  stopped?: boolean;
  /** Not written to the store: nobody was told it is taken, or another store keeps it. It is written once a turn binds it. */
  volatile?: boolean;
}

const lines = new Map<string, WaitingMessage[]>();
let db: Database | null = null;

/** Where the line is written; `null` keeps it in memory. */
export function attachWaitingStore(store: Database | null): void {
  db = store;
}

/** Where a failed write changes nothing for the sender: said, and the line holds in memory. */
function tryWrite(change: () => void): void {
  try {
    change();
  } catch (err) {
    console.warn(`[chat] waiting line not written: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function save(sessionKey: string, w: WaitingMessage): void {
  db?.prepare(
    `INSERT INTO waiting_messages (session_key, message_key, id, text, author, sender, body, row_id, wire, stopped) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_key, message_key) DO UPDATE SET row_id = COALESCE(excluded.row_id, row_id), id = excluded.id, wire = excluded.wire, stopped = excluded.stopped`,
  ).run(sessionKey, w.key, w.id, w.text, w.author == null ? null : JSON.stringify(w.author), JSON.stringify(w.sender), JSON.stringify(w.body), w.row ?? null, w.wire ? JSON.stringify(w.wire) : null, w.stopped ? 1 : 0);
}

/** Every message the store holds, by chat, in the order their rows stand, the ones without a row last and in order of arrival. */
export function storedLine(): Array<{ sessionKey: string; waiting: WaitingMessage }> {
  if (!db) return [];
  const rows = db.query(
    `SELECT w.session_key, w.message_key, w.id, w.text, w.author, w.sender, w.body, w.row_id, w.wire, w.stopped FROM waiting_messages w
       LEFT JOIN messages m ON m.id = w.row_id ORDER BY w.session_key, m.sort_order IS NULL, m.sort_order, w.rowid`,
  ).all() as Array<Record<string, string | null>>;
  return rows.map((r) => ({
    sessionKey: r.session_key!,
    waiting: {
      id: r.id!, key: r.message_key!, text: r.text!,
      author: r.author ? JSON.parse(r.author) : null,
      sender: JSON.parse(r.sender!), body: JSON.parse(r.body!),
      ...(r.row_id ? { row: r.row_id } : {}),
      ...(r.wire ? { wire: JSON.parse(r.wire) as WaitingMessage["wire"] } : {}),
      ...(Number(r.stopped) ? { stopped: true } : {}),
    },
  }));
}

/** Who sent it, for a sender that resends without a key. */
const from = (author: unknown, sender: WaitingMessage["sender"]) => JSON.stringify([author ?? null, sender.route ?? null]);

/**
 * The same message already in line: the same key, or the same sender and text.
 * One a turn already took is not in line: the same words again are a new message.
 * One the CLI holds is still found by its key.
 */
export function findWaiting(sessionKey: string, key: string | null, text: string, author: unknown, sender: WaitingMessage["sender"]): WaitingMessage | undefined {
  return lines.get(sessionKey)?.find((w) => (key !== null
    ? w.key === key && (!w.taken || w.wire !== undefined)
    : !w.taken && w.text === text && from(w.author, w.sender) === from(author, sender)));
}

export function getWaiting(sessionKey: string, key: string): WaitingMessage | undefined {
  return lines.get(sessionKey)?.find((w) => w.key === key);
}

/**
 * At the back of the line. A key already there keeps its place, and is written
 * now if only memory held it: whoever joins says it is taken. Throws when the
 * disk refuses it: nothing may then answer that it is taken.
 */
export function joinLine(sessionKey: string, waiting: WaitingMessage): void {
  const listed = getWaiting(sessionKey, waiting.key);
  if (listed) {
    if (listed.volatile && !waiting.volatile) {
      save(sessionKey, listed);
      listed.volatile = false;
    }
    return;
  }
  if (!waiting.volatile) {
    save(sessionKey, waiting);
    // Accepted again: what an earlier Stop said of this key is over.
    tryWrite(() => db?.prepare(`DELETE FROM handed_back_messages WHERE session_key = ? AND message_key = ?`).run(sessionKey, waiting.key));
  }
  lines.set(sessionKey, [...(lines.get(sessionKey) ?? []), waiting]);
}

/** The sender of a listed message asks about it by `id` from now on. */
export function renameWaiting(sessionKey: string, key: string, id: string): void {
  const listed = getWaiting(sessionKey, key);
  if (!listed) return;
  listed.id = id;
  tryWrite(() => save(sessionKey, listed));
}

/** The turn that held it is over without reading it: it waits again. */
export function releaseLine(sessionKey: string, key: string): void {
  const listed = getWaiting(sessionKey, key);
  if (!listed) return;
  listed.taken = false;
  listed.restored = false;
  if (!listed.wire) return;
  delete listed.wire;
  tryWrite(() => save(sessionKey, listed));
}

/** A person's Stop came before the turn read it: it waits, on disk, for the chat's next turn. */
export function holdForStop(sessionKey: string, key: string): void {
  const listed = getWaiting(sessionKey, key);
  if (!listed) return;
  listed.taken = false;
  listed.restored = false;
  listed.volatile = false;
  listed.stopped = true;
  delete listed.wire;
  tryWrite(() => save(sessionKey, listed));
}

/**
 * Back in line as the store held it: nothing to write. One the CLI was given
 * stays taken, so no turn carries it while the CLI may still read it.
 */
export function restoreLine(sessionKey: string, waiting: WaitingMessage): void {
  if (getWaiting(sessionKey, waiting.key)) return;
  const back = waiting.wire ? { ...waiting, taken: true, restored: true } : waiting;
  lines.set(sessionKey, [...(lines.get(sessionKey) ?? []), back]);
}

/** The listed message is about to be written to the CLI's stdin. */
export function bindWire(sessionKey: string, key: string, wire: NonNullable<WaitingMessage["wire"]>): void {
  const listed = getWaiting(sessionKey, key);
  if (!listed) return;
  listed.wire = wire;
  tryWrite(() => save(sessionKey, listed));
}

/** What the last server wrote to a CLI that lived on, handed once to whoever adopts its turn. */
export function claimWired(sessionKey: string): WaitingMessage[] {
  const wired = (lines.get(sessionKey) ?? []).filter((w) => w.wire && w.restored);
  for (const waiting of wired) waiting.restored = false;
  return wired;
}

export function leaveLine(sessionKey: string, key: string): void {
  if (!getWaiting(sessionKey, key)) return;
  const left = lines.get(sessionKey)!.filter((w) => w.key !== key);
  if (left.length > 0) lines.set(sessionKey, left); else lines.delete(sessionKey);
  // A copy left behind is sent again and found already stored.
  tryWrite(() => db?.prepare(`DELETE FROM waiting_messages WHERE session_key = ? AND message_key = ?`).run(sessionKey, key));
}

/** Its sender is done with it. A message with a row stays until a turn hears the model. */
export function settleLine(sessionKey: string, key: string): void {
  if (!getWaiting(sessionKey, key)?.row) leaveLine(sessionKey, key);
}

/** What a turn holds leaves the line: the person stopped it. A steered message it has not read has no row, and is not the turn's yet. */
export function dropTakenLine(sessionKey: string): void {
  for (const waiting of [...(lines.get(sessionKey) ?? [])]) if (waiting.taken && waiting.row) leaveLine(sessionKey, waiting.key);
}

/**
 * A person's Stop: what a phone handed over (CHAT-QUEUE-12) leaves the line
 * unsent, for the phone kept its copy and holds it as a Stop asks. Written down
 * first (`wasHandedBack`). Their ids.
 */
export function dropHandedOver(sessionKey: string): string[] {
  const back = (lines.get(sessionKey) ?? []).filter((w) => !w.taken && w.body.handedOver === true);
  for (const waiting of back) {
    tryWrite(() => db?.prepare(`INSERT OR REPLACE INTO handed_back_messages (session_key, message_key, id) VALUES (?, ?, ?)`).run(sessionKey, waiting.key, waiting.id));
    leaveLine(sessionKey, waiting.key);
  }
  if (back.length > 0) tryWrite(() => db?.prepare(`DELETE FROM handed_back_messages WHERE at < datetime('now', '-30 days')`).run());
  return back.map((w) => w.id);
}

/** Did a person's Stop give this message back to its phone? Asked by its id or by its key. */
export function wasHandedBack(sessionKey: string, idOrKey: string): boolean {
  return !!db?.query(`SELECT 1 FROM handed_back_messages WHERE session_key = ? AND (id = ? OR message_key = ?)`).get(sessionKey, idOrKey, idOrKey);
}

/** A handed-over message asked to join the running turn: out of the line, for that turn to take. */
export function leaveHandedOver(sessionKey: string, key: string): void {
  const listed = getWaiting(sessionKey, key);
  if (listed && !listed.taken && listed.body.handedOver === true) leaveLine(sessionKey, key);
}

/** May the turn that `body` asks for carry this message too? */
function ridesWith(waiting: WaitingMessage, body: Record<string, unknown>): boolean {
  return ["model", "provider"].every((name) => {
    const asked = waiting.body[name];
    return typeof asked !== "string" || !asked.trim() || asked === body[name];
  });
}

/**
 * Takes what the turn of `body` carries: those that arrived before its own
 * message (`ownKey`, or the row `ownRow` it sends again), those that arrived
 * after, and its own when it was in line. They stay listed as taken.
 */
export function takeLine(sessionKey: string, ownKey: string | null, ownRow: string | null, body: Record<string, unknown>): { before: WaitingMessage[]; after: WaitingMessage[]; own?: WaitingMessage } {
  const before: WaitingMessage[] = [];
  const after: WaitingMessage[] = [];
  let own: WaitingMessage | undefined;
  for (const waiting of lines.get(sessionKey) ?? []) {
    if (waiting.taken) continue;
    if (waiting.key === ownKey || (ownRow !== null && waiting.row === ownRow)) own = waiting;
    else if (ridesWith(waiting, body)) (own ? after : before).push(waiting);
    else continue;
    waiting.taken = true;
    waiting.stopped = false;
  }
  return { before, after, ...(own ? { own } : {}) };
}

/** The turn wrote the row of `waiting`, or sends it again: listed as taken, before the message `beforeKey` when it was not there yet. */
export function bindWaiting(sessionKey: string, waiting: WaitingMessage, beforeKey?: string): void {
  const bound = { ...waiting, taken: true };
  // Its row is written already: a copy the disk refuses changes nothing for the sender.
  tryWrite(() => save(sessionKey, bound));
  const line = [...(lines.get(sessionKey) ?? [])];
  const at = line.findIndex((w) => w.key === bound.key);
  if (at >= 0) line[at] = bound;
  else {
    const next = line.findIndex((w) => w.key === beforeKey);
    line.splice(next >= 0 ? next : line.length, 0, bound);
  }
  lines.set(sessionKey, line);
}

/** The rows no turn holds, taken by a turn that carries no words of its own (a reattach, a wake). */
export function adoptLine(sessionKey: string): string[] {
  const adopted = (lines.get(sessionKey) ?? []).filter((w) => !w.taken && w.row);
  for (const waiting of adopted) waiting.taken = true;
  return adopted.map((w) => w.key);
}

/** The listed messages one turn holds. */
export interface Batch {
  /** The model spoke, or the person stopped the turn: they are not sent again. */
  confirm(): void;
  /** The turn never reached the model: they wait again, rows and all. */
  release(): void;
}

export function holdBatch(sessionKey: string, keys: string[]): Batch | undefined {
  if (keys.length === 0) return undefined;
  let done = false;
  return {
    confirm() {
      if (done) return;
      done = true;
      for (const key of keys) leaveLine(sessionKey, key);
    },
    release() {
      if (done) return;
      done = true;
      for (const waiting of lines.get(sessionKey) ?? []) if (keys.includes(waiting.key)) waiting.taken = false;
    },
  };
}

/** @internal Test seam: what a restart forgets. */
export function forgetWaitingMessages(): void {
  lines.clear();
}
