/**
 * `POST /__daemon/primary-claim`: the local half of `bun run primary claim`
 * (track T9). Behind the same loopback and daemon-token gate as every
 * `/__daemon/*` endpoint; it builds the claim's dependencies from the live
 * server and runs it. One claim at a time.
 *
 * `POST /__daemon/primary-release`: the local half of `bun run primary
 * release`, the way out of the boot wait of a primary whose nodes are gone
 * for good (`holdInternalWritesUntilNodesAnswer`).
 *
 * With the primary lease configured the claim goes through it (track T23):
 * incomplete lease settings refuse the claim instead of skipping the lease.
 */
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import type { AppContext } from "../types";
import { getPrimaryRole, lastCallFromPrimary } from "../../scripts/lib/db/primary-role";
import { releaseBootHoldByHand } from "../lib/primary-boot-hold";
import { receiveChecksFor, restartThisServerSoon } from "../lib/primary-fence";
import { claimPrimary, claimSettingsFromEnv, type ClaimLease } from "../lib/primary-claim";
import { createSecretStore } from "../../scripts/lib/auth/secret-store";
import { leaseRuntimeFromEnv } from "../lib/primary-lease";
import { claimPrimaryLease } from "../lib/primary-lease-claim";
import { LEASE_HOLDER_FILE, recordLeaseHolder } from "../lib/primary-lease-instance";

/** The checkout this server runs from: the machine row records the version read there. */
const ROOT_DIR = join(import.meta.dir, "..", "..");

let running = false;

function answer(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** The lease side of the claim: null when the lease is off, a refusal when its settings are incomplete. */
export function claimLeaseFromEnv(deps: {
  machineId: string;
  appDataDir: string;
  readSecret: (name: string) => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
}): { lease: ClaimLease | null } | { refused: string } {
  const runtime = leaseRuntimeFromEnv(deps);
  if (runtime.kind === "off") return { lease: null };
  if (runtime.kind === "broken") return { refused: `the primary lease settings are incomplete (${runtime.problem}): a claim never goes around the lease` };
  const { store, clocks } = runtime;
  return {
    lease: {
      begin: (opts) => claimPrimaryLease({ store, clocks, machineId: deps.machineId, sleep: (ms) => Bun.sleep(ms) }, opts),
      recordHolder: (nonce) => recordLeaseHolder(join(deps.appDataDir, LEASE_HOLDER_FILE), nonce),
    },
  };
}

export async function handlePrimaryClaim(req: Request, deps: { ctx: Pick<AppContext, "STATE_DIR" | "APP_DATA_DIR" | "machineStore">; env?: NodeJS.ProcessEnv }): Promise<Response> {
  if (running) return answer({ ok: false, outcome: "refused", code: "claim_in_progress", error: "a claim is running" }, 409);
  const role = getPrimaryRole();
  if (!role) return answer({ ok: false, outcome: "refused", code: "unavailable", error: "the primary role is not wired on this server" }, 503);
  const readSecret = (name: string) => createSecretStore({ stateDir: deps.ctx.STATE_DIR }).read(name);
  const leased = claimLeaseFromEnv({ machineId: deps.ctx.machineStore.upsertLocal().id, appDataDir: deps.ctx.APP_DATA_DIR, readSecret, env: deps.env });
  if ("refused" in leased) return answer({ ok: false, outcome: "refused", code: "lease_config_broken", error: leased.refused }, 409);
  // Taken before the first await: two requests in the same tick must not both get past the check.
  running = true;
  try {
    const body = await req.json().catch(() => ({})) as { force?: unknown };
    const report = await claimPrimary({
      role,
      rootDir: ROOT_DIR,
      hostname: osHostname(),
      stateDir: deps.ctx.STATE_DIR,
      receive: receiveChecksFor(deps.ctx.STATE_DIR, deps.ctx.APP_DATA_DIR),
      settings: claimSettingsFromEnv(),
      readSecret,
      lease: leased.lease,
      lastHeardFromPrimary: lastCallFromPrimary,
      force: body.force === true,
      restart: restartThisServerSoon,
    });
    return answer(report, report.ok ? 200 : 409);
  } finally {
    running = false;
  }
}

export function handlePrimaryRelease(): Response {
  // The same way out as the banner's "write anyway": it logs and tells the interface the wait is over.
  if (!releaseBootHoldByHand()) return answer({ ok: false, code: "not_waiting", error: "this server is not waiting for its nodes" }, 409);
  return answer({ ok: true }, 200);
}
