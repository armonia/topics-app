/**
 * Where the person's PUBLIC signing key lives, and who may change it (cards 023cba88, b08e24b5).
 *
 * The server keeps the public half only, in a file of its own home. On macOS the private half sits in the
 * Secure Enclave (P-256, every signature asks for Touch ID or the Mac password), so a process of the same
 * user cannot sign. It could still try to REPLACE the public key, so a change needs the current key's
 * signature or a code sent on the owner's verified channel (`person-key-code.ts`). Elsewhere the key is
 * Ed25519 and the app holds it in the system keychain.
 *
 * Every observed change of the key (none to one, one to another, one to none)
 * is logged and broadcast, so a registration nobody expected is on the person's
 * screen and not only in a file.
 */
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { topicsHome } from "../../scripts/lib/state/daemon-state";

const ED25519_KEY_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface RegisteredKey { raw: string }

export interface PublicKeyStore {
  /** The registered key, or null when there is none or it cannot be read (an error never means "enrolled"). */
  read(): Promise<RegisteredKey | null> | RegisteredKey | null;
  write(raw: string, replace: boolean): Promise<void> | void;
}

function personKeyPath(home: string = topicsHome()): string {
  return join(home, "person-key.pub");
}

const P256_KEY_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

// The Ed25519 points of order 1, 2, 4 and 8, with the two non-canonical spellings of them (y >= p); the list
// libsodium refuses. The top bit of the last byte is the sign of x, so each entry covers two encodings.
const SMALL_ORDER_POINTS = new Set([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

/** Against such a key one fixed signature verifies any message: it proves nothing about who signed. */
function hasSmallOrder(raw: Buffer): boolean {
  const y = Buffer.from(raw);
  y[31]! &= 0x7f;
  return SMALL_ORDER_POINTS.has(y.toString("hex"));
}

/**
 * The raw key as a verifying key: 32 bytes are Ed25519, 64 bytes (x then y) are P-256 as the Secure
 * Enclave exports them. Null for anything else, an Ed25519 key of small order included.
 */
export function toPublicKey(rawBase64: string): KeyObject | null {
  try {
    const raw = Buffer.from(rawBase64.trim(), "base64");
    if (raw.length === 32) return hasSmallOrder(raw) ? null : createPublicKey({ key: Buffer.concat([ED25519_KEY_PREFIX, raw]), format: "der", type: "spki" });
    if (raw.length === 64) return createPublicKey({ key: Buffer.concat([P256_KEY_PREFIX, Buffer.from([4]), raw]), format: "der", type: "spki" });
    return null;
  } catch { return null; }
}

/** The first 16 hex digits of the sha256 of the raw key: names a key without revealing it. */
export function keyFingerprint(rawBase64: string): string {
  return createHash("sha256").update(Buffer.from(rawBase64.trim(), "base64")).digest("hex").slice(0, 16);
}

function fileStore(home: string): PublicKeyStore {
  const path = personKeyPath(home);
  return {
    read() {
      if (!existsSync(path)) return null;
      try {
        const raw = readFileSync(path, "utf8").trim();
        return toPublicKey(raw) ? { raw } : null;
      } catch { return null; }
    },
    write(raw, replace) {
      mkdirSync(dirname(path), { recursive: true });
      // `wx`: the first registration must not overwrite a key another request wrote a moment ago.
      writeFileSync(path, `${raw}\n`, { mode: 0o600, flag: replace ? "w" : "wx" });
      try { chmodSync(path, 0o600); } catch { /* best effort on filesystems without modes */ }
    },
  };
}

// --- Root anchor (card b08e24b5) ---
//
// A file in the user's home is writable by every process of the user, agents included: one that writes its
// own key there would sign as the person. On macOS the public key therefore lives in a file only root can
// write, installed behind the administrator prompt (Touch ID or the Mac password): a gesture an agent cannot
// make. The server READS it only when the file and its folder belong to root and nobody else may write them.

const MAC_ROOT_FILE = "/Library/Application Support/Topics/person-key.pub";

let anchorOverride: string | null | undefined;
/**
 * The root-owned file that anchors the key, or null where this installation has none. On macOS it is always
 * on and no environment switch turns it off: the server's environment is a file of the user, so a switch
 * there is a switch an agent can flip.
 */
export function rootAnchorPath(): string | null {
  if (anchorOverride !== undefined) return anchorOverride;
  // The test preload sets this on the global object: it cannot come from an environment variable or a file.
  if ((globalThis as Record<string, unknown>).__topicsTestNoRootAnchor === true) return null;
  return process.platform === "darwin" ? MAC_ROOT_FILE : null;
}

/** @internal tests name another anchor path, or `null` for none; `undefined` restores the real rule. */
export function setRootAnchorForTests(path: string | null | undefined): void { anchorOverride = path; }

let trustedOwnerUid = 0;
/** @internal tests cannot create a file owned by root: they name the uid they run as. */
export function trustFileOwnerForTests(uid: number | null): void { trustedOwnerUid = uid ?? 0; }

/** True when `path` is a plain entry of the trusted owner that no group or other user can write. */
function ownedAndClosed(path: string, kind: "file" | "dir"): boolean {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || (kind === "file" ? !st.isFile() : !st.isDirectory())) return false;
    return st.uid === trustedOwnerUid && (st.mode & 0o022) === 0;
  } catch { return false; }
}

/** The text at `path`, only when file and folder are root-owned and closed. */
function readClosed(path: string): string | null {
  if (!ownedAndClosed(path, "file") || !ownedAndClosed(dirname(path), "dir")) return null;
  try { return readFileSync(path, "utf8").trim(); } catch { return null; }
}

/** The person confirmed the prompt and the file still does not say what they confirmed. */
export class RootFileNotWritten extends Error {}

/** «Done» is what the file says, never how the prompt ended: the file is read back. */
async function installAndReadBack(install: RootInstaller, path: string, content: string, prompt?: string): Promise<void> {
  await install(path, content, prompt);
  if (readClosed(path) !== content) throw new RootFileNotWritten("the administrator prompt was confirmed but the file was not written: nothing changed, try again");
}

function rootStore(path: string, install: RootInstaller | null): PublicKeyStore {
  return {
    read() {
      try {
        const raw = readClosed(path);
        if (raw === null) return null;
        // Only the Secure Enclave curve is accepted here: a 32-byte Ed25519 key is a software key.
        return Buffer.from(raw, "base64").length === 64 && toPublicKey(raw) ? { raw } : null;
      } catch { return null; }
    },
    async write(raw) {
      if (!install) throw new Error("no way to install the key behind an administrator prompt on this system");
      await installAndReadBack(install, path, raw);
    },
  };
}

/** Puts the key at `path` as a root-owned file; it resolves only if the person confirmed. */
export type RootInstaller = (path: string, rawKey: string, prompt?: string) => Promise<void>;

/**
 * macOS: `osascript` asks for the administrator password (Touch ID or the Mac password) and installs the
 * file as root. The key travels inside the command, never through a file the user owns, so a process of the
 * user cannot swap it between the prompt and the install.
 */
/** The text of the administrator prompt: it names the key, so the person sees which one they confirm. */
export function adminPromptText(rawKey: string): string {
  return `Topics: register the key that signs your actions. Key fingerprint ${keyFingerprint(rawKey)}`;
}

/** How long the prompt may stay unanswered: far longer than typing a password, so it never cuts a confirmed install. */
const PROMPT_LIMIT_MS = 15 * 60_000;

/** How `osascript` is started; tests stand in for it. */
type SpawnPrompt = (options: { cmd: string[]; stdout: "ignore"; stderr: "ignore"; timeout: number }) => { exited: Promise<number> };

/**
 * The installer behind the macOS prompt. The limit on the process also counts the wait for the password, so it
 * is long; a prompt left open ends by itself and no longer holds back the next one. One prompt at a time.
 */
export function adminPromptInstaller(spawn: SpawnPrompt = (options) => Bun.spawn(options), platform: string = process.platform): RootInstaller {
  let open = false;
  return async (path, rawKey, prompt) => {
    if (platform !== "darwin") throw new Error("the administrator prompt exists only on macOS");
    if (!/^[A-Za-z0-9+/=_:,.-]+$/.test(rawKey) || (prompt !== undefined && !/^[A-Za-z0-9 .,:()-]+$/.test(prompt)) || /["'\\$`\n]/.test(path)) throw new Error("unsafe key or path");
    if (open) throw new Error("an administrator prompt is already open on the Mac");
    const dir = dirname(path);
    const tmp = `${dir}/.person-key.tmp`;
    // A temporary file left behind goes first, and a failed step takes its own with it.
    const steps = `mkdir -p "${dir}" && rm -f "${tmp}" && printf '%s\\n' '${rawKey}' > "${tmp}" && chown root:wheel "${tmp}" && chmod 644 "${tmp}" && chmod 755 "${dir}" && mv -f "${tmp}" "${path}"`;
    const shell = `${steps} || { rm -f "${tmp}"; exit 1; }`;
    const script = `do shell script "${shell.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" with prompt "${prompt ?? adminPromptText(rawKey)}" with administrator privileges`;
    open = true;
    try {
      const proc = spawn({ cmd: ["/usr/bin/osascript", "-e", script], stdout: "ignore", stderr: "ignore", timeout: PROMPT_LIMIT_MS });
      if ((await proc.exited) !== 0) throw new Error("the administrator prompt was not confirmed");
    } finally { open = false; }
  };
}

export const installBehindAdminPrompt: RootInstaller = adminPromptInstaller();

let rootInstaller: RootInstaller | null = process.platform === "darwin" ? installBehindAdminPrompt : null;
/** @internal tests stand in for the person who confirms the prompt (or does not). */
export function setRootInstallerForTests(next: RootInstaller | null): void { rootInstaller = next; }

/** The folder of the root-owned files, or null where no root anchor exists. */
export function rootFolder(): string | null {
  const anchor = rootAnchorPath();
  return anchor ? dirname(anchor) : null;
}

/** The text of a root-owned file of the folder, only when file and folder are root-owned and closed. */
export function readRootFile(name: string): string | null {
  const dir = rootFolder();
  if (!dir) return null;
  return readClosed(join(dir, name));
}

/** Writes a root-owned file of the folder, behind the administrator prompt. Throws when the person does not confirm. */
export async function writeRootFile(name: string, content: string, prompt: string): Promise<void> {
  const dir = rootFolder();
  if (!dir || !rootInstaller) throw new Error("no way to install a root-owned file on this system");
  await installAndReadBack(rootInstaller, join(dir, name), content, prompt);
}

/** The store this server uses: the root-owned file where the anchor is on, else one file in the home. */
export function personKeyStore(home: string = topicsHome()): PublicKeyStore {
  const anchor = rootAnchorPath();
  return anchor ? rootStore(anchor, rootInstaller) : fileStore(home);
}

// --- Change observation ---

type PersonKeyChange = { type: "person-key:changed"; from: string | null; to: string | null };

let lastSeen: string | null | undefined;
let listener: ((change: PersonKeyChange) => void) | null = null;

/** The server wires its broadcast here once; a change observed later is sent through it. */
export function onPersonKeyChange(next: ((change: PersonKeyChange) => void) | null): void {
  listener = next;
}

/**
 * Compares what a read (or the registration route) saw with the last value seen.
 * The first look at a boot only records: nothing changed that this process knows of.
 */
export function observePersonKey(raw: string | null): string | null {
  const fingerprint = raw ? keyFingerprint(raw) : null;
  if (lastSeen === undefined) { lastSeen = fingerprint; return fingerprint; }
  if (fingerprint === lastSeen) return fingerprint;
  const from = lastSeen;
  lastSeen = fingerprint;
  console.warn(`[person-key] the registered key changed: ${from ?? "none"} -> ${fingerprint ?? "none"}`);
  try { listener?.({ type: "person-key:changed", from, to: fingerprint }); } catch { /* a dead socket never blocks a check */ }
  return fingerprint;
}

/** The registered key right now, with the change (if any) observed. */
export async function currentPersonKey(home: string = topicsHome()): Promise<{ raw: string; key: KeyObject } | null> {
  const found = await personKeyStore(home).read();
  observePersonKey(found?.raw ?? null);
  const key = found ? toPublicKey(found.raw) : null;
  return found && key ? { raw: found.raw, key } : null;
}
