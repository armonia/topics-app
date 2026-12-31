/**
 * The keys of the free channels, in the server credentials.
 *
 * Same home as every other key the server holds: the private secrets folder
 * (`resolveSecretsDir`, 0700), one file of its own (0600), written tmp + rename.
 * A sibling file and not a new field of `providers.json`: that reader rebuilds
 * its object with the `openai` and `claude` keys only, so the next key saved
 * there would drop anything else written next to them.
 *
 * Nothing here logs a value. A damaged file reads as "no keys": the free
 * channels go quiet, the server still boots.
 */
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../../scripts/lib/state/atomic-write";
import { resolveSecretsDir, resolveStateDir } from "../../../scripts/lib/state/data-dir";
import { FREE_CREDENTIAL_NAMES, type FreeCredentialName } from "./channels";

const FILE = "free-router-keys.json";

function defaultSecretsDir(): string {
  return resolveSecretsDir(resolveStateDir(process.cwd()));
}

function isCredentialName(name: string): name is FreeCredentialName {
  return (FREE_CREDENTIAL_NAMES as readonly string[]).includes(name);
}

export function readFreeCredentials(secretsDir = defaultSecretsDir()): Partial<Record<FreeCredentialName, string>> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(secretsDir, FILE), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Partial<Record<FreeCredentialName, string>> = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isCredentialName(name) && typeof value === "string" && value.trim()) out[name] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/** Merge `entries` into the file; names outside the list are ignored, empty values skipped. */
export function saveFreeCredentials(
  entries: Partial<Record<FreeCredentialName, string>>,
  secretsDir = defaultSecretsDir(),
): FreeCredentialName[] {
  const admitted: Partial<Record<FreeCredentialName, string>> = {};
  for (const [name, value] of Object.entries(entries)) {
    if (isCredentialName(name) && typeof value === "string" && value.trim()) admitted[name] = value.trim();
  }
  const names = Object.keys(admitted) as FreeCredentialName[];
  if (names.length === 0) return [];
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  chmodSync(secretsDir, 0o700);
  writeFileAtomic(join(secretsDir, FILE), JSON.stringify({ ...readFreeCredentials(secretsDir), ...admitted }), { mode: 0o600 });
  return names;
}
