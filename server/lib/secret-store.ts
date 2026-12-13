/**
 * One "read a secret" interface, backed by two implementations: the macOS
 * Keychain, and an age-encrypted file on every other platform (the server
 * this fleet runs on once it becomes the primary, `nodo-principale-a-mano`
 * T3). Callers never know which one answered: they ask for
 * a name from the allowlist (the Keychain backend stores it as the account of
 * the fixed service `topics-secrets`).
 *
 * The closed list of names an installation accepts is NOT in this file
 * (regola zero: this source ships to every installation). It comes from the
 * caller, or from `allowed-secret-names.json` in the secrets dir (`resolveSecretsDir`) by default —
 * missing or empty, the store rejects every name, which is the safe default.
 * No real secret of this fleet is packed by this task; the acceptance bar
 * exercises a test value and a test allowlist only.
 *
 * Nothing here writes a value to a log, to the SQLite DB, or to a process's
 * argv: the macOS write goes through `security -i` (interactive mode reads
 * its command from stdin, never from argv, so `ps` never sees it during the
 * call), and what it stores is never the raw value but `b64:<base64>` — a
 * printable one-line form, so a multi-line value (an age identity is several
 * lines) can neither close the `-i` command early and smuggle a second one
 * in, nor make `security -w` answer in hex on the way back out. The age
 * identity travels to `age` the same way, via stdin, never as a `-i <path>`
 * argument. Every rejection path reports the NAME, never the value that came
 * with it.
 *
 * The age identity (the private key) is sourced once, lazily, from
 * `$CREDENTIALS_DIRECTORY` (systemd `LoadCredentialEncrypted=`, a tmpfs
 * mount that is gone once the unit stops); an explicit file path is accepted
 * for manual/dev use only, and is refused if its permissions let anyone but
 * its owner read it. There is deliberately NO environment-variable source: an
 * env var of the server is inherited by every child it spawns. Whichever source answers, the material stays in memory for
 * the life of the store and this module never writes it back to disk.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "./atomic-write";
import { resolveSecretsDir, resolveStateDir } from "./data-dir";
import { runBounded, SPAWN_TIMEOUT } from "./bounded-spawn";

export type SecretName = string;
export type SecretMap = Record<string, string>;

export interface SecretStore {
  /** Null for a name outside the allowlist (logged by name only) or one never packed. */
  read(name: SecretName): Promise<string | null>;
  /** Names outside the allowlist are refused one by one; the rest of the call still packs. */
  pack(entries: Partial<SecretMap>): Promise<void>;
  unpack(): Promise<SecretMap>;
}

/** The closed list a single installation accepts; `names` backs enumeration for the Keychain backend. */
export interface SecretAllowlist {
  readonly names: readonly string[];
  has(name: string): boolean;
}

/** True for a byte the `security -i` tokenizer or its hex output would treat specially (newline above all). */
export function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function createAllowlist(names: Iterable<string>): SecretAllowlist {
  // A name reaches the `security -i` command line quoted, so a control
  // character in one would be an injection the same way a value would: such a
  // name is never allowed, however the config got it.
  const list = Array.from(new Set(names)).filter((name) => !hasControlCharacter(name));
  const set = new Set(list);
  return { names: list, has: (name) => set.has(name) };
}

const EMPTY_ALLOWLIST: SecretAllowlist = createAllowlist([]);

const ALLOWED_NAMES_FILE = "allowed-secret-names.json";

/** Reads the installation's own list from its state dir; a missing or malformed file answers empty, never a guess. */
export function loadAllowlistFromStateDir(stateDir: string): SecretAllowlist {
  const path = join(resolveSecretsDir(stateDir), ALLOWED_NAMES_FILE);
  if (!existsSync(path)) return EMPTY_ALLOWLIST;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed) && parsed.every((n) => typeof n === "string")) return createAllowlist(parsed);
  } catch { /* malformed config answers empty, same as missing */ }
  return EMPTY_ALLOWLIST;
}

// --- macOS: one generic-password item per name, under a fixed service. ---

export interface CommandRunResult { status: number; stdout: string; stderr: string }
export type CommandRunner = (cmd: string, args: string[], stdinData?: string) => CommandRunResult;

const KEYCHAIN_SERVICE = "topics-secrets";
const COMMAND_TIMEOUT_MS = 15_000;

const defaultCommandRunner: CommandRunner = (cmd, args, stdinData) => {
  const r = Bun.spawnSync([cmd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: COMMAND_TIMEOUT_MS,
    stdin: stdinData === undefined ? undefined : Buffer.from(stdinData, "utf8"),
  });
  return { status: r.exitCode ?? 1, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") };
};

/**
 * Everything this store writes to the Keychain is `b64:<base64>`, and
 * nothing else is ever read back as a value. Two reasons, both measured on a
 * real Keychain: base64 has no quote, backslash or newline, so a multi-line
 * value cannot break out of the one-command-per-line stdin of `security -i`;
 * and it is all printable, so `security find-generic-password -w` answers
 * with the text itself instead of switching to its hex output (which it does
 * as soon as the stored data holds a byte below 0x20, handing the caller
 * hex digits where it expected the secret).
 */
const PAYLOAD_PREFIX = "b64:";
const PAYLOAD_SHAPE = /^b64:[A-Za-z0-9+/]*={0,2}$/;

function encodePayload(value: string): string {
  const payload = PAYLOAD_PREFIX + Buffer.from(value, "utf8").toString("base64");
  // The quoting below is only safe because of this shape: assert it rather
  // than trust it.
  if (!PAYLOAD_SHAPE.test(payload)) throw new Error("secret payload is not in the expected printable form");
  return payload;
}

/** An entry without the prefix was not written by this store, so it is an error, not a value. No "looks like hex" guessing. */
function decodePayload(raw: string, name: string): string {
  if (!raw.startsWith(PAYLOAD_PREFIX)) throw new Error(`secret "${name}" was not written by this store (missing payload prefix)`);
  return Buffer.from(raw.slice(PAYLOAD_PREFIX.length), "base64").toString("utf8");
}

/** `security` exit status for "item could not be found". */
const KEYCHAIN_NOT_FOUND_STATUS = 44;

/**
 * The stored text as the Keychain holds it; decoding is the caller's step.
 * Null means missing; any other failure (locked Keychain, timeout) is logged
 * as a read error, by name only, before it answers null.
 */
function keychainFindRaw(runner: CommandRunner, name: string): string | null {
  const r = runner("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"]);
  if (r.status === 0) return r.stdout.replace(/\n$/, "");
  if (r.status !== KEYCHAIN_NOT_FOUND_STATUS) console.warn(`[secret-store] keychain read error for "${name}": exit ${r.status}`);
  return null;
}

/**
 * One line of `security -i` is cut at a fixed buffer (4096 bytes in the
 * tool's own source); `-U` would then replace the old secret with a cut copy.
 * Stay well under it and refuse anything longer before `security` runs.
 */
const MAX_COMMAND_LINE = 3500;

function keychainRead(runner: CommandRunner, name: string): string | null {
  const raw = keychainFindRaw(runner, name);
  return raw === null ? null : decodePayload(raw, name);
}

/** Mirrors `security -i`'s own tokenizer: double-quoted words, backslash escapes inside them. */
function quoteForSecurityStdin(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * `security`'s interactive mode reads one command per line from stdin and
 * never places it in argv, so the secret value never reaches `ps` for the
 * life of the call. This is the only path `pack` uses to write a value.
 */
function keychainAdd(runner: CommandRunner, name: string, value: string): CommandRunResult {
  const payload = encodePayload(value);
  const command = [
    "add-generic-password", "-U",
    "-s", quoteForSecurityStdin(KEYCHAIN_SERVICE),
    "-a", quoteForSecurityStdin(name),
    "-w", quoteForSecurityStdin(payload),
  ].join(" ");
  const line = `${command}\n`;
  // `security -i` cuts a line at a byte count, not a character count: a
  // non-ASCII name can be under MAX_COMMAND_LINE in UTF-16 units and still
  // be over it once encoded.
  if (Buffer.byteLength(line, "utf8") > MAX_COMMAND_LINE) throw new Error(`secret "${name}" is too long for the Keychain backend: nothing was written`);
  const r = runner("security", ["-i"], line);
  if (r.status !== 0) return r;
  // Read it back: a write that "succeeded" but stored something else is a failure.
  if (keychainFindRaw(runner, name) !== payload) throw new Error(`keychain write for "${name}" did not read back identically`);
  return r;
}

export function createKeychainSecretStore(allowlist: SecretAllowlist, runner: CommandRunner = defaultCommandRunner): SecretStore {
  return {
    async read(name) {
      if (!allowlist.has(name)) { console.warn("[secret-store] rejected a name outside the allowlist"); return null; }
      return keychainRead(runner, name);
    },
    async pack(entries) {
      for (const [name, value] of Object.entries(entries)) {
        if (!allowlist.has(name)) { console.warn("[secret-store] refused to pack a name outside the allowlist"); continue; }
        if (value === undefined) continue;
        const r = keychainAdd(runner, name, value);
        if (r.status !== 0) throw new Error(`keychain write failed for "${name}": exit ${r.status}`);
      }
    },
    async unpack() {
      const out: SecretMap = {};
      for (const name of allowlist.names) {
        const value = keychainRead(runner, name);
        if (value !== null) out[name] = value;
      }
      return out;
    },
  };
}

// --- Everywhere else: one age-encrypted file holding the whole map. ---

export interface AgeRunResult { stdout: string; exitCode: number | null }
export type AgeRunner = (argv: string[], stdinData: string) => Promise<AgeRunResult>;

const defaultAgeRunner: AgeRunner = async (argv, stdinData) => {
  const r = await runBounded(argv, { stdinData, timeoutMs: SPAWN_TIMEOUT.query });
  return { stdout: r.stdout, exitCode: r.exitCode };
};

/** `age-keygen` writes this comment above the key it generated. */
function recipientFromIdentity(identity: string): string | null {
  const m = /^# public key:\s*(age1\S+)/m.exec(identity);
  return m ? m[1] : null;
}

/** The one failure `read`/`unpack` answer empty for; any other error (an insecure identity file, a runner that throws) still surfaces. */
class DecryptFailedError extends Error {}

/**
 * The whole ciphertext content, strictly: anything that isn't a plain
 * object of strings is a decrypt failure, not "no secrets yet" — a caller
 * that merged on top of a silently-dropped value (`pack`) would otherwise
 * throw away everything that didn't fit the shape.
 */
function parseSecretMapStrict(json: string): SecretMap {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { throw new DecryptFailedError("decrypted plaintext is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DecryptFailedError("decrypted plaintext is not a JSON object");
  }
  const out: SecretMap = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") throw new DecryptFailedError(`decrypted plaintext has a non-string value for "${name}"`);
    out[name] = value;
  }
  return out;
}

const CREDENTIALS_DIR_ENV = "CREDENTIALS_DIRECTORY";
const IDENTITY_CREDENTIAL_NAME = "secret-store-identity";

/** A file readable by anyone but its owner is refused outright: never trusted as an identity source. */
function readIdentityFile(path: string, opts: { fromCredentialsDir?: boolean } = {}): string {
  const mode = statSync(path).mode & 0o777;
  // Under the service's private credentials mount systemd adds an ACL for the service user, and the ACL
  // mask shows as group bits (0440): only "other" access is refused there; every other path stays strict.
  const forbidden = opts.fromCredentialsDir ? 0o007 : 0o077;
  if (mode & forbidden) throw new Error(`refusing identity file "${path}": readable by group or other (mode ${mode.toString(8)})`);
  return readFileSync(path, "utf8");
}

/**
 * In order: key material handed in directly, `$CREDENTIALS_DIRECTORY` (systemd's decrypted-at-startup
 * tmpfs credential), then an explicit path for manual/dev use. No source
 * here is a default that points at a real, pre-existing file: an
 * unprovisioned installation answers null.
 */
function resolveIdentity(opts: AgeSecretStoreOptions): string | null {
  if (opts.identity) return opts.identity;
  const credentialsDir = process.env[CREDENTIALS_DIR_ENV];
  if (credentialsDir) {
    const credentialPath = join(credentialsDir, IDENTITY_CREDENTIAL_NAME);
    if (existsSync(credentialPath)) return readIdentityFile(credentialPath, { fromCredentialsDir: true });
  }
  if (opts.identityPath && existsSync(opts.identityPath)) return readIdentityFile(opts.identityPath);
  return null;
}

export interface AgeSecretStoreOptions {
  allowlist: SecretAllowlist;
  /** Key material already unlocked by the caller; takes priority over every other source. */
  identity?: string;
  /** Manual/dev fallback only; permissions are checked, see `readIdentityFile`. */
  identityPath?: string;
  /** Where the packed, encrypted map lives. */
  secretsPath: string;
  run?: AgeRunner;
}

/** One queue per file path, shared by every store instance in the process. */
const pathLocks = new Map<string, Promise<unknown>>();

/**
 * The file's own identity, not the string that named it: `dir/x` and
 * `dir/./x`, or a path reached through a symlinked folder, must collapse to
 * the same key or two concurrent `pack`s on "the same" file never serialise.
 * The file itself may not exist yet, so only its folder is resolved through
 * the filesystem.
 */
function lockKeyFor(path: string): string {
  const dir = dirname(path);
  const resolvedDir = existsSync(dir) ? realpathSync(dir) : resolve(dir);
  return join(resolvedDir, basename(path));
}

async function withPathLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const key = lockKeyFor(path);
  const previous = pathLocks.get(key) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.catch(() => undefined);
  pathLocks.set(key, tail);
  try {
    return await result;
  } finally {
    if (pathLocks.get(key) === tail) pathLocks.delete(key);
  }
}

export function createAgeSecretStore(opts: AgeSecretStoreOptions): SecretStore {
  const run = opts.run ?? defaultAgeRunner;
  let cachedIdentity: string | null = null;
  let identityResolved = false;
  const identity = (): string | null => {
    if (identityResolved) return cachedIdentity;
    cachedIdentity = resolveIdentity(opts);
    identityResolved = true;
    return cachedIdentity;
  };

  /** The decrypted map, kept after the first `unpack`; `pack` replaces it with the fresh truth instead of leaving it stale. */
  let cachedMap: SecretMap | null = null;

  /**
   * Throws when the file exists but did not decrypt (bad exit, timeout, wrong
   * identity, or plaintext that isn't a plain object of strings): a caller
   * that would otherwise merge on top of this result — `pack` — must never
   * treat that failure as "no secrets yet" and overwrite the file with only
   * what it just packed.
   */
  const decryptOrThrow = async (readOpts: { fresh?: boolean } = {}): Promise<SecretMap> => {
    if (cachedMap && !readOpts.fresh) return cachedMap;
    const id = identity();
    if (!id || !existsSync(opts.secretsPath)) return {};
    // Identity travels via stdin ("-i -"); the ciphertext path is the only
    // thing age sees in its argv, and that path carries no secret.
    const { stdout, exitCode } = await run(["age", "-d", "-i", "-", opts.secretsPath], id);
    if (exitCode !== 0 || !stdout.trim()) {
      throw new DecryptFailedError(`secrets file exists but did not decrypt (age exited ${exitCode})`);
    }
    // The WHOLE file map: names outside the current allowlist stay in it, so a
    // narrower store never destroys them on rewrite. The outputs filter instead.
    cachedMap = parseSecretMapStrict(stdout);
    return cachedMap;
  };

  /** Same decryption, but a failure answers empty: the behaviour `read`/`unpack` have always had. */
  const decrypt = async (): Promise<SecretMap> => {
    try {
      return await decryptOrThrow();
    } catch (err) {
      if (err instanceof DecryptFailedError) {
        // Missing and unreadable are different things: say which one this is.
        console.warn(`[secret-store] read error: ${err.message}`);
        return {};
      }
      throw err;
    }
  };

  return {
    async read(name) {
      if (!opts.allowlist.has(name)) { console.warn("[secret-store] rejected a name outside the allowlist"); return null; }
      return (await decrypt())[name] ?? null;
    },
    async pack(entries) {
      const id = identity();
      if (!id) throw new Error("age identity is not unlocked: nothing was packed");
      const admitted: SecretMap = {};
      for (const [name, value] of Object.entries(entries)) {
        if (!opts.allowlist.has(name)) { console.warn("[secret-store] refused to pack a name outside the allowlist"); continue; }
        if (value !== undefined) admitted[name] = value;
      }
      // Nothing admitted: leave the file untouched instead of rewriting it.
      if (Object.keys(admitted).length === 0) return;
      await withPathLock(opts.secretsPath, async () => {
        // The recipient is DERIVED from the key, never trusted from its comment.
        const derived = await run(["age-keygen", "-y", "-"], id);
        const recipient = derived.stdout.trim();
        if (derived.exitCode !== 0 || !recipient.startsWith("age1")) throw new Error("could not derive the age recipient from the identity: nothing was packed");
        const commented = recipientFromIdentity(id);
        if (commented && commented !== recipient) throw new Error("age identity does not match its own public-key comment: nothing was packed");
        // Re-read from disk inside the lock: another pack may have written since the cache was filled.
        const next: SecretMap = { ...(await decryptOrThrow({ fresh: true })), ...admitted };
        const { stdout, exitCode } = await run(["age", "-a", "-r", recipient], JSON.stringify(next));
        if (exitCode !== 0 || !stdout) throw new Error("age encryption failed");
        mkdirSync(dirname(opts.secretsPath), { recursive: true, mode: 0o700 });
        writeFileAtomic(opts.secretsPath, stdout, { mode: 0o600 });
        cachedMap = next;
      });
    },
    async unpack() {
      const out: SecretMap = {};
      for (const [name, value] of Object.entries(await decrypt())) {
        if (opts.allowlist.has(name)) out[name] = value;
      }
      return out;
    },
  };
}

export interface CreateSecretStoreOptions {
  platform?: NodeJS.Platform;
  stateDir?: string;
  allowlist?: SecretAllowlist;
  identity?: string;
  identityPath?: string;
  secretsPath?: string;
}

/** Picks the backend by platform; every default below is generic and answers empty until someone provisions it. */
export function createSecretStore(opts: CreateSecretStoreOptions = {}): SecretStore {
  const platform = opts.platform ?? process.platform;
  const stateDir = opts.stateDir ?? resolveStateDir(process.cwd());
  const allowlist = opts.allowlist ?? loadAllowlistFromStateDir(stateDir);
  if (platform === "darwin") return createKeychainSecretStore(allowlist);
  return createAgeSecretStore({
    allowlist,
    identity: opts.identity,
    identityPath: opts.identityPath,
    secretsPath: opts.secretsPath ?? join(resolveSecretsDir(stateDir), "secrets.age"),
  });
}
