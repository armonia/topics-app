import { cloudConfigDirs, pickDirLoginAsync } from "./creds";
import { runBounded } from "../../lib/bounded-spawn";
import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";

// Opened once: a dlopen per read leaks a few MB a day while the cloud stays off.
type Sec = { SecKeychainCopyDefault: (out: Pointer) => number; SecKeychainGetStatus: (k: bigint, out: Pointer) => number; CFRelease: (k: bigint) => void };
let sec: Sec | null | undefined;
function security(): Sec | null {
  if (sec !== undefined) return sec;
  try {
    const s = dlopen("/System/Library/Frameworks/Security.framework/Security", {
      SecKeychainCopyDefault: { args: [FFIType.ptr], returns: FFIType.i32 },
      SecKeychainGetStatus: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    });
    const c = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
      CFRelease: { args: [FFIType.u64], returns: FFIType.void },
    });
    sec = { ...s.symbols, ...c.symbols } as Sec;
  } catch {
    sec = null;
  }
  return sec;
}

/**
 * Is the default Keychain unlocked? Asked to the Security framework, which answers without any
 * dialog (the `security` tool opens the password prompt on a locked Keychain, even to search).
 * `null` = could not tell (not macOS, framework call failed).
 */
export function defaultKeychainUnlocked(): boolean | null {
  if (process.platform !== "darwin") return null;
  const lib = security();
  if (!lib) return null;
  const ref = new BigUint64Array(1);
  if (lib.SecKeychainCopyDefault(ptr(ref)) !== 0 || ref[0] === 0n) return null;
  try {
    const status = new Uint32Array(1);
    if (lib.SecKeychainGetStatus(ref[0], ptr(status)) !== 0) return null;
    return (status[0] & 1) === 1; // kSecUnlockStateStatus
  } finally {
    lib.CFRelease(ref[0]);
  }
}

export interface CloudProbeResult {
  present: boolean;
  locked: boolean;
  /** The command did not answer in time: the beat skipped this reading (and the gate says so in the log). */
  skipped?: "timeout";
}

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
  const r = await run(["security", "find-generic-password", "-s", "Claude Code-credentials"], { stdout: "ignore", stderr: "ignore", timeoutMs: deps.timeoutMs ?? CLOUD_PROBE_TIMEOUT_MS });
  if (r.timedOut) return { present: false, locked: false, skipped: "timeout" };
  return { present: r.exitCode === 0, locked: r.exitCode !== 0 && r.exitCode !== 44 };
}
