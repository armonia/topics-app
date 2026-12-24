import { validateOutbound } from "../../shared/ws-outbound";

/**
 * v3 foundations WS-01 outbound validation hook. Runs in DEV mode only, with
 * zero overhead in production. Catches server-side bugs that emit malformed
 * payloads at the source instead of letting clients discover them.
 *
 * For types not registered in `OUTBOUND_SCHEMAS`, this is a no-op.
 * Migration is incremental: add schemas as types stabilize.
 */
export function devValidateOutbound(message: object): void {
  if (process.env.NODE_ENV === 'production') return;
  const result = validateOutbound(message);
  if (!result.ok) {
    // The console IS the feature: this branch exists only outside production
    // (guard above) and its one purpose is to show the developer the malformed
    // broadcast while writing it. The structured logger would bury it where
    // nobody looks during development, the only time it matters.
    console.warn(`[WS:outbound] Malformed broadcast — ${result.error}`, message);
  }
}
