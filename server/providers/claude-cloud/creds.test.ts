/**
 * Which cloud account a node runs on: one without the sessions scope is skipped, not fatal.
 *
 * @covers KANBAN-76
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseDirLogin, cloudConfigDirs, dirKeychainService, pickDirLogin, readDirLogin, renewedDirLogin, resetDirQuotaCache, resolveCloudAccount } from "./creds";

const FULL = ["user:inference", "user:profile", "user:sessions:claude_code"];

function dirWith(accounts: Record<string, string[]>): string {
  const d = mkdtempSync(join(tmpdir(), "cloud-acct-"));
  for (const [name, scopes] of Object.entries(accounts)) {
    writeFileSync(join(d, `${name}.json`), JSON.stringify({ claudeAiOauth: { accessToken: "x", scopes } }));
  }
  return d;
}

describe("resolveCloudAccount", () => {
  test("keeps an account that can open sessions, silently", () => {
    const d = dirWith({ "auto-1": FULL });
    const logs: string[] = [];
    expect(resolveCloudAccount("auto-1", d, (m) => logs.push(m))).toBe("auto-1");
    expect(logs).toEqual([]);
    rmSync(d, { recursive: true });
  });

  test("inference-only account falls back to one with session scopes and says so", () => {
    const d = dirWith({ "auto-2": ["user:inference"], "auto-3": ["user:inference"], "auto-4": FULL });
    const logs: string[] = [];
    expect(resolveCloudAccount("auto-2", d, (m) => logs.push(m))).toBe("auto-4");
    expect(logs[0]).toContain("auto-2");
    expect(logs[0]).toContain("auto-4");
    rmSync(d, { recursive: true });
  });

  test("no account with scopes: Keychain login, logged", () => {
    const d = dirWith({ "auto-9": ["user:inference"] });
    const logs: string[] = [];
    expect(resolveCloudAccount("auto-9", d, (m) => logs.push(m))).toBeUndefined();
    expect(logs[0]).toContain("Portachiavi");
    rmSync(d, { recursive: true });
  });

  test("no configured account: Keychain login", () => {
    expect(resolveCloudAccount(undefined, "/nonexistent")).toBeUndefined();
  });
});

describe("dedicated login folders", () => {
  const login = (scopes: string[], accessToken = "tok") => {
    const d = mkdtempSync(join(tmpdir(), "cloud-dir-"));
    writeFileSync(join(d, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken, scopes, expiresAt: 1 } }));
    return d;
  };

  test("the list comes from the setting, empty by default", () => {
    expect(cloudConfigDirs({})).toEqual([]);
    expect(cloudConfigDirs({ TOPICS_CLAUDE_CLOUD_CONFIG_DIRS: "/a: /b::" })).toEqual(["/a", "/b"]);
  });

  test("a setup-token folder is skipped, the first full login wins", () => {
    const inferenceOnly = login(["user:inference"]);
    const full = login(FULL, "full");
    expect(pickDirLogin([inferenceOnly, full])?.accessToken).toBe("full");
    expect(pickDirLogin([inferenceOnly])).toBeNull();
    expect(pickDirLogin(["/nonexistent-dir"])).toBeNull();
    rmSync(inferenceOnly, { recursive: true });
    rmSync(full, { recursive: true });
  });

  test("on macOS the folder's login lives in its own Keychain item, not in a file", () => {
    // The CLI 2.1.336 on macOS wrote nothing in the folder: the login looked missing (06/12/2026).
    expect(dirKeychainService("/home/agent/.claude-cloud/claude2")).toBe("Claude Code-credentials-8a55c284");
    const empty = mkdtempSync(join(tmpdir(), "cloud-dir-"));
    const seen: string[] = [];
    const keychain = (d: string) => {
      seen.push(d);
      return JSON.stringify({ claudeAiOauth: { accessToken: "kc", scopes: FULL, expiresAt: 5 } });
    };
    expect(readDirLogin(empty, keychain)).toEqual({ dir: empty, accessToken: "kc", scopes: FULL, expiresAt: 5 });
    expect(seen).toEqual([empty]);
    expect(readDirLogin(empty, () => null)).toBeNull();
    rmSync(empty, { recursive: true });
  });
});

function folder(token: string, expiresAt: number | null, scopes = FULL): string {
  const d = mkdtempSync(join(tmpdir(), "cloud-dir-"));
  writeFileSync(join(d, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token, scopes, expiresAt } }));
  return d;
}

describe("dedicated login folders: renewal and choice", () => {
  test("a near-expiry folder is renewed by the CLI run in that folder, then re-read", async () => {
    const now = 1_000_000;
    const d = folder("old", now + 60_000);
    const seen: string[] = [];
    const l = await renewedDirLogin(d, { now, renew: async (dir) => { seen.push(dir); writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "new", scopes: FULL, expiresAt: now + 3_600_000 } })); } });
    expect(seen).toEqual([d]);
    expect(l?.accessToken).toBe("new");
    rmSync(d, { recursive: true });
  });

  test("a fresh folder is not renewed", async () => {
    const now = 1_000_000;
    const d = folder("ok", now + 3_600_000);
    let ran = false;
    await renewedDirLogin(d, { now, renew: async () => { ran = true; } });
    expect(ran).toBe(false);
    rmSync(d, { recursive: true });
  });

  test("picks the account with most quota and skips the one at the weekly wall", async () => {
    resetDirQuotaCache();
    const now = 1_000_000;
    const far = now + 3_600_000;
    const walled = folder("walled", far), low = folder("low", far), high = folder("high", far);
    const quotas: Record<string, { quotaLeft: number; weeklyWallUntilMs: number | null }> = {
      walled: { quotaLeft: 0.9, weeklyWallUntilMs: now + 86_400_000 },
      low: { quotaLeft: 0.2, weeklyWallUntilMs: null },
      high: { quotaLeft: 0.7, weeklyWallUntilMs: null },
    };
    const c = await chooseDirLogin([walled, low, high], { now, fetchQuota: async (t) => quotas[t]! });
    expect(c?.login.accessToken).toBe("high");
    expect(c?.quotaLeft).toBe(0.7);
    resetDirQuotaCache();
    expect(await chooseDirLogin([walled], { now, fetchQuota: async (t) => quotas[t]! })).toBeNull();
    for (const d of [walled, low, high]) rmSync(d, { recursive: true });
  });
});
