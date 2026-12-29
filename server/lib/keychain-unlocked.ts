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
