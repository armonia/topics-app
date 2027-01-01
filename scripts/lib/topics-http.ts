/**
 * THE ONE HTTP CALL THE BRIDGE TOOLS MAKE, and the two facts it needs.
 *
 * Split out of `topics-mcp-server.ts` to break an import CYCLE, not for tidiness:
 * the outbound tools live in their own module (they arrive with their own
 * contract and their own poll loop) and they need this helper, while the
 * dispatcher needs their schemas to build its tool list. In ESM that circle
 * happens to work as long as neither side reads the other at module scope,
 * which is a property of today's code and not of the design: `GATE-08`
 * (`tests/unit/no-import-cycles.test.ts`) refuses it, and it is right to, since
 * the failure it prevents is a silent `undefined` at boot rather than an error.
 *
 * So the shared thing moved to where both sides can import it from: one
 * direction, no circle.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The server's own credential, re-read on EVERY request: the server writes a
 * new one at each start, so a bridge that cached it would turn into 401s after
 * a Topics restart. A tiny 0600 file, not a Keychain call.
 */
export function readDaemonToken(topicsHome: string): string | undefined {
  try {
    const token: unknown = JSON.parse(readFileSync(join(topicsHome, "daemon-state.json"), "utf-8"))?.token;
    return typeof token === "string" && /^[0-9a-f]{64}$/i.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

