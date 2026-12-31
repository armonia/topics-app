import { cloudConfigDirs, pickDirLoginAsync } from "./creds";
import { runBounded } from "../../../scripts/lib/git/bounded-spawn";
import { createSecretCache, isLastingAnswer, keychainStamp } from "../../../scripts/lib/auth/secret-cache";
import { defaultKeychainUnlocked } from "../../../scripts/lib/auth/keychain-unlocked";

export { defaultKeychainUnlocked };

export interface CloudProbeResult {
  present: boolean;
  locked: boolean;
  /** The command did not answer in time: the beat skipped this reading (and the gate says so in the log). */
  skipped?: "timeout";
}

// The item is looked for again only when the Keychain changed (secret-cache.ts).
const presence = createSecretCache<CloudProbeResult>();

/** Deadline of the heartbeat's Keychain question. */
export const CLOUD_PROBE_TIMEOUT_MS = 5_000;

export interface CloudProbeDeps {
  unlocked?: () => boolean | null;
  /** The system command runner; injectable so a test can stand in a command that never answers. */
  run?: typeof runBounded;
  timeoutMs?: number;
}

/**
 * The heartbeat's version of the cloud credential read: the same answers as the boot read
 * (`keychain-boot-probe.ts`), but the `security` command runs asynchronously with a deadline, so a
 * saturated machine (20/12/2026: load 153 on 12 cores) cannot stop the server's loop. A command
 * that does not answer in time gives `skipped: "timeout"`, never a wait.
 */
export async function cloudCredentialsProbeAsync(deps: CloudProbeDeps = {}): Promise<CloudProbeResult> {
  const no: CloudProbeResult = { present: false, locked: false };
  if (process.env.TOPICS_CLAUDE_CLOUD === "0") return no;
  const dirs = cloudConfigDirs();
  if (dirs.length > 0) return { present: (await pickDirLoginAsync(dirs)) !== null, locked: false };
  if (process.platform !== "darwin" || process.env.TOPICS_CREDENTIALS_KEYCHAIN === "0") return no;
  // A locked Keychain is seen without `security`, which would open the password dialog: no call, retry next beat.
  if ((deps.unlocked ?? defaultKeychainUnlocked)() === false) return no;
  const run = deps.run ?? runBounded;
  const stamp = keychainStamp();
  const hit = presence.get("login", stamp);
  if (hit) return hit;
  const r = await run(["security", "find-generic-password", "-s", "Claude Code-credentials"], { stdout: "ignore", stderr: "ignore", timeoutMs: deps.timeoutMs ?? CLOUD_PROBE_TIMEOUT_MS });
  if (r.timedOut) return { present: false, locked: false, skipped: "timeout" };
  if (isLastingAnswer(r.exitCode)) presence.set("login", stamp, { present: r.exitCode === 0, locked: false });
  return { present: r.exitCode === 0, locked: r.exitCode !== 0 && r.exitCode !== 44 };
}
