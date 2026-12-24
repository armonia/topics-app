/**
 * The server's machine ceiling on turns (`services/turn-ceiling.ts`): fed by the
 * turns this server has open, and said in the chats that wait. Off with
 * `TOPICS_MAX_ACTIVE_TURNS=0`, and on an e2e server, whose runner's load is not
 * what its turns are about.
 */
import os from "node:os";
import { machineCores } from "../lib/machine-cores";
import { createTurnCeiling, setSharedTurnCeiling, turnCeilingDefaults } from "../services/turn-ceiling";
import type { TurnLedger } from "../lib/turn-ledger";
import type { OutboundMessage } from "../../shared/ws-outbound";

/** Open turns: the route's streams and the turns the CLI opened by itself. A boot hold is not a turn. */
export function openTurnSessions(activeStreams: { keys(): Iterable<string> }, ledger: TurnLedger): Set<string> {
  const open = new Set(activeStreams.keys());
  for (const t of ledger.snapshot().open) {
    if (ledger.sourcesOf(t.sessionKey).some((s) => s !== "boot")) open.add(t.sessionKey);
  }
  return open;
}

export function queuedTurnFrame(sessionKey: string, queued: boolean): { type: "turn:queued"; sessionKey: string; queued: boolean } {
  return { type: "turn:queued", sessionKey, queued };
}

export function wireTurnCeiling(deps: {
  activeStreams: { keys(): Iterable<string> };
  turnLedger: TurnLedger;
  broadcast: (frame: OutboundMessage) => void;
}): void {
  if (process.env.TOPICS_MAX_ACTIVE_TURNS?.trim() === "0" || process.env.TOPICS_E2E === "1") return;
  const cores = machineCores();
  const ceiling = createTurnCeiling({
    activeSessions: () => openTurnSessions(deps.activeStreams, deps.turnLedger),
    // Windows reports a zero load average: not measured there, never a block.
    loadPerCore: () => { const l = os.loadavg()[0] ?? 0; return l > 0 ? l / Math.max(1, cores) : null; },
    onQueued: (sessionKey, queued) => {
      console.log(`[turn-ceiling] ${sessionKey}: ${queued ? "waits its place" : "starts"}`);
      deps.broadcast(queuedTurnFrame(sessionKey, queued));
    },
  }, turnCeilingDefaults(cores));
  setSharedTurnCeiling(ceiling);
}
