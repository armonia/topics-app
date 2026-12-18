/**
 * The one-off key move: from the Keychain (faked here) and jcode's env file
 * into the server credentials, names reported, values never in the result.
 *
 * @covers FREE-02
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importFreeKeysFromKeychain, KEYCHAIN_SOURCES } from "./keychain-import";
import { readFreeCredentials } from "./key-store";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "free-keys-"));
  dirs.push(dir);
  return dir;
}

describe("importFreeKeysFromKeychain", () => {
  test("moves what it finds, names what it does not, and keeps the file private", () => {
    const dir = scratch();
    const envFile = join(dir, "openai-compatible.env");
    writeFileSync(envFile, 'JCODE_OPENAI_COMPAT_API_BASE=http://x\nOPENAI_COMPAT_API_KEY="nim-secret"\n');
    const asked: string[] = [];
    const result = importFreeKeysFromKeychain({
      secretsDir: join(dir, "secrets"),
      nimEnvFile: envFile,
      cloudflareAccount: "acct-1",
      readKeychain: (service, account) => {
        asked.push(`${service}|${account}`);
        return service === "amd-token-factory" ? null : `secret-of-${service}`;
      },
    });
    expect(asked).toEqual(KEYCHAIN_SOURCES.map((s) => `${s.service}|${s.account}`));
    expect(result.missing).toEqual(["amd"]);
    expect(result.imported.sort()).toEqual(["cloudflare", "cloudflare-account", "gemini", "groq", "inception", "nim", "zai"]);
    expect(JSON.stringify(result)).not.toContain("secret");

    const saved = readFreeCredentials(join(dir, "secrets"));
    expect(saved.groq).toBe("secret-of-groq");
    expect(saved.cloudflare).toBe("secret-of-cloudflare/agenti");
    expect(saved.nim).toBe("nim-secret");
    expect(saved["cloudflare-account"]).toBe("acct-1");
    expect(statSync(join(dir, "secrets", "free-router-keys.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
  });

  test("a second run merges instead of wiping what it does not find", () => {
    const dir = scratch();
    const secretsDir = join(dir, "secrets");
    importFreeKeysFromKeychain({ secretsDir, nimEnvFile: join(dir, "none"), readKeychain: () => "first" });
    importFreeKeysFromKeychain({ secretsDir, nimEnvFile: join(dir, "none"), readKeychain: (service) => (service === "groq" ? "second" : null) });
    const saved = readFreeCredentials(secretsDir);
    expect([saved.groq, saved.gemini]).toEqual(["second", "first"]);
  });
});
