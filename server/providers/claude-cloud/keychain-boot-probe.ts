import { cloudConfigDirs, pickDirLogin } from "./creds";
import { defaultKeychainUnlocked } from "./keychain-status";

/**
 * BOOT-ONLY cloud credential read. Synchronous on purpose: `cloudEnabled()` must be known before the
 * server listens. The heartbeat never calls it: it uses `cloudCredentialsProbeAsync` (keychain-status.ts),
 * which runs the command asynchronously with a deadline.
 *
 * Is the cloud reachable from this machine? Claude Code's own login in the Keychain, the
 * same credential `claude --cloud` uses. `TOPICS_CLAUDE_CLOUD=0` switches it off.
 */
export function cloudCredentialsPresent(): boolean { return cloudCredentialsProbe().present; }
/** The same read, plus `locked`: any Keychain answer that is neither found nor "item not found" (44). */
export function cloudCredentialsProbe(unlocked: () => boolean | null = defaultKeychainUnlocked): { present: boolean; locked: boolean } {
  const no = { present: false, locked: false };
  if (process.env.TOPICS_CLAUDE_CLOUD === "0") return no;
  if (cloudConfigDirs().length > 0) return { present: pickDirLogin(cloudConfigDirs()) !== null, locked: false };
  if (process.platform !== "darwin" || process.env.TOPICS_CREDENTIALS_KEYCHAIN === "0") return no;
  // A locked Keychain is seen without `security`, which would open the password dialog.
  if (unlocked() === false) return no;
  // One synchronous call with a timeout, at boot only.
  const probe = Bun.spawnSync(["security", "find-generic-password", "-s", "Claude Code-credentials"], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
  return { present: probe.exitCode === 0, locked: probe.exitCode !== 0 && probe.exitCode !== 44 };
}
