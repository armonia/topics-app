/**
 * The server's machine ceiling on turns (`services/turn-ceiling.ts`): fed by the
 * turns this server has open, and said in the chats that wait. Off with
 * `TOPICS_MAX_ACTIVE_TURNS=0`, and on an e2e server, whose runner's load is not
 * what its turns are about.
 */
import type { Database } from "bun:sqlite";
import os from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../../scripts/lib/state/atomic-write";
import { awaitingPersonSince } from "../lib/awaiting-person";
import { resolveStateDir } from "../../scripts/lib/state/data-dir";
import { readJsonStateFile } from "../lib/state-file";
import { setHeldTurnStore, type HeldTurn, type HeldTurnStore } from "../lib/turn-ceiling-door";
import { machineCores } from "../../scripts/lib/usage/machine-cores";
import { sharedMachineHeat, type MachineHeat } from "../services/machine-heat";
import { createTurnCeiling, machineNoun, setSharedTurnCeiling, turnCeilingDefaults, type HeatReading, type LineMarks } from "../services/turn-ceiling";
import { registeredProviders } from "../providers";
import type { TurnLedger } from "../lib/turn-ledger";
import { NOT_PERSON_ROW_SQL, opensLikeMachine } from "../../shared/prompt-number";
import type { OutboundMessage } from "../../shared/ws-outbound";

/** How long one reading of "does this chat wait for a person" holds: under the line's poll. */
const AWAIT_READING_MS = 1_000;

/** A session in line and since when: every waiter has one, a held message or not. */
interface LineMark { sessionKey: string; since: number }

/**
 * The messages in line that nobody else keeps, and since when each session has
 * been in line, in one JSON file: the server restarts often.
 */
export function heldTurnFile(path: string): HeldTurnStore & { lineMarks: LineMarks } {
  const read = (): (HeldTurn | LineMark)[] => (readJsonStateFile(path, "held-turns") as (HeldTurn | LineMark)[] | null) ?? [];
  const write = (rows: (HeldTurn | LineMark)[]) => writeFileAtomic(path, JSON.stringify(rows));
  const isMark = (row: HeldTurn | LineMark): row is LineMark => "since" in row;
  const isTurn = (row: HeldTurn | LineMark): row is HeldTurn => !isMark(row);
  const markOf = (sessionKey: string) => (row: HeldTurn | LineMark) => isMark(row) && row.sessionKey === sessionKey;
  return {
    all: () => read().filter(isTurn),
    put: (turn) => write([...read().filter((r) => !isTurn(r) || r.id !== turn.id), turn]),
    delete: (id) => write(read().filter((r) => !isTurn(r) || r.id !== id)),
    lineMarks: {
      all: () => read().filter(isMark).map((m) => [m.sessionKey, m.since]),
      put: (sessionKey, since) => write([...read().filter((r) => !markOf(sessionKey)(r)), { sessionKey, since }]),
      delete: (sessionKey) => {
        const rows = read();
        if (rows.some(markOf(sessionKey))) write(rows.filter((r) => !markOf(sessionKey)(r)));
      },
    },
  };
}

/**
 * The turns working now: the route's streams and the turns the CLI opened by
 * itself. A boot hold is not a turn, and a turn waiting for a person takes no
 * place: it can stay so for hours (26/12: four of twelve, archived chats).
 */
export function openTurnSessions(
  activeStreams: { keys(): Iterable<string> },
  ledger: TurnLedger,
  awaitsPerson: (sessionKey: string) => boolean,
): Set<string> {
  const open = new Set(activeStreams.keys());
  for (const t of ledger.snapshot().open) {
    if (ledger.sourcesOf(t.sessionKey).some((s) => s !== "boot")) open.add(t.sessionKey);
  }
  for (const sessionKey of open) if (awaitsPerson(sessionKey)) open.delete(sessionKey);
  return open;
}

/** Someone who wrote this long ago may still be there for the answer. */
export const PERSON_WAITS_MS = 60 * 60_000;

/**
 * Did a person write lately in this chat, or in the one it works for? What
 * starts there by itself is part of the answer they wait for.
 */
export function personWaits(db: Pick<Database, "query">, sessionKey: string, now = Date.now()): boolean {
  try {
    // Sub-agents of sub-agents: up to the chat somebody opened.
    const rows = db.query(
      `WITH RECURSIVE chat(key, depth) AS (
         SELECT ?1, 0
         UNION SELECT s.parent_session_key, depth + 1 FROM chat JOIN subagents s ON s.session_key = chat.key WHERE depth < 8
       )
       SELECT content FROM chat JOIN messages ON session_key = chat.key
       WHERE role = 'user' AND timestamp > ?2 AND NOT ${NOT_PERSON_ROW_SQL}`,
    ).all(sessionKey, new Date(now - PERSON_WAITS_MS).toISOString()) as { content: string }[];
    return rows.some((r) => !opensLikeMachine(r.content));
  } catch { return false; } // unread, it waits its turn like the others
}

/** What a turn that starts by itself reads of the machine, from the last beat. */
export function heatReading(heat: Pick<MachineHeat, "level" | "reading"> | null): HeatReading {
  const seen = heat?.reading() ?? null;
  return {
    cpuPct: seen?.cpuPct ?? null,
    busy: (heat?.level() ?? 0) >= 3,
    atLimit: seen?.memoryPressure ? "the computer is out of memory" : (seen?.thermal ?? 0) >= 2 ? "the computer is too hot" : null,
  };
}

/** A turn cut longer ago than this is not being resumed any more (the row's time is the turn's start). */
export const CUT_RESUME_MS = 6 * 60 * 60_000;

/** Did the chat's last turn end in error? A turn cut by a restart says so otherwise, and stays in line. */
export function resumesCut(db: Pick<Database, "query">, sessionKey: string, now = Date.now()): boolean {
  try {
    const row = db.query(
      "SELECT end_reason, timestamp FROM messages WHERE session_key = ?1 AND role = 'assistant' ORDER BY sort_order DESC, timestamp DESC LIMIT 1",
    ).get(sessionKey) as { end_reason: string | null; timestamp: string } | null;
    return row?.end_reason === "error" && row.timestamp > new Date(now - CUT_RESUME_MS).toISOString();
  } catch { return false; } // unread, it waits its turn like the others
}

/**
 * One reading per chat per look at the line. Every waiter counts the places
 * again, and each count read the last message of every open chat: twenty in
 * line held the server every two seconds.
 */
function oncePerLook(read: (sessionKey: string) => boolean): (sessionKey: string) => boolean {
  const seen = new Map<string, { at: number; waits: boolean }>();
  return (sessionKey) => {
    const now = Date.now();
    const known = seen.get(sessionKey);
    if (known && now - known.at < AWAIT_READING_MS) return known.waits;
    const waits = read(sessionKey);
    seen.set(sessionKey, { at: now, waits });
    return waits;
  };
}

export function queuedTurnFrame(sessionKey: string, queued: boolean): { type: "turn:queued"; sessionKey: string; queued: boolean; machine: string } {
  return { type: "turn:queued", sessionKey, queued, machine: machineNoun() };
}

export function wireTurnCeiling(deps: {
  activeStreams: { keys(): Iterable<string> };
  turnLedger: TurnLedger;
  broadcast: (frame: OutboundMessage) => void;
  db: Pick<Database, "query">;
}): void {
  // Wired even when the ceiling is off: messages parked before must still go.
  const held = heldTurnFile(join(resolveStateDir(process.cwd()), ".state", "held-turns.json"));
  setHeldTurnStore(held);
  if (process.env.TOPICS_MAX_ACTIVE_TURNS?.trim() === "0" || process.env.TOPICS_E2E === "1") return;
  const cores = machineCores();
  const awaitsPerson = oncePerLook((sessionKey) => awaitingPersonSince(deps.db, sessionKey, () => {
    for (const p of registeredProviders()) {
      const since = p.pendingInputSince?.(sessionKey);
      if (since != null) return since;
    }
    return null;
  }) != null);
  const ceiling = createTurnCeiling({
    activeSessions: () => openTurnSessions(deps.activeStreams, deps.turnLedger, awaitsPerson),
    lineMarks: held.lineMarks,
    // Windows reports a zero load average: not measured there, never a block.
    heat: () => heatReading(sharedMachineHeat()),
    personWaits: (sessionKey) => personWaits(deps.db, sessionKey),
    resumesCut: (sessionKey) => resumesCut(deps.db, sessionKey),
    loadPerCore: () => { const l = os.loadavg()[0] ?? 0; return l > 0 ? l / Math.max(1, cores) : null; },
    onQueued: (sessionKey, queued) => {
      console.log(`[turn-ceiling] ${sessionKey}: ${queued ? "waits its place" : "starts"}`);
      deps.broadcast(queuedTurnFrame(sessionKey, queued));
    },
  }, turnCeilingDefaults(cores));
  setSharedTurnCeiling(ceiling);
}
