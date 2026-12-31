/**
 * One pass of the provider-hold recheck that boot runs every HOLD_RECHECK_MS.
 * Kept out of `delivery-audit.ts` so a test can run the very pass the timer
 * runs, not a copy of it.
 */
import { providerHold } from "../lib/provider-hold";
import { releaseCodexHoldIfLoginChanged } from "../lib/codex-login-watch";
import { releaseCodexHoldIfUsageFreed } from "../lib/codex-usage-watch";
import { getAccessToken } from "../../scripts/lib/auth/auth";
import { releaseHoldIfEngineFree, releaseHoldIfFreed } from "../providers/native/usage-window";
import { engineHasFreeAccount } from "../providers/native/base-url";

export async function recheckProviderHolds(log: (line: string) => void = console.log): Promise<void> {
  // The account engine first: the usage endpoint reads one account,
  // and on 18/11 it answered 429 for hours while the hold sat on.
  if (providerHold() && await releaseHoldIfEngineFree(engineHasFreeAccount)) {
    log("[provider-hold] lifted: the account engine has an account that can serve");
  }
  if (providerHold()) {
    const token = await getAccessToken();
    if (token && await releaseHoldIfFreed(token)) {
      log("[provider-hold] lifted: the usage endpoint no longer marks any window spent (current credential)");
    }
  }
  if (releaseCodexHoldIfLoginChanged()) {
    log("[provider-hold] lifted: the Codex CLI is logged in as a different account");
  }
  // The Codex wall is the date its error printed; the usage hub reads
  // the real plan. A week reset since then (16/12, wall until 19/12)
  // must not keep Codex closed.
  if (releaseCodexHoldIfUsageFreed()) {
    log("[provider-hold] lifted: the Codex usage read since the wall is under 100%");
  }
}
