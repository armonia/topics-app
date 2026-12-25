/**
 * The server's machine ceiling on turns (`services/turn-ceiling.ts`): fed by the
 * turns this server has open, and said in the chats that wait. Off with
 * `TOPICS_MAX_ACTIVE_TURNS=0`, and on an e2e server, whose runner's load is not
 * what its turns are about.
 */
import os from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../lib/atomic-write";
import { resolveStateDir } from "../lib/data-dir";
import { readJsonStateFile } from "../lib/state-file";
import { setHeldTurnStore, type HeldTurn, type HeldTurnStore } from "../lib/turn-ceiling-door";
import { machineCores } from "../lib/machine-cores";
import { sharedMachineHeat } from "../services/machine-heat";
import { createTurnCeiling, machineNoun, setSharedTurnCeiling, turnCeilingDefaults } from "../services/turn-ceiling";
import type { TurnLedger } from "../lib/turn-ledger";
import type { OutboundMessage } from "../../shared/ws-outbound";

/** The messages in line that nobody else keeps, in one JSON file: the server restarts often. */
export function heldTurnFile(path: string): HeldTurnStore {
  const all = (): HeldTurn[] => (readJsonStateFile(path, "held-turns") as HeldTurn[] | null) ?? [];
  const write = (turns: HeldTurn[]) => writeFileAtomic(path, JSON.stringify(turns));
  return {
    all,
    put: (turn) => write([...all().filter((t) => t.id !== turn.id), turn]),
    delete: (id) => write(all().filter((t) => t.id !== id)),
  };
}

/** Open turns: the route's streams and the turns the CLI opened by itself. A boot hold is not a turn. */
export function openTurnSessions(activeStreams: { keys(): Iterable<string> }, ledger: TurnLedger): Set<string> {
  const open = new Set(activeStreams.keys());
  for (const t of ledger.snapshot().open) {
    if (ledger.sourcesOf(t.sessionKey).some((s) => s !== "boot")) open.add(t.sessionKey);
  }
  return open;
}

export function queuedTurnFrame(sessionKey: string, queued: boolean): { type: "turn:queued"; sessionKey: string; queued: boolean; machine: string } {
  return { type: "turn:queued", sessionKey, queued, machine: machineNoun() };
}

export function wireTurnCeiling(deps: {
  activeStreams: { keys(): Iterable<string> };
  turnLedger: TurnLedger;
  broadcast: (frame: OutboundMessage) => void;
}): void {
  // Wired even when the ceiling is off: messages parked before must still go.
  setHeldTurnStore(heldTurnFile(join(resolveStateDir(process.cwd()), ".state", "held-turns.json")));
  if (process.env.TOPICS_MAX_ACTIVE_TURNS?.trim() === "0" || process.env.TOPICS_E2E === "1") return;
  const cores = machineCores();
  const ceiling = createTurnCeiling({
    activeSessions: () => openTurnSessions(deps.activeStreams, deps.turnLedger),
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
