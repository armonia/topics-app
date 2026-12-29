/**
 * A SECRET IS READ WHEN ITS SOURCE CHANGES, NOT ON EVERY ROUND.
 *
 * Every read of a Keychain item is a `/usr/bin/security` process (~200 a minute
 * on the Mac, 20/12/2026). The answer is kept in memory, keyed by the stamp of
 * the file that holds it: the credential file itself, or the login Keychain
 * database, which is rewritten whenever an item changes. Nothing is written to
 * disk and nothing is logged.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** An answer older than this is read again even if the stamp did not move. */
export const SECRET_MAX_AGE_MS = 60 * 60_000;
/** A file written this recently may change again inside the same timestamp: not cached yet. */
const UNSETTLED_MS = 1_000;

/** Identity of a file's content, or `null` when it cannot be trusted as one. */
export function fileStamp(path: string): string | null {
  try {
    const s = statSync(path, { bigint: true });
    if (Date.now() - Number(s.mtimeMs) < UNSETTLED_MS) return null;
    return `${s.mtimeNs}:${s.size}:${s.ino}`;
  } catch {
    return null;
  }
}

/** The stamp of the login Keychain; `null` (no caching) where there is none. */
export function keychainStamp(): string | null {
  return fileStamp(join(process.env.HOME || homedir(), "Library", "Keychains", "login.keychain-db"));
}

const caches = new Set<Map<string, unknown>>();

/** Drops every kept secret: after a refusal (401) and after a write of ours. */
export function forgetSecrets(): void {
  for (const c of caches) c.clear();
}

export interface SecretCache<T> {
  /** `locked`: asked only about an answer past its age. While it says yes nothing can be read again, so that answer stays. */
  get(key: string, stamp: string | null, locked?: () => boolean): T | undefined;
  set(key: string, stamp: string | null, value: T): void;
}

export function createSecretCache<T>(now: () => number = Date.now): SecretCache<T> {
  const kept = new Map<string, { stamp: string; at: number; value: T }>();
  caches.add(kept);
  return {
    get(key, stamp, locked = () => false) {
      const hit = kept.get(key);
      if (!hit || stamp === null || hit.stamp !== stamp) return undefined;
      return now() - hit.at < SECRET_MAX_AGE_MS || locked() ? hit.value : undefined;
    },
    set(key, stamp, value) {
      if (stamp === null) kept.delete(key);
      else kept.set(key, { stamp, at: now(), value });
    },
  };
}

const files = createSecretCache<string>();

/** `readFileSync(path, "utf8")`, done again only when the file changed. Throws like it. */
export function readSecretFile(path: string): string {
  const stamp = fileStamp(path);
  const hit = files.get(path, stamp);
  if (hit !== undefined) return hit;
  const text = readFileSync(path, "utf8");
  files.set(path, stamp, text);
  return text;
}

/** `security` answers worth keeping: found, and "item not found" (44). A refusal or a timeout is asked again. */
export const isLastingAnswer = (status: number | null): boolean => status === 0 || status === 44;
