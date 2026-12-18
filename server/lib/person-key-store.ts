/**
 * Where the person's PUBLIC signing key lives, and who may change it (card 023cba88).
 *
 * The trust anchor is the place the key is registered, not the signature check
 * on top of it. A key kept in a file the server's own user can write is a key
 * any process of that user can register first (a bare curl before the app, or a
 * copied file), so on macOS the server holds no registration door at all:
 * the app writes its public half into the system keychain and the server only
 * READS it back. Elsewhere there is no such store, and the key stays in a file
 * private to the owner, registered by the route (first key wins, a change needs
 * the current key's signature).
 *
 * Every observed change of the key (none to one, one to another, one to none)
 * is logged and broadcast, so a registration nobody expected is on the person's
 * screen and not only in a file.
 */
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { topicsHome } from "../services/daemon-state";

const ED25519_KEY_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The service and account the app stores the public key under in the system keychain. */
const KEYCHAIN_SERVICE = "io.armonia.topics";
const KEYCHAIN_ACCOUNT = "person-public-key";
const KEYCHAIN_TIMEOUT_MS = 3_000;
/** How long a keychain read is reused: the `security` tool costs a process per call. */
const KEYCHAIN_CACHE_MS = 5_000;

export interface RegisteredKey { raw: string }

export interface PublicKeyStore {
  /** The registered key, or null when there is none or it cannot be read (an error never means "enrolled"). */
  read(): Promise<RegisteredKey | null> | RegisteredKey | null;
  /** Present only where the server may register a key itself (not on macOS). */
  write?(raw: string, replace: boolean): void;
}

function personKeyPath(home: string = topicsHome()): string {
  return join(home, "person-key.pub");
}

/** The raw key as a verifying key, or null when it is not 32 bytes of base64. */
export function toPublicKey(rawBase64: string): KeyObject | null {
  try {
    const raw = Buffer.from(rawBase64.trim(), "base64");
    if (raw.length !== 32) return null;
    return createPublicKey({ key: Buffer.concat([ED25519_KEY_PREFIX, raw]), format: "der", type: "spki" });
  } catch { return null; }
}

/** The first 16 hex digits of the sha256 of the raw key: names a key without revealing it. */
export function keyFingerprint(rawBase64: string): string {
  return createHash("sha256").update(Buffer.from(rawBase64.trim(), "base64")).digest("hex").slice(0, 16);
}

/**
 * The key this server has already trusted, kept in the owner's home. A key seen once is pinned: from then on
 * a keychain that reads empty or holds another key is a refusal, never the compat door (an agent can delete
 * or add a keychain item without a prompt, so "no key" must not mean "no check" once there was one).
 * Clearing the pin is the owner's gesture: remove this file and restart the server.
 */
function pinPath(home: string): string {
  return join(home, "person-key.pin");
}

export function readPinnedKey(home: string = topicsHome()): string | null {
  try {
    const raw = readFileSync(pinPath(home), "utf8").trim();
    return toPublicKey(raw) ? raw : null;
  } catch { return null; }
}

export function writePinnedKey(home: string, raw: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(pinPath(home), `${raw.trim()}\n`, { mode: 0o600 });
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

function keychainStore(bin: string): PublicKeyStore {
  let cached: { at: number; value: RegisteredKey | null } | null = null;
  return {
    async read() {
      const now = Date.now();
      if (cached && now - cached.at < KEYCHAIN_CACHE_MS) return cached.value;
      let value: RegisteredKey | null = null;
      try {
        const proc = Bun.spawn({
          cmd: [bin, "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
          stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: KEYCHAIN_TIMEOUT_MS,
        });
        const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        const raw = out.trim();
        if (code === 0 && toPublicKey(raw)) value = { raw };
      } catch { /* any failure reads as no key */ }
      cached = { at: Date.now(), value };
      return value;
    },
  };
}

let keychain: { bin: string; store: PublicKeyStore } | null = null;

/**
 * The store this machine uses. macOS reads the keychain; every other platform
 * keeps the file. `TOPICS_PERSON_KEY_STORE` (`file` or `keychain`) and
 * `TOPICS_PERSON_KEY_SECURITY_BIN` exist so tests can exercise either one on any
 * machine without touching the real keychain.
 */
export function personKeyStore(home: string = topicsHome()): PublicKeyStore {
  const forced = process.env.TOPICS_PERSON_KEY_STORE;
  const useKeychain = forced === "keychain" || (forced !== "file" && process.platform === "darwin");
  if (!useKeychain) return fileStore(home);
  const bin = process.env.TOPICS_PERSON_KEY_SECURITY_BIN || "security";
  if (!keychain || keychain.bin !== bin) keychain = { bin, store: keychainStore(bin) };
  return keychain.store;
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
