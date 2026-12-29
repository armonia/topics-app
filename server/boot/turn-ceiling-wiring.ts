/**
 * The server's machine ceiling on turns (`services/turn-ceiling.ts`): fed by the
 * turns this server has open, and said in the chats that wait. Off with
 * `TOPICS_MAX_ACTIVE_TURNS=0`, and on an e2e server, whose runner's load is not
 * what its turns are about.
 */
import type { Database } from "bun:sqlite";
import os from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../lib/atomic-write";
import { awaitingPersonSince } from "../lib/awaiting-person";
import { resolveStateDir } from "../lib/data-dir";
import { readJsonStateFile } from "../lib/state-file";
import { setHeldTurnStore, type HeldTurn, type HeldTurnStore } from "../lib/turn-ceiling-door";
import { machineCores } from "../lib/machine-cores";
import { sharedMachineHeat } from "../services/machine-heat";
import { createTurnCeiling, machineNoun, setSharedTurnCeiling, turnCeilingDefaults, type LineMarks } from "../services/turn-ceiling";
import { registeredProviders } from "../providers";
import type { TurnLedger } from "../lib/turn-ledger";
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
    // From level 3 up self-started turns wait for the computer to cool.
    heat: () => ((sharedMachineHeat()?.level() ?? 0) >= 3 ? "the computer is too hot" : null),
    loadPerCore: () => { const l = os.loadavg()[0] ?? 0; return l > 0 ? l / Math.max(1, cores) : null; },
    onQueued: (sessionKey, queued) => {
      console.log(`[turn-ceiling] ${sessionKey}: ${queued ? "waits its place" : "starts"}`);
      deps.broadcast(queuedTurnFrame(sessionKey, queued));
    },
  }, turnCeilingDefaults(cores));
  setSharedTurnCeiling(ceiling);
}
