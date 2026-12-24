/** The machine's line for automatic turns, wired to the turn ledger and the open windows. */
import type { TurnLedger } from "../lib/turn-ledger";
import { loadPerCore } from "../lib/machine-load";
import { createTurnSlots, defaultTurnSlotsConfig, setTurnSlots, turnQueueFrame } from "../services/turn-slots";

/** The reading the ceiling is judged on: how many turns run and how loaded the Mac is, this long after a start. */
const REPORT_AFTER_MS = 5 * 60_000;

export function wireTurnSlots(turnLedger: TurnLedger, broadcast: (frame: ReturnType<typeof turnQueueFrame>) => void): void {
  const config = defaultTurnSlotsConfig();
  const slots = createTurnSlots({
    // A boot hold is a session not decided yet, not a turn at work.
    openSessions: () => turnLedger.snapshot().open
      .map((t) => t.sessionKey)
      .filter((sk) => turnLedger.sourcesOf(sk).some((s) => s !== "boot")),
    loadPerCore,
    onChange: (queued) => broadcast(turnQueueFrame(queued)),
    log: (m) => console.log(`[turn-slots] ${m}`),
  }, config);
  setTurnSlots(slots);
  setTimeout(() => {
    console.log(`[turn-slots] ${REPORT_AFTER_MS / 60_000} min after boot: ${slots.running()} turns running, ${slots.queued().length} in line, ceiling ${config.ceiling}, load per core ${loadPerCore()?.toFixed(2) ?? "?"}`);
  }, REPORT_AFTER_MS).unref?.();
}
