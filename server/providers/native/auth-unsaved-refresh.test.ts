/**
 * A renewal the disk refused must not lose the rotated refresh token.
 *
 * The refresh token rotates: once the endpoint answers, the one on disk is
 * dead. When the write failed, the new pair was returned once and forgotten,
 * so the next renewal re-read the dead token and the user had to /login.
 * All tokens here are fake; the token endpoint is a stubbed `fetch`.
 * @covers MP-AUTH-01
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as auth from "./auth";
import { securityArgs } from "../../../tests/helpers/security-stdin";

const HOME_VERA = process.env.HOME;
const KEYCHAIN_VERA = process.env.TOPICS_CREDENTIALS_KEYCHAIN;
const realFetch = globalThis.fetch;
const realError = console.error;
let homeDir: string;
let claudeDir: string;
let credentialsPath: string;
let logged: string[];
let refusing = false;
let previousFile: string | null = null;

function writeExpired(accessToken: string, refreshToken: string) {
  writeFileSync(credentialsPath, JSON.stringify({
    claudeAiOauth: { accessToken, refreshToken, expiresAt: Date.now() - 1000 },
  }));
}

/** A token endpoint that rotates: each refresh token works exactly once. */
function rotatingEndpoint(chain: Record<string, { access: string; refresh: string; expiresIn?: number }>) {
  const used = new Set<string>();
  const calls: string[] = [];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    const sent = JSON.parse(String(init?.body ?? "{}")).refresh_token as string;
    calls.push(sent);
    const next = chain[sent];
    if (!next || used.has(sent)) {
      return new Response('{"error":"invalid_grant"}', { status: 400 });
    }
    used.add(sent);
    if (refusing && statSync(credentialsPath, { throwIfNoEntry: false })?.isFile()) {
      // The save fails on a folder that stands where the file was. Swapped here:
      // after the read, while the lock is held.
      previousFile = readFileSync(credentialsPath, "utf-8");
      rmSync(credentialsPath);
      mkdirSync(credentialsPath);
    }
    return new Response(JSON.stringify({
      access_token: next.access, refresh_token: next.refresh, expires_in: next.expiresIn ?? 28800,
    }), { status: 200 });
  }) as unknown as typeof fetch;
  return calls;
}

/**
 * The save writes a scratch file beside the credentials and renames it over
 * them. A folder standing where the file is makes that rename fail (EISDIR),
 * while the read before it and the lock beside the file keep working. A folder
 * reads as unreadable, not gone, so the pending pair waits for the next try.
 */
function diskRefuses() { refusing = true; }
/** The disk again: the folder goes, and the file it stood in for comes back. */
function diskAccepts() {
  refusing = false;
  if (statSync(credentialsPath, { throwIfNoEntry: false })?.isDirectory()) {
    rmSync(credentialsPath, { recursive: true, force: true });
    writeFileSync(credentialsPath, previousFile!);
  }
}

describe("a renewal that could not be saved", () => {
  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "auth-unsaved-"));
    claudeDir = join(homeDir, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    credentialsPath = join(claudeDir, ".credentials.json");
    process.env.HOME = homeDir;
    delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    logged = [];
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  });

  afterEach(async () => {
    // A pair a case left in memory is saved here, while its folder exists:
    // the next case must start from the disk alone.
    diskAccepts();
    await auth.getAccessToken().catch(() => null);
    globalThis.fetch = realFetch;
    console.error = realError;
    diskAccepts();
    if (HOME_VERA === undefined) delete process.env.HOME; else process.env.HOME = HOME_VERA;
    if (KEYCHAIN_VERA === undefined) delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    else process.env.TOPICS_CREDENTIALS_KEYCHAIN = KEYCHAIN_VERA;
    try { rmSync(homeDir, { recursive: true, force: true }); } catch { /* scratch */ }
  });

  test("keeps the rotated pair in memory, keeps using it, and saves it once the disk accepts", async () => {
    writeExpired("fake-access-1", "fake-refresh-1");
    const calls = rotatingEndpoint({ "fake-refresh-1": { access: "fake-access-2", refresh: "fake-refresh-2" } });
    diskRefuses();

    expect(await auth.getAccessToken()).toBe("fake-access-2");
    // The disk still holds the dead pair; the next call must not renew with it.
    expect(await auth.getAccessToken()).toBe("fake-access-2");
    expect(calls).toEqual(["fake-refresh-1"]);

    diskAccepts();
    expect(await auth.getAccessToken()).toBe("fake-access-2");
    const saved = JSON.parse(readFileSync(credentialsPath, "utf-8"));
    expect(saved.claudeAiOauth.refreshToken).toBe("fake-refresh-2");
    expect(saved.claudeAiOauth.accessToken).toBe("fake-access-2");
  });

  test("the next renewal uses the rotated refresh token, not the dead one on disk", async () => {
    writeExpired("fake-access-1", "fake-refresh-1");
    // expires_in inside the 5-minute margin: the very next call renews again.
    const calls = rotatingEndpoint({
      "fake-refresh-1": { access: "fake-access-2", refresh: "fake-refresh-2", expiresIn: 60 },
      "fake-refresh-2": { access: "fake-access-3", refresh: "fake-refresh-3" },
    });
    diskRefuses();

    expect(await auth.getAccessToken()).toBe("fake-access-2");
    expect(await auth.getAccessToken()).toBe("fake-access-3");
    expect(calls).toEqual(["fake-refresh-1", "fake-refresh-2"]);
  });

  test("the failure is surfaced, without the token in the log", async () => {
    writeExpired("fake-access-1", "fake-refresh-1");
    rotatingEndpoint({ "fake-refresh-1": { access: "fake-access-2", refresh: "fake-refresh-2" } });
    diskRefuses();

    await auth.getAccessToken();
    expect(auth.unsavedCredentialsError()).toContain("OAUTH_CREDENTIALS_NOT_SAVED");
    expect(logged.join("\n")).toContain("OAUTH_CREDENTIALS_NOT_SAVED");
    expect(logged.join("\n")).not.toContain("fake-refresh-2");
    expect(logged.join("\n")).not.toContain("fake-access-2");

    diskAccepts();
    await auth.getAccessToken();
    expect(auth.unsavedCredentialsError()).toBeNull();
  });

  test("a new /login written to the same file wins over the pair in memory", async () => {
    writeExpired("fake-access-1", "fake-refresh-1");
    rotatingEndpoint({ "fake-refresh-1": { access: "fake-access-2", refresh: "fake-refresh-2" } });
    diskRefuses();
    expect(await auth.getAccessToken()).toBe("fake-access-2");

    diskAccepts();
    writeFileSync(credentialsPath, JSON.stringify({
      claudeAiOauth: { accessToken: "fake-login-access", refreshToken: "fake-login-refresh", expiresAt: Date.now() + 3_600_000 },
    }));
    expect(await auth.getAccessToken()).toBe("fake-login-access");
    const saved = JSON.parse(readFileSync(credentialsPath, "utf-8"));
    expect(saved.claudeAiOauth.refreshToken).toBe("fake-login-refresh");
  });

  test("a logout while the pair waits in memory is not undone: the vanished file stays gone", async () => {
    writeExpired("fake-access-1", "fake-refresh-1");
    rotatingEndpoint({ "fake-refresh-1": { access: "fake-access-2", refresh: "fake-refresh-2" } });
    diskRefuses();
    expect(await auth.getAccessToken()).toBe("fake-access-2");

    // /logout deletes the credentials, and the folder that stands in for them;
    // the disk accepts writes again.
    rmSync(credentialsPath, { recursive: true, force: true });
    diskAccepts();
    expect(await auth.getAccessToken()).toBeNull();
    expect(existsSync(credentialsPath), "the pending pair rewrote a logged-out file").toBe(false);
    expect(auth.unsavedCredentialsError()).toBeNull();
  });
});

// The Keychain path exists only on macOS: `keychainEnabled()` answers false on
// any other platform before it reads the flag, so on the Linux CI runner these
// cases would only assert the platform. Same guard as auth-keychain.test.ts.
describe.skipIf(process.platform !== "darwin")("a renewal that could not be saved to the Keychain", () => {
  let item: Record<string, unknown> | null;
  let locked: boolean;
  let writes: number;
  function fakeSecurity(cmd: string, argv: string[], stdin?: string): auth.KeychainRunResult {
    const args = securityArgs(argv, stdin);
    if (cmd !== "security") return { status: 127, stdout: "", stderr: "" };
    if (locked) return { status: 36, stdout: "", stderr: "User interaction is not allowed." };
    if (args[0] === "find-generic-password") {
      if (!item) return { status: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
      if (args.includes("-w")) return { status: 0, stdout: JSON.stringify(item) + "\n", stderr: "" };
      return { status: 0, stdout: '    "acct"<blob>="someone"\n', stderr: "" };
    }
    if (args[0] === "add-generic-password") {
      writes++;
      item = JSON.parse(args[args.indexOf("-w") + 1]!);
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  }

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "auth-unsaved-kc-"));
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    process.env.HOME = homeDir;
    process.env.TOPICS_CREDENTIALS_KEYCHAIN = "1";
    item = { claudeAiOauth: { accessToken: "kc-access-1", refreshToken: "kc-refresh-1", expiresAt: Date.now() - 1000 } };
    locked = false;
    writes = 0;
    auth.setKeychainRunnerForTests(fakeSecurity);
    console.error = () => {};
  });

  afterEach(async () => {
    locked = false;
    await auth.getAccessToken().catch(() => null);
    auth.setKeychainRunnerForTests(null);
    globalThis.fetch = realFetch;
    console.error = realError;
    if (HOME_VERA === undefined) delete process.env.HOME; else process.env.HOME = HOME_VERA;
    if (KEYCHAIN_VERA === undefined) delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    else process.env.TOPICS_CREDENTIALS_KEYCHAIN = KEYCHAIN_VERA;
    try { rmSync(homeDir, { recursive: true, force: true }); } catch { /* scratch */ }
  });

  /** The Keychain locks between the read and the write of the renewal. */
  function lockOnRenewal() {
    globalThis.fetch = (async () => {
      locked = true;
      return new Response(JSON.stringify({ access_token: "kc-access-2", refresh_token: "kc-refresh-2", expires_in: 28800 }), { status: 200 });
    }) as unknown as typeof fetch;
  }

  test("an item deleted by a logout is not written back", async () => {
    lockOnRenewal();
    expect(await auth.getAccessToken()).toBe("kc-access-2");
    expect(auth.unsavedCredentialsError()).toContain("OAUTH_CREDENTIALS_NOT_SAVED");
    locked = false;
    item = null;
    expect(await auth.getAccessToken()).toBeNull();
    expect(item, "the pending pair recreated a logged-out Keychain item").toBeNull();
    expect(writes).toBe(0);
  });

  test("a Keychain that is only locked keeps the pair pending, and saves it once unlocked", async () => {
    lockOnRenewal();
    expect(await auth.getAccessToken()).toBe("kc-access-2");
    // Still locked: unreadable is not gone.
    expect(await auth.getAccessToken()).toBe("kc-access-2");
    expect(auth.unsavedCredentialsError()).toContain("OAUTH_CREDENTIALS_NOT_SAVED");
    locked = false;
    expect(await auth.getAccessToken()).toBe("kc-access-2");
    expect((item as { claudeAiOauth: { refreshToken: string } }).claudeAiOauth.refreshToken).toBe("kc-refresh-2");
  });
});
