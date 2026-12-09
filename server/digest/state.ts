/**
 * THE LAST DIGEST SENT, kept on disk: a reply names numbers, and the numbers
 * mean what that text said, not what a fresh render would say now.
 *
 * One JSON file in the app data folder (`DIGEST_STATE` in instance-files.ts,
 * so it travels with a primary switch). Written whole through a temporary file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DigestSource } from "./items";

export type EntryKind = "decision" | "queued" | "info";

/** One numbered line of a sent digest. */
export interface DigestEntry {
  /** `G.K`, the number the person replies with. */
  n: string;
  key: string;
  group: string;
  title: string;
  kind: EntryKind;
  source: DigestSource;
  signature: string;
  options: string[];
  recommended: string | null;
  taskId: string | null;
  projectId: string | null;
  askId: string | null;
}

export interface DigestState {
  /** When it was sent (ISO). */
  at: string;
  /** The local day it was sent on (`YYYY-MM-DD`): numbers are stable within it. */
  day: string;
  map: DigestEntry[];
  text: string;
}

const isEntry = (value: unknown): value is DigestEntry => {
  const e = value as DigestEntry;
  return !!e && typeof e.n === "string" && typeof e.key === "string" && typeof e.signature === "string" && Array.isArray(e.options);
};

/** An unreadable or foreign file is read as "no digest sent", never as a crash. */
export function readDigestState(file: string): DigestState | null {
  try {
    if (!existsSync(file)) return null;
    const value = JSON.parse(readFileSync(file, "utf8")) as DigestState;
    if (!value || typeof value.at !== "string" || typeof value.day !== "string" || !Array.isArray(value.map)) return null;
    return { at: value.at, day: value.day, map: value.map.filter(isEntry), text: typeof value.text === "string" ? value.text : "" };
  } catch { return null; }
}

export function writeDigestState(file: string, state: DigestState): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}
