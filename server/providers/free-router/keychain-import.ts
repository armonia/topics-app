/**
 * One-off move of the free-channel keys from where the standalone free-router
 * read them (the macOS Keychain, and jcode's env file for NIM) into the server
 * credentials (`key-store.ts`).
 *
 * The values never leave memory except into the credentials file: they are
 * read from the child's stdout, never passed as an argument, never printed.
 * The result names what was moved and what was not found, nothing else.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FreeCredentialName } from "./channels";
import { saveFreeCredentials } from "./key-store";

/** Where each key lived for the standalone router: Keychain service and account. */
export const KEYCHAIN_SOURCES: ReadonlyArray<{ name: FreeCredentialName; service: string; account: string }> = [
  { name: "gemini", service: "gemini", account: "api-key" },
  { name: "groq", service: "groq", account: "api-key" },
  { name: "cloudflare", service: "cloudflare/agenti", account: "armonia" },
  { name: "zai", service: "zai", account: "api" },
  { name: "inception", service: "inception", account: "api" },
  { name: "amd", service: "amd-token-factory", account: "api-key" },
];

/** The NIM key lived in jcode's OpenAI-compatible env file, not in the Keychain. */
export const NIM_ENV_FILE = join(homedir(), "Library", "Application Support", "jcode", "openai-compatible.env");
const NIM_ENV_NAME = "OPENAI_COMPAT_API_KEY";

/** Reads one generic password without any prompt; null when absent or refused. */
export type KeychainReader = (service: string, account: string) => string | null;

export const securityKeychainReader: KeychainReader = (service, account) => {
  const result = Bun.spawnSync(["security", "find-generic-password", "-s", service, "-a", account, "-w"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 10_000,
  });
  if (result.exitCode !== 0) return null;
  return result.stdout.toString().trim() || null;
};

/** `VAR=value` from an env file, quotes stripped; null when the file or the line is missing. */
export function readEnvFileValue(path: string, variable: string): string | null {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq < 0 || line.slice(0, eq).trim() !== variable) continue;
    return line.slice(eq + 1).trim().replace(/^"|"$/g, "") || null;
  }
  return null;
}

export interface ImportOptions {
  secretsDir?: string;
  readKeychain?: KeychainReader;
  nimEnvFile?: string;
  /** The Cloudflare account id the Workers AI channel needs; not a secret, not in the Keychain. */
  cloudflareAccount?: string;
}

export interface ImportResult {
  imported: FreeCredentialName[];
  missing: FreeCredentialName[];
}

export function importFreeKeysFromKeychain(opts: ImportOptions = {}): ImportResult {
  const read = opts.readKeychain ?? securityKeychainReader;
  const found: Partial<Record<FreeCredentialName, string>> = {};
  const missing: FreeCredentialName[] = [];
  for (const source of KEYCHAIN_SOURCES) {
    const value = read(source.service, source.account);
    if (value) found[source.name] = value;
    else missing.push(source.name);
  }
  const nim = readEnvFileValue(opts.nimEnvFile ?? NIM_ENV_FILE, NIM_ENV_NAME);
  if (nim) found.nim = nim;
  else missing.push("nim");
  if (opts.cloudflareAccount?.trim()) found["cloudflare-account"] = opts.cloudflareAccount.trim();
  else missing.push("cloudflare-account");
  return { imported: saveFreeCredentials(found, opts.secretsDir), missing };
}
