/**
 * ONE READING OF THE LIVE WEIGHT OF THE CARDS, on the dispatcher's 10 s beat.
 *
 * It reads the per-session attribution (`session-consumption.ts`), which works
 * on the process table the beat's fleet reading already took, and hands the
 * cards to the ledger (`lib/card-live-weight.ts`), which adds their disk
 * counters. The server's CPU time across the whole reading is timed and kept
 * in the ledger: an UPPER bound of the measuring cost, since anything else the
 * event loop ran during the await is counted with it.
 */
import { lastFleetTable } from "../../scripts/lib/usage/fleet-usage";
import type { CardLiveWeights } from "../lib/card-live-weight";
import type { SessionConsumptionService } from "./session-consumption";

export async function sampleCardLiveWeights(
  consumption: Pick<SessionConsumptionService, "read" | "cardLoads">,
  ledger: Pick<CardLiveWeights, "record" | "noteCost">,
  cpuUsage: (prev?: NodeJS.CpuUsage) => NodeJS.CpuUsage = process.cpuUsage,
  tableAt: () => number | null = () => lastFleetTable()?.at ?? null,
): Promise<void> {
  const before = cpuUsage();
  await consumption.read();
  // Stamped with the table's own time, so a failed `ps` (the old table served again) ages the reading.
  const at = tableAt();
  if (at !== null) ledger.record(consumption.cardLoads(), at);
  const spent = cpuUsage(before);
  ledger.noteCost((spent.user + spent.system) / 1000);
}
