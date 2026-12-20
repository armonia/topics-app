import { cloudConfigDirs, pickDirLogin } from "./creds";
import { dlopen, FFIType, ptr } from "bun:ffi";

// Opened once: a dlopen per read leaks a few MB a day while the cloud stays off.
type Sec = { SecKeychainCopyDefault: (out: Parameters<typeof ptr>[0]) => number; SecKeychainGetStatus: (k: bigint, out: Parameters<typeof ptr>[0]) => number; CFRelease: (k: bigint) => void };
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

/**
 * Is the cloud reachable from this machine? Claude Code's own login in the Keychain, the
 * same credential `claude --cloud` uses. `TOPICS_CLAUDE_CLOUD=0` switches it off.
 */
export function cloudCredentialsPresent(): boolean { return cloudCredentialsProbe().present; }
/** The same read, plus `locked`: any Keychain answer that is neither found nor "item not found" (44), so the heartbeat backs off. */
export function cloudCredentialsProbe(unlocked: () => boolean | null = defaultKeychainUnlocked): { present: boolean; locked: boolean } {
  const no = { present: false, locked: false };
  if (process.env.TOPICS_CLAUDE_CLOUD === "0") return no;
  if (cloudConfigDirs().length > 0) return { present: pickDirLogin(cloudConfigDirs()) !== null, locked: false };
  if (process.platform !== "darwin" || process.env.TOPICS_CREDENTIALS_KEYCHAIN === "0") return no;
  // A locked Keychain is seen without `security`, which would open the password dialog: no call, retry next beat.
  if (unlocked() === false) return no;
  // One synchronous call with a timeout: at boot, then at most once per heartbeat while the cloud is off.
  const probe = Bun.spawnSync(["security", "find-generic-password", "-s", "Claude Code-credentials"], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
  return { present: probe.exitCode === 0, locked: probe.exitCode !== 0 && probe.exitCode !== 44 };
}
