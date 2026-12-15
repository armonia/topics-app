/**
 * Whether the Claude cloud may take a card FIRST, read from the same verdict
 * Jarvis' placement uses (`usage-hub/src/placement.mjs#quotaVerdict`: an account
 * under 90% of its week, read less than 2 h ago). The threshold lives there and
 * only there: this file runs `placement --cloud-quota` and keeps its answer.
 *
 * Three answers:
 *  - `ok`: fresh reading under the threshold, the cloud goes first;
 *  - `over`: the verdict says no (every account over the threshold, or every
 *    reading stale), the cloud is not chosen at all;
 *  - `unknown`: no verdict (no usage-hub on this machine, the command failed,
 *    unreadable output, or our own cached answer went old): the order stays
 *    the previous one (nodes, then the cloud on the provider hold alone).
 *
 * The command runs asynchronously and the dispatcher reads the cache, so a
 * dispatch tick never waits on a child process.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export type CloudQuota = "ok" | "over" | "unknown";

/** How often the verdict is asked again. */
export const CLOUD_QUOTA_REFRESH_MS = 60_000;
/** A cached answer older than this is no answer: `unknown`. */
export const CLOUD_QUOTA_MAX_AGE_MS = 5 * 60_000;

/** The verdict's JSON (`{ ok: true, ... }` or `{ ok: false, why }`) turned into an answer; anything else is `unknown`. */
export function parseCloudQuota(stdout: string): CloudQuota {
  try {
    const v = JSON.parse(stdout) as { ok?: unknown };
    if (v?.ok === true) return "ok";
    if (v?.ok === false) return "over";
  } catch { /* unreadable: unknown */ }
  return "unknown";
}

type Run = (bin: string, cb: (err: Error | null, stdout: string) => void) => void;

const defaultRun: Run = (bin, cb) => {
  execFile(bin, ["--cloud-quota"], { timeout: 15_000, encoding: "utf8" }, (err, stdout) => cb(err, String(stdout ?? "")));
};

/** A cached reader: returns the last answer at once and refreshes it in the background. */
export function createCloudQuotaReader(opts: {
  bin?: string;
  run?: Run;
  now?: () => number;
} = {}): () => CloudQuota {
  const bin = opts.bin ?? process.env.TOPICS_PLACEMENT_BIN ?? join(homedir(), ".claude", "jarvis", "tools", "usage-hub", "bin", "placement");
  const run = opts.run ?? defaultRun;
  const now = opts.now ?? Date.now;
  let last: { at: number; value: CloudQuota } | null = null;
  let askedAt = -Infinity;
  let pending = false;
  return () => {
    const t = now();
    if (!pending && t - askedAt >= CLOUD_QUOTA_REFRESH_MS) {
      pending = true;
      askedAt = t;
      try {
        run(bin, (err, stdout) => {
          pending = false;
          last = { at: now(), value: err ? "unknown" : parseCloudQuota(stdout) };
        });
      } catch {
        pending = false;
        last = { at: t, value: "unknown" };
      }
    }
    if (!last || t - last.at > CLOUD_QUOTA_MAX_AGE_MS) return "unknown";
    return last.value;
  };
}
