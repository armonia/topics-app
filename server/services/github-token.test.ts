/**
 * The server reads each secret when its source changes, not on every call.
 *
 * @covers MP-AUTH-02
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGithubToken, GITHUB_TOKEN_TTL_MS, isTokenRefusal, withGithubToken, type GithubToken } from "./github-token";
import { forgetSecrets, readSecretFile } from "../../scripts/lib/auth/secret-cache";
import { getAccessToken, recoverAfter401, setKeychainRunnerForTests, setKeychainUnlockedForTests } from "../../scripts/lib/auth/auth";

const FIRST = "gho_first_token_0000000000000000";
const SECOND = "gho_second_token_000000000000000";

function fakeGh(unlocked: boolean | null = true) {
  const state = { now: 0, reads: 0, token: FIRST };
  const cache = createGithubToken({
    read: async () => { state.reads++; return state.token; },
    now: () => state.now,
    unlocked: () => unlocked,
    inKeychain: () => true,
  });
  return { state, cache };
}

const call = (cache: GithubToken, argv: string[], answer: (token: string | undefined) => { code: number; err: string } = () => ({ code: 0, err: "" })) => {
  const seen: Array<string | undefined> = [];
  return withGithubToken(argv, async (env) => { seen.push(env.GH_TOKEN); return answer(env.GH_TOKEN); }, (err) => ({ code: 75, err }), cache)
    .then((result) => ({ result, seen }));
};

describe("the server's GitHub token", () => {
  const ambient = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  beforeEach(() => { delete process.env.GH_TOKEN; delete process.env.GITHUB_TOKEN; });
  afterEach(() => { for (const [k, v] of Object.entries(ambient)) if (v !== undefined) process.env[k] = v; });

  test("twenty calls in sixty seconds read it once, and it travels in the environment only", async () => {
    const { state, cache } = fakeGh();
    for (let i = 0; i < 20; i++) {
      state.now = i * 3_000;
      const { seen } = await call(cache, i % 2 ? ["gh", "api", "rate_limit"] : ["git", "fetch", "origin"]);
      expect(seen).toEqual([FIRST]);
    }
    expect(state.reads).toBe(1);
  });

  test("a 401 reads it again and repeats the call with the new one", async () => {
    const { state, cache } = fakeGh();
    await call(cache, ["gh", "pr", "list"]);
    state.token = SECOND;
    const { result, seen } = await call(cache, ["gh", "pr", "list"], (t) => (t === FIRST ? { code: 1, err: "gh: Bad credentials (HTTP 401)" } : { code: 0, err: "" }));
    expect(seen).toEqual([FIRST, SECOND]);
    expect(result.code).toBe(0);
    expect(state.reads).toBe(2);
  });

  test("a token revoked for good is read once a minute, not once a call", async () => {
    const { state, cache } = fakeGh();
    for (let i = 0; i < 20; i++) await call(cache, ["gh", "api", "user"], () => ({ code: 1, err: "HTTP 401: Bad credentials" }));
    expect(state.reads).toBe(2);
  });

  test("it is read again after an hour", async () => {
    const { state, cache } = fakeGh();
    await cache.get();
    state.now = GITHUB_TOKEN_TTL_MS;
    await cache.get();
    expect(state.reads).toBe(2);
  });

  test("a locked Keychain starts neither the read nor gh", async () => {
    const { state, cache } = fakeGh(false);
    const gh = await call(cache, ["gh", "api", "user"]);
    expect(gh.seen).toEqual([]);
    expect(gh.result.code).toBe(75);
    // git may go over SSH: it runs, without a token.
    expect((await call(cache, ["git", "push"])).seen).toEqual([undefined]);
    expect(state.reads).toBe(0);
  });

  test("`gh auth` and local git get no token", async () => {
    const { state, cache } = fakeGh();
    expect((await call(cache, ["gh", "auth", "status"])).seen).toEqual([undefined]);
    expect((await call(cache, ["git", "status"])).seen).toEqual([undefined]);
    expect(state.reads).toBe(0);
  });
});

describe("the Claude credentials", () => {
  const before = { HOME: process.env.HOME, flag: process.env.TOPICS_CREDENTIALS_KEYCHAIN };
  let home = "";
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    setKeychainRunnerForTests(null);
    setKeychainUnlockedForTests(null);
    process.env.HOME = before.HOME;
    if (before.flag === undefined) delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    else process.env.TOPICS_CREDENTIALS_KEYCHAIN = before.flag;
    rmSync(home, { recursive: true, force: true });
  });

  const settled = (path: string, at: number) => utimesSync(path, at, at);

  function fakeKeychain(unlocked = true) {
    // The Keychain half runs on macOS only; `security` itself is the fake below.
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    home = mkdtempSync(join(tmpdir(), "topics-secrets-"));
    process.env.HOME = home;
    process.env.TOPICS_CREDENTIALS_KEYCHAIN = "1";
    mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
    const db = join(home, "Library", "Keychains", "login.keychain-db");
    writeFileSync(db, "v1");
    settled(db, 1_000);
    const state = { db, token: "access-1", reads: [] as string[] };
    setKeychainUnlockedForTests(() => unlocked);
    setKeychainRunnerForTests((_cmd, args) => {
      state.reads.push(args.join(" "));
      const stdout = JSON.stringify({ claudeAiOauth: { accessToken: state.token, refreshToken: "r", expiresAt: Date.now() + 3_600_000 } });
      return { status: 0, stdout, stderr: "" };
    });
    return state;
  }

  test("twenty turns ask `security` once per lookup, and again only when the Keychain changes", async () => {
    const keychain = fakeKeychain();
    for (let i = 0; i < 20; i++) expect(await getAccessToken()).toBe("access-1");
    // Two lookups: the login user's item and the service alone, which may be different items.
    expect(keychain.reads.length).toBe(new Set(keychain.reads).size);
    const first = keychain.reads.length;
    expect(first).toBeLessThanOrEqual(2);
    keychain.token = "access-2";
    writeFileSync(keychain.db, "v2+");
    settled(keychain.db, 2_000);
    expect(await getAccessToken()).toBe("access-2");
    expect(keychain.reads.length).toBe(first * 2);
  });

  test("a 401 reads the Keychain again even if it did not change", async () => {
    const keychain = fakeKeychain();
    await getAccessToken();
    const first = keychain.reads.length;
    keychain.token = "access-2";
    expect(await recoverAfter401("access-1")).toBe("access-2");
    expect(keychain.reads.length).toBe(first * 2);
  });

  test("a locked Keychain is never asked", async () => {
    const keychain = fakeKeychain(false);
    expect(await getAccessToken()).toBeNull();
    expect(keychain.reads).toEqual([]);
  });

  test("a credential file is read when it changes", () => {
    home = mkdtempSync(join(tmpdir(), "topics-secrets-"));
    const path = join(home, "credentials.json");
    writeFileSync(path, "one");
    settled(path, 1_000);
    expect(readSecretFile(path)).toBe("one");
    writeFileSync(path, "two!");
    settled(path, 2_000);
    expect(readSecretFile(path)).toBe("two!");
    forgetSecrets();
    expect(readSecretFile(path)).toBe("two!");
  });
});

test("a refusal on a remote that names a user is recognised", () => {
  expect(isTokenRefusal("fatal: Authentication failed for 'https://someone@github.com/o/r.git/'")).toBe(true);
  expect(isTokenRefusal("fatal: Authentication failed for 'https://someone@example.com/o/r.git/'")).toBe(false);
});

test("the branch's git hooks do not see the token", () => {
  for (const hook of ["pre-push", "post-merge"]) {
    expect(readFileSync(join(import.meta.dir, "..", "..", "scripts", "git-hooks", hook), "utf8")).toMatch(/^unset GH_TOKEN$/m);
  }
});
