/**
 * The macOS Keychain is where Claude Code keeps the token; the server must
 * read it there, and write a renewal back there.
 *
 * On 2026-09-03 `~/.claude/.credentials.json` held a token revoked 63 days
 * earlier while the Keychain held the live one; the 401 of that morning was
 * the lag between the CLI rotating the pair and the file mirror catching up.
 * Driven with a fake `security` binary: no real Keychain is read or written,
 * and the flag stays off unless the test turns it on.
 * @covers CHAT-REL-06, SYSTEM-03
 */
import { describe, expect, test, beforeEach, afterEach, setSystemTime } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  KEYCHAIN_SOURCE, readCredentials, readKeychainCredentials, recoverAfter401, setKeychainRunnerForTests,
  writeCredentials, getAccessToken, setKeychainUnlockedForTests, type KeychainRunResult,
} from "../../../scripts/lib/auth/auth";
import { claudeLoginSource } from './login-source';
import { CloudApi } from "../claude-cloud/api";
import { renewedDirLogin } from "../claude-cloud/creds";
import { securityArgs } from "../../../tests/helpers/security-stdin";

const HOME_VERA = process.env.HOME;
const FLAG_VERA = process.env.TOPICS_CREDENTIALS_KEYCHAIN;
let homeDir: string;
let calls: string[][];
let item: Record<string, unknown> | null;
/** Items under other accounts, same service; the service-only lookup meets them FIRST. */
let shadows: Array<{ acct: string; doc: Record<string, unknown> }>;
const ITEM_ACCOUNT = "someone";
const ORIGINAL_USER = process.env.USER;
const ORIGINAL_LOGIN_NAME = process.env.LOGNAME;

function fakeSecurity(cmd: string, argv: string[], stdin?: string): KeychainRunResult {
  const args = securityArgs(argv, stdin);
  calls.push([cmd, ...args]);
  if (cmd !== "security") return { status: 127, stdout: "", stderr: "not found" };
  const a = args.indexOf("-a");
  const account = a >= 0 ? args[a + 1]! : null;
  if (args[0] === "find-generic-password") {
    const all = [...shadows, ...(item ? [{ acct: ITEM_ACCOUNT, doc: item }] : [])];
    const hit = account === null ? all[0] : all.find((i) => i.acct === account);
    if (!hit) return { status: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
    if (args.includes("-w")) return { status: 0, stdout: JSON.stringify(hit.doc) + "\n", stderr: "" };
    return { status: 0, stdout: `keychain: "/Users/x/Library/Keychains/login.keychain-db"\n    "acct"<blob>="${hit.acct}"\n    "svce"<blob>="Claude Code-credentials"\n`, stderr: "" };
  }
  if (args[0] === "add-generic-password") {
    const w = args.indexOf("-w");
    const doc = JSON.parse(args[w + 1]!);
    const shadow = shadows.find((i) => i.acct === account);
    if (shadow) shadow.doc = doc; else item = doc;
    return { status: 0, stdout: "", stderr: "" };
  }
  return { status: 1, stdout: "", stderr: "unexpected" };
}

function writeFileCredentials(accessToken: string, expiresAt: number) {
  writeFileSync(join(homeDir, ".claude", ".credentials.json"), JSON.stringify({
    claudeAiOauth: { accessToken, refreshToken: "file-refresh", expiresAt },
  }));
}

describe("the Keychain candidate", () => {
  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "auth-keychain-"));
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    process.env.HOME = homeDir;
    calls = [];
    shadows = [];
    process.env.USER = ITEM_ACCOUNT;
    item = { claudeAiOauth: { accessToken: "kc-live", refreshToken: "kc-refresh", expiresAt: Date.now() + 5 * 3_600_000, scopes: ["user:inference"], subscriptionType: "max" }, mcpOAuth: { keep: "me" } };
    setKeychainRunnerForTests(fakeSecurity);
    process.env.TOPICS_CREDENTIALS_KEYCHAIN = "1";
  });

  afterEach(() => {
    setKeychainRunnerForTests(null);
    if (ORIGINAL_USER === undefined) delete process.env.USER; else process.env.USER = ORIGINAL_USER;
    if (ORIGINAL_LOGIN_NAME === undefined) delete process.env.LOGNAME; else process.env.LOGNAME = ORIGINAL_LOGIN_NAME;
    if (HOME_VERA === undefined) delete process.env.HOME; else process.env.HOME = HOME_VERA;
    if (FLAG_VERA === undefined) delete process.env.TOPICS_CREDENTIALS_KEYCHAIN; else process.env.TOPICS_CREDENTIALS_KEYCHAIN = FLAG_VERA;
    try { rmSync(homeDir, { recursive: true, force: true }); } catch { /* scratch */ }
  });

  test("off under bun test (NODE_ENV=test) and when set to 0: `security` is never called and the file wins", () => {
    delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    expect(process.env.NODE_ENV).toBe("test");
    writeFileCredentials("file-live", Date.now() + 3_600_000);
    expect(readCredentials()?.accessToken).toBe("file-live");
    expect(calls.length).toBe(0);
    process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
    writeFileCredentials("file-live", Date.now() + 3_600_000);
    expect(readCredentials()?.accessToken).toBe("file-live");
    expect(calls.length).toBe(0);
  });

  // The Keychain candidate exists on macOS only (`keychainEnabled()` says no
  // on any other platform before it looks at the flag), so the two cases that
  // switch it ON have nothing to drive on the Linux CI runner: there the file
  // wins, and asserting "kc-live" would only be asserting the platform.
  const onMac = test.skipIf(process.platform !== "darwin");

  onMac("on: the Keychain is the first candidate and beats a stale file (the 2026-09-03 shape)", () => {
    writeFileCredentials("file-revoked", Date.now() - 63 * 24 * 3_600_000);
    const c = readCredentials() as { accessToken: string; sourcePath?: string };
    expect(c.accessToken).toBe("kc-live");
    expect(c.sourcePath).toBe(KEYCHAIN_SOURCE);
  });

  onMac("login source lookup reads Keychain attributes without requesting the secret", () => {
    expect(claudeLoginSource()).toBe("keychain");
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("-w");
  });

  onMac("missing Keychain item and credentials file reports no login source", () => {
    item = null;
    expect(claudeLoginSource()).toBeNull();
    expect(calls.every((call) => !call.includes("-w"))).toBe(true);
  });

  onMac("falls back to the credentials file when the Keychain item is absent", () => {
    item = null;
    writeFileCredentials("file-live", Date.now() + 3_600_000);
    expect(claudeLoginSource()).toBe("file");
    expect(calls.every((call) => !call.includes("-w"))).toBe(true);
  });

  onMac("a 401 on the file's token: the recovery finds the Keychain's fresher one without touching the network", async () => {
    writeFileCredentials("file-stale", Date.now() + 3_600_000);
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async () => { fetched++; return new Response("{}", { status: 500 }); }) as unknown as typeof fetch;
    try {
      expect(await recoverAfter401("file-stale")).toBe("kc-live");
      expect(fetched).toBe(0);
    } finally { globalThis.fetch = realFetch; }
  });

  test("a renewal from the Keychain is written back to the Keychain, preserving the CLI's sibling keys", () => {
    writeCredentials(KEYCHAIN_SOURCE, { accessToken: "renewed", refreshToken: "renewed-refresh", expiresAt: 123 });
    const add = calls.find((c) => c[1] === "add-generic-password")!;
    expect(add).toBeDefined();
    expect(add).toContain("-U");
    expect(add[add.indexOf("-a") + 1]).toBe("someone");
    const doc = item as { claudeAiOauth: Record<string, unknown>; mcpOAuth: unknown };
    expect(doc.claudeAiOauth.accessToken).toBe("renewed");
    expect(doc.claudeAiOauth.refreshToken).toBe("renewed-refresh");
    expect(doc.claudeAiOauth.subscriptionType).toBe("max");
    expect(doc.mcpOAuth).toEqual({ keep: "me" });
  });

  test("no item in the Keychain: the candidate is simply absent, the files decide", () => {
    item = null;
    writeFileCredentials("file-live", Date.now() + 3_600_000);
    expect(readCredentials()?.accessToken).toBe("file-live");
    expect(readKeychainCredentials()).toBeNull();
  });

  // The 2026-09-13 shape: a blank item under account "unknown" met first by the
  // service-only lookup, the live pair under the login user. Called directly,
  // so it runs on the Linux CI runner too.
  describe("a blank item under another account", () => {
    const blank = () => ({ acct: "unknown", doc: { claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0, subscriptionType: "max" } } });

    test("does not shadow the login user's live pair on read", () => {
      shadows = [blank()];
      expect(readKeychainCredentials()?.accessToken).toBe("kc-live");
      const firstLookup = calls.find((c) => c[1] === "find-generic-password")!;
      expect(firstLookup[firstLookup.indexOf("-a") + 1]).toBe(ITEM_ACCOUNT);
    });

    test("a renewal updates the login user's item and leaves the blank one alone", () => {
      shadows = [blank()];
      writeCredentials(KEYCHAIN_SOURCE, { accessToken: "renewed", refreshToken: "renewed-refresh", expiresAt: 123 });
      const add = calls.find((c) => c[1] === "add-generic-password")!;
      expect(add[add.indexOf("-a") + 1]).toBe(ITEM_ACCOUNT);
      expect((item as { claudeAiOauth: Record<string, unknown> }).claudeAiOauth.accessToken).toBe("renewed");
      expect((shadows[0]!.doc.claudeAiOauth as Record<string, unknown>).accessToken).toBe("");
    });

    test("with USER unset (`env -i`), LOGNAME still names the login user's item", () => {
      shadows = [blank()];
      delete process.env.USER;
      process.env.LOGNAME = ITEM_ACCOUNT;
      expect(readKeychainCredentials()?.accessToken).toBe("kc-live");
    });

    test("with no login-user item, the service-only lookup still finds a usable one", () => {
      const live = item!;
      item = null;
      shadows = [{ acct: "cli-wrote-this", doc: live }];
      expect(readKeychainCredentials()?.accessToken).toBe("kc-live");
    });
  });

  // MP-AUTH-02. The platform is faked so the Linux runner drives these too.
  describe("a Keychain that must not be touched", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const realFetch = globalThis.fetch;
    let renewals: number;

    beforeEach(() => {
      Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
      renewals = 0;
      globalThis.fetch = (async () => { renewals++; return Response.json({ access_token: "new", refresh_token: "new-refresh", expires_in: 28800 }); }) as unknown as typeof fetch;
      const db = join(homeDir, "Library", "Keychains", "login.keychain-db");
      mkdirSync(join(db, ".."), { recursive: true });
      writeFileSync(db, "v1");
      utimesSync(db, new Date(1_000_000), new Date(1_000_000));
    });

    afterEach(() => {
      Object.defineProperty(process, "platform", platform);
      globalThis.fetch = realFetch;
      setKeychainUnlockedForTests(null);
    });

    for (const [name, leftMs] of [["about to expire", 60_000], ["expired", -60_000]] as const) {
      test(`warm copy, then lock, key ${name}: no \`security\`, no renewal`, async () => {
        (item!.claudeAiOauth as Record<string, unknown>).expiresAt = Date.now() + leftMs;
        let unlocked = true;
        setKeychainUnlockedForTests(() => unlocked);
        expect(readCredentials()?.accessToken).toBe("kc-live");
        const warm = calls.length;
        unlocked = false;
        if (leftMs > 0) expect(await getAccessToken()).toBe("kc-live");
        else await expect(getAccessToken()).rejects.toThrow("OAUTH_KEYCHAIN_LOCKED");
        expect(await recoverAfter401("kc-live")).toBeNull();
        expect(() => writeCredentials(KEYCHAIN_SOURCE, { accessToken: "a", refreshToken: "r", expiresAt: 1 })).toThrow("locked");
        expect(readCredentials()?.accessToken).toBe("kc-live");
        expect(calls.length).toBe(warm);
        expect(renewals).toBe(0);
      });
    }

    // A process just started holds no copy, and `~/.jcode/auth.json` mirrors the Keychain's pair.
    const mirrorPath = () => join(homeDir, ".jcode", "auth.json");
    function mirror(leftMs: number) {
      mkdirSync(join(homeDir, ".jcode"), { recursive: true });
      writeFileSync(mirrorPath(), JSON.stringify({ anthropic_accounts: [{ access: "kc-live", refresh: "kc-refresh", expires: Date.now() + leftMs }] }));
    }
    const mirroredRefresh = () => JSON.parse(readFileSync(mirrorPath(), "utf8")).anthropic_accounts[0].refresh;

    for (const [name, leftMs] of [["about to expire", 60_000], ["expired", -60_000]] as const) {
      test(`fresh process, locked, mirrored key ${name}: no renewal from the file`, async () => {
        mirror(leftMs);
        setKeychainUnlockedForTests(() => false);
        const token = await getAccessToken().catch((e: Error) => e.message);
        expect(renewals).toBe(0);
        if (leftMs > 0) expect(token).toBe("kc-live");
        else expect(token).toStartWith("OAUTH_KEYCHAIN_LOCKED");
        expect(await recoverAfter401("kc-live")).toBeNull();
        expect(renewals).toBe(0);
        expect(mirroredRefresh()).toBe("kc-refresh");
        expect(calls).toEqual([]);
      });
    }

    test("it locks while the renewal waits for the file lock: no renewal", async () => {
      item = null;
      mirror(-60_000);
      let unlocked = true;
      setKeychainUnlockedForTests(() => unlocked);
      const lock = `${mirrorPath()}.lock`;
      writeFileSync(lock, JSON.stringify({ pid: 1, at: Date.now() }));
      const asked = getAccessToken().catch((e: Error) => e.message);
      await Bun.sleep(100);
      unlocked = false;
      rmSync(lock);
      expect(await asked).toStartWith("OAUTH_KEYCHAIN_LOCKED");
      expect(renewals).toBe(0);
    });

    test("where the Keychain is off, the file is renewed as before", async () => {
      process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
      mirror(-60_000);
      setKeychainUnlockedForTests(() => false);
      expect(await getAccessToken()).toBe("new");
      expect(renewals).toBe(1);
      expect(mirroredRefresh()).toBe("new-refresh");
    });

    test("the copy in memory outlives a cloud refusal and an hour only while locked", async () => {
      (item!.claudeAiOauth as Record<string, unknown>).expiresAt = Date.now() + 5 * 3_600_000;
      let unlocked = true;
      setKeychainUnlockedForTests(() => unlocked);
      expect(await getAccessToken()).toBe("kc-live");
      const warm = calls.length;
      let sent = 0;
      const refusing = new CloudApi(
        async () => ({ accessToken: (await getAccessToken())!, orgUuid: "o" }),
        async () => { sent++; return new Response("no", { status: sent % 2 ? 401 : 403 }); },
      );
      unlocked = false;
      try {
        for (let i = 1; i <= 2; i++) {
          await expect(refusing.defaultEnvironmentId()).rejects.toThrow("rifiuta l'account");
          // One request per question: the kept token is not tried in a loop.
          expect(sent).toBe(i);
          expect(await getAccessToken()).toBe("kc-live");
        }
        setSystemTime(new Date(Date.now() + 61 * 60_000));
        expect(await getAccessToken()).toBe("kc-live");
        expect(calls.length).toBe(warm);
        // Unlocked, an hour and a refusal both make it read again.
        unlocked = true;
        await getAccessToken();
        expect(calls.length).toBe(warm * 2);
        await expect(refusing.defaultEnvironmentId()).rejects.toThrow("rifiuta l'account");
        await getAccessToken();
        expect(calls.length).toBe(warm * 3);
      } finally { setSystemTime(); }
      expect(renewals).toBe(0);
    });

    test("the CLI is not asked to renew a cloud login folder either", async () => {
      setKeychainUnlockedForTests(() => false);
      const now = 1_000_000;
      let ran = 0;
      for (const [leftMs, token] of [[60_000, "dir"], [-60_000, undefined]] as const) {
        writeFileSync(join(homeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "dir", expiresAt: now + leftMs } }));
        expect((await renewedDirLogin(homeDir, { now, renew: async () => { ran++; } }))?.accessToken).toBe(token as string);
      }
      expect(ran).toBe(0);
    });

    test("an item that cannot be read for another reason than \"not found\" is not rewritten", () => {
      for (const [status, stdout] of [[36, ""], [null, ""], [0, "not json"]] as const) {
        const seen: string[][] = [];
        setKeychainRunnerForTests((_cmd, args) => { seen.push(args); return { status, stdout, stderr: "" }; });
        expect(() => writeCredentials(KEYCHAIN_SOURCE, { accessToken: "a", refreshToken: "r", expiresAt: 1 })).toThrow("keychain write failed");
        expect(seen.every((args) => args[0] === "find-generic-password")).toBe(true);
      }
    });

    test("the pair goes to `security -i` on stdin; only a document too long for one line travels in argv", () => {
      const argvs: string[][] = [];
      setKeychainRunnerForTests((cmd, args, stdin) => { argvs.push(args); return fakeSecurity(cmd, args, stdin); });
      writeCredentials(KEYCHAIN_SOURCE, { accessToken: "sk-renewed", refreshToken: 'quo"te\\d', expiresAt: 123 });
      expect(argvs.some((a) => a.includes("-i"))).toBe(true);
      expect(argvs.flat().join(" ")).not.toContain("sk-renewed");
      expect((item as { claudeAiOauth: Record<string, unknown> }).claudeAiOauth.refreshToken).toBe('quo"te\\d');
      item!.mcpOAuth = { big: "x".repeat(5000) };
      argvs.length = 0;
      writeCredentials(KEYCHAIN_SOURCE, { accessToken: "sk-long", refreshToken: "r", expiresAt: 123 });
      expect(argvs.some((a) => a.includes("-i"))).toBe(false);
      expect((item as { claudeAiOauth: Record<string, unknown> }).claudeAiOauth.accessToken).toBe("sk-long");
    });
  });
});
